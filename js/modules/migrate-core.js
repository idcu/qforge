/**
 * 迁移核心：schema 版本探测、迁移锁（含续租）、失败回滚快照。
 * 2026-11-14 从 migrate.js 原样迁出（纯移动）；版本阶段见 migrate-legacy.js / migrate-backend.js，编排见 migrate.js。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  const SCHEMA_VERSION = 7;
  const LOCK_TTL_MS = 30000;
  /** 持锁迁移期间续租间隔：远小于 TTL，保证「胜者只是慢」时等待者不会误判为崩溃 */
  const LOCK_RENEW_MS = 2000;

  /**
   * 数据 schema 版本（Q-M19）。
   * - 无版本戳（新装）→ 0；
   * - 合法整数（含纯数字串）→ 原值；
   * - 非数字 / 负数 / 小数 → `SCHEMA_INVALID`，**不再按 0 跑全链迁移**；
   * - 高于当前 `SCHEMA_VERSION` → `SCHEMA_TOO_NEW`，**不再按 v7 读写**。
   * 两类异常都在任何写入之前抛出；app.js 据此置全局只读门禁并显示横幅，
   * 保证「应用可启动、但本次绝不改写数据」。
   */
  function currentVersion() {
    const raw = QB.Storage.get(QB.KEYS.metaSchema, undefined);
    if (raw === undefined || raw === null || raw === '') return 0;
    const text = typeof raw === 'string' ? raw.trim() : raw;
    const numeric = (typeof text === 'number' || /^\d+$/.test(String(text))) && isFinite(Number(text));
    const n = numeric ? Number(text) : NaN;
    if (!numeric || Math.floor(n) !== n || n < 0) {
      const e = new Error('schema 版本戳不可识别（' + String(raw) + '）：已停止自动迁移，现有数据未改动');
      e.code = 'SCHEMA_INVALID';
      e.raw = raw;
      throw e;
    }
    if (n > SCHEMA_VERSION) {
      const e = new Error('数据由更新版本创建（schema v' + n + ' > 当前 v' + SCHEMA_VERSION +
        '）：请升级应用后再打开；本次未改动任何数据');
      e.code = 'SCHEMA_TOO_NEW';
      e.fromVersion = n;
      throw e;
    }
    return n;
  }

  /**
   * 迁移锁（owner + 时间戳）；返回是否抢到。
   * H-01：读锁必须**真读盘**（IDB 下旧实现读本页缓存 → 两个标签可同时认为抢到）。
   * 写后回读 + 一个宏任务沉降，让并发写入的两方都能看到对方（内存替身与浏览器下都成立）。
   */
  async function tryLock(owner) {
    // LS 模式的 setSync 同步落盘，flush 是空操作；IDB 模式必须先 flush 才能被回读看到
    const persist = async () => { if (QB.Storage.mode === 'idb') await QB.Storage.flush(); };
    await persist();
    const now = Date.now();
    const cur = await QB.Storage.readBack(QB.KEYS.metaMigrationLock, null);
    if (cur && cur.owner && cur.owner !== owner && now - (Number(cur.at) || 0) < LOCK_TTL_MS) return false;
    QB.Storage.setSync(QB.KEYS.metaMigrationLock, { owner: owner, at: now });
    await persist();
    // 让同一轮并发抢锁的对方写入先落地：只有「回读到的 owner 是自己」才算抢到
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    const check = await QB.Storage.readBack(QB.KEYS.metaMigrationLock, null);
    return !!check && check.owner === owner;
  }

  async function releaseLock(owner) {
    const cur = await QB.Storage.readBack(QB.KEYS.metaMigrationLock, null);
    if (cur && cur.owner === owner) {
      QB.Storage.remove(QB.KEYS.metaMigrationLock);
      if (QB.Storage.mode === 'idb') await QB.Storage.flush();
    }
  }

  /**
   * 持锁期间心跳续租（同一把锁，不新增并发原语）：
   * 迁移可能因大库/低性能设备超过 30s TTL，若锁不续租，等待者会误判「胜者已崩溃」而并发迁移。
   * 仅在锁仍属于自己时续租；发现锁被接管则停止写入（让新 owner 负责）。
   */
  function startLockHeartbeat(owner) {
    const timer = setInterval(() => {
      QB.Storage.readBack(QB.KEYS.metaMigrationLock, null).then((cur) => {
        if (cur && cur.owner === owner) {
          QB.Storage.setSync(QB.KEYS.metaMigrationLock, { owner: owner, at: Date.now() });
          return QB.Storage.flush();
        }
        return null;
      }).catch(() => { /* 续租失败不打断迁移；锁过期后由等待者接管 */ });
    }, LOCK_RENEW_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  /* ---------------- 失败回滚快照（仅 LS 作为迁移目标时使用） ---------------- */

  /**
   * 失败回滚快照：保存**原始 JSON 串**而非对象引用。
   * - 迁移会就地改写复习整表（remap），持引用会拿到改写后的值，回滚不完整；
   * - 串取自已落盘的 LocalStorage（迁移前 saveAutoBackup 已 forceSync），与缓存共享同一份
   *   不可变字符串，快照本身几乎不增加堆占用（H1：不把全库再复制一遍到内存）。
   * - 迁移写入缓冲生效（目标为 IDB）时不需要快照：LS 业务键全程未改写，失败丢弃内存缓冲即可。
   */
  function snapshotAll() {
    const keys = QB.Storage.keys();
    const src = QB.Store && typeof QB.Store.lsSource === 'function' ? QB.Store.lsSource() : null;
    // L-21：快照时就取不到原文的键单独登记。它们无法「回滚成某个值」，
    // 但也不能在 restoreAll 里被 remove——那是把用户当前已有的数据直接删掉。
    const unreadable = [];
    const raws = keys.map((k) => {
      let raw = src && typeof src.raw === 'function' ? src.raw(k) : null;
      if (typeof raw !== 'string') {
        const v = QB.Storage.get(k);
        raw = v === undefined ? null : JSON.stringify(v);
      }
      if (typeof raw !== 'string') { unreadable.push(k); raw = null; }
      return [k, raw];
    });
    return { keys: keys, raws: raws, unreadable: unreadable };
  }

  /**
   * 按迁移前快照回滚。
   * P1-15：某键快照串无法解析时**保留当前值**（不 set、不 remove）并记录，最后抛
   * ROLLBACK_PARTIAL——旧实现 remove 该键，等于把用户数据静默删掉。
   * L-21：快照时就读不到的键（`unreadable`）同样保留当前值并计入 failed，
   * 而不是按「快照值为 null」删键。
   * @returns {{failed:Array<string>}} 全部成功时 failed 为空
   */
  function restoreAll(snap) {
    if (!snap) return { failed: [] };
    const unreadable = snap.unreadable || [];
    const current = QB.Storage.keys();
    // 引导标记（后端选择/迁移标记/schema 版本/锁）不参与「快照外删除」：
    // 它们描述「当前该用哪个后端」，回滚旧业务数据不应把后端选择也退回去。
    current.forEach((k) => {
      if (snap.keys.indexOf(k) >= 0) return;
      if (QB.Store && QB.Store.isBootstrap(k)) return;
      QB.Storage.remove(k);
    });
    // 先恢复内存/待写队列再统一落盘：迁移失败常因配额，逐个 setSync 会在第一个键再次抛错
    // 导致后续键没回滚；set 不立即落盘，最后 forceSync 一次性提交（仍失败则待写队列保留旧值重试）。
    const failed = [];
    snap.raws.forEach((pair) => {
      if (pair[1] === null || pair[1] === undefined) {
        if (unreadable.indexOf(pair[0]) >= 0) { failed.push(pair[0]); return; }
        QB.Storage.remove(pair[0]);
        return;
      }
      let value;
      try { value = JSON.parse(pair[1]); } catch (_) { failed.push(pair[0]); return; }
      QB.Storage.set(pair[0], value);
    });
    QB.Storage.forceSync();
    if (failed.length) {
      const e = new Error('回滚未完成：' + failed.length + ' 个快照键无法解析，已保留当前值（' +
        failed.slice(0, 5).join(', ') + (failed.length > 5 ? ' 等' : '') + '）');
      e.code = 'ROLLBACK_PARTIAL';
      e.failed = failed;
      throw e;
    }
    return { failed: failed };
  }

  QB.MigrationCore = {
    SCHEMA_VERSION: SCHEMA_VERSION,
    LOCK_TTL_MS: LOCK_TTL_MS,
    currentVersion: currentVersion,
    tryLock: tryLock,
    releaseLock: releaseLock,
    startLockHeartbeat: startLockHeartbeat,
    snapshotAll: snapshotAll,
    restoreAll: restoreAll
  };
})(typeof window !== 'undefined' ? window : globalThis);
