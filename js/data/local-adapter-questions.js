/**
 * local-adapter 拆分 · 题目仓储（QuestionRepository）
 * 题目 CRUD、乐观锁（#8）、跨标签同片写冲突重试（#11）、内容哈希变更后的用户数据重映射。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  const Storage = QB.Storage;
  const K = QB.KEYS;

  const Core = QB.LocalAdapterCore;
  const Qi = Core.questionIndex;
  const banks = Core.banks;
  const QuestionShards = QB.QuestionShards;
  const ReviewStore = QB.ReviewStore;
  const RevlogStore = QB.RevlogStore;

  /** 附带 contentHash 与时间戳的标准题目 */
  function stampQuestion(q, bankId) {
    const t = Core.now();
    const item = {
      id: q.id || QB.uid('q'),
      bankId: bankId,
      type: q.type,
      question: q.question,
      options: q.options || [],
      answer: q.answer !== undefined ? q.answer : '',
      blanks: q.blanks || [],
      reference_answer: q.reference_answer || '',
      analysis: q.analysis || '',
      category: q.category || '',
      source: q.source || '',
      difficulty: Number(q.difficulty) || 0,
      tags: Array.isArray(q.tags) ? q.tags.slice() : [],
      createdAt: q.createdAt || t,
      updatedAt: t
    };
    // 顶层分值（可选）：仅显式正分值落库；缺失不写字段（判分继续按题型/默认分）
    const score = QB.normalizeChildScore(q.score);
    if (score > 0) item.score = score;
    // C012：批注是可选本地字段；不参与 contentHash（写批注不改错题/收藏/复习键）
    if (QB.Annotation) {
      const annotation = QB.Annotation.normalize(q.annotation);
      if (annotation) item.annotation = annotation;
    }
    // 材料题：必须保留 material 与 children（判分/做题/导出/备份的事实来源）。
    // 旧实现遗漏这两个字段，导致材料题经 create/insertMany 后只剩父题干（子问题与材料丢失）；
    // 子问题只保留判分所需字段（分类/难度/标签由父题继承，不落库）。
    if (q.type === 'material') {
      item.material = q.material || '';
      item.children = (q.children || []).map((c) => {
        c = c || {};
        const child = {
          type: c.type,
          question: c.question || '',
          options: Array.isArray(c.options) ? c.options : [],
          answer: c.answer !== undefined ? c.answer : '',
          blanks: Array.isArray(c.blanks) ? c.blanks : [],
          reference_answer: c.reference_answer || '',
          analysis: c.analysis || ''
        };
        // 子问题分值（M4）：可选字段，缺失时引擎按本场题型分值/默认 10 分
        const score = QB.normalizeChildScore(c.score);
        if (score > 0) child.score = score;
        return child;
      });
    }
    // v2 hash（题型+题干+选项+答案+材料与子问题）才沿用；旧版裸 hash（v1）或缺失一律重算
    item.contentHash = QB.isCurrentHash(q.contentHash) ? q.contentHash : QB.makeContentHash(item);
    return item;
  }

  /**
   * 全局题目索引的可见性前置（分阶段水合）：索引按 id/hash 跨库定位，必须覆盖全部库。
   * 有未水合库时先 ensureAll（失败照常上抛，不退回部分索引）；水合完成后同步视图为全量，
   * 后续调用只做 O(库数) 的已水合判定，不重复读盘。
   */
  async function ensureIndexBanksHydrated() {
    if (Storage.mode !== 'idb' || typeof Storage.ensureAll !== 'function') return;
    const list = await banks.list();
    for (let i = 0; i < list.length; i += 1) {
      const id = list[i] && list[i].id;
      if (!id) continue;
      // 复习状态与题目分片任一不完整都需要全量视图（索引跨库跨分片定位）
      if (!Storage.isBankHydrated(id) ||
          (typeof Storage.isQuestionsHydrated === 'function' && !Storage.isQuestionsHydrated(id))) {
        await Storage.ensureAll();
        return;
      }
    }
  }

  /** 题目窗口可见性（外壳水合）：ensureQuestions 自身在 LS/全量视图下是 no-op */
  async function ensureQuestionWindow(bankId, start, end) {
    const S = QB.Storage;
    if (!S || typeof S.ensureQuestions !== 'function') return;
    await S.ensureQuestions(bankId, start, end);
  }

  /** 整库题目可见性（筛选/全量拼接/写路径用） */
  async function ensureQuestionsFull(bankId) {
    const S = QB.Storage;
    if (!S || typeof S.ensureQuestionsFull !== 'function') return;
    await S.ensureQuestionsFull(bankId);
  }

  /** 写单题（append）前：确保尾分片可见（库本身未水合时先整库读） */
  async function ensureTailForAppend(bankId) {
    const S = QB.Storage;
    if (!S || S.mode !== 'idb') return;
    if (typeof S.isBankHydrated === 'function' && !S.isBankHydrated(bankId)) {
      await S.ensureBank(bankId);
      return;
    }
    if (typeof S.isQuestionsHydrated === 'function' && S.isQuestionsHydrated(bankId)) return;
    const total = QuestionShards.count(bankId);
    await ensureQuestionWindow(bankId, Math.max(0, total - 1), total + 1);
  }

  /**
   * 乐观并发校验（与 api 的 base_updated_at → 409、banks.update 同形）。
   * 仅调用方显式提供基准时启用；校验必须先于任何写操作。
   */
  function assertQuestionVersion(current, opts) {
    if (!current || !opts || opts.baseUpdatedAt === undefined || opts.baseUpdatedAt === null) return;
    if (Number(current.updatedAt) !== Number(opts.baseUpdatedAt)) {
      const e = new Error('题目已被其它端修改，请刷新后重试');
      e.status = 409;
      e.code = 'CONFLICT';
      throw e;
    }
  }

  /* ---------------- QuestionRepository ---------------- */
  const questions = {
    /**
     * 列表查询。除原有 {type,category,keyword,page,size} 外，支持 {offset,limit} 按需读取：
     * 无筛选时只解析覆盖目标区间的分片（total 直读清单），不会反序列化整库。
     */
    async list(bankId, query) {
      query = query || {};
      const filtered = !!(query.type || query.category || query.keyword);
      const useOffset = query.offset != null || query.limit != null;
      const usePage = !!(query.page || query.size);
      const total = filtered ? 0 : QuestionShards.count(bankId);
      const page = query.page || 1;
      const size = query.size || (query.limit != null ? Number(query.limit) : (total || 1));
      let start = 0;
      let end = total;
      if (useOffset) {
        start = Math.max(0, Number(query.offset) || 0);
        end = query.limit != null ? start + Math.max(0, Number(query.limit)) : total;
      } else if (usePage) {
        start = (page - 1) * size;
        end = start + size;
      }

      let items;
      let outTotal = total;
      if (filtered) {
        // 筛选必须在整库上做（分片窗口会漏项）
        await ensureQuestionsFull(bankId);
        items = QuestionShards.readAll(bankId);
        if (query.type) items = items.filter((q) => q.type === query.type);
        if (query.category) items = items.filter((q) => q.category === query.category);
        if (query.keyword) {
          // 与搜索页同一口径（QB.searchText / QB.searchKey）：题干 + 选项 + 答案 + 解析 + 材料 + 分类 + 标签，
          // 保留标点以便命中 HTTP/2、C++ 这类术语；此前只比题干，导致「搜索页搜得到、这里搜不到」。
          const kw = QB.searchKey(query.keyword);
          items = items.filter((q) => QB.searchText(q).indexOf(kw) >= 0);
        }
        outTotal = items.length;
        if (useOffset || usePage) items = items.slice(start, end);
      } else if (useOffset || usePage) {
        // 按需扩窗：只补读覆盖 [start,end) 的分片（total 直读清单，O(1)）
        await ensureQuestionWindow(bankId, start, end);
        items = QuestionShards.readRange(bankId, start, end);
      } else {
        await ensureQuestionsFull(bankId);
        items = QuestionShards.readAll(bankId);
      }
      return { items, total: outTotal, page, size };
    },

    /** 题目总数（直读分片清单，O(1)，不解析任何分片） */
    async count(bankId) {
      return QuestionShards.count(bankId);
    },

    /** 写修订号：任意题目写操作后自增，供上层读缓存做失效判定 */
    revision() {
      return Core.revision();
    },

    /** 单题读取：内存索引命中 O(1)；失配（外部改键/位置漂移）回落逐库 locate 并修正索引 */
    async get(id) {
      await ensureIndexBanksHydrated();
      const idx = Qi.of();
      const loc = idx.byId.get(id);
      if (loc) {
        const holder = loc.legacy ? QuestionShards.legacyOf(loc.bankId) : QuestionShards.shardOf(loc.bankId, loc.idx);
        const q = holder[loc.pos];
        if (q && q.id === id) return q;
        idx.byId.delete(id); // 索引位置失效：交给下面的逐库定位重建
      }
      const bankList = await banks.list();
      for (const b of bankList) {
        const found = QuestionShards.locate(b.id, id);
        if (!found) continue;
        idx.byId.set(id, { bankId: b.id, legacy: !!found.legacy, idx: found.idx, pos: found.pos });
        const holder = found.legacy ? QuestionShards.legacyOf(b.id) : QuestionShards.shardOf(b.id, found.idx);
        return holder[found.pos] || null;
      }
      return null;
    },

    async create(bankId, question) {
      const item = stampQuestion(question, bankId);
      await ensureTailForAppend(bankId); // 外壳水合：append 只重写尾分片，先确保尾分片可见
      await QuestionShards.append(bankId, [item]); // 只重写尾分片/新增分片
      Core.bumpRev();
      return item;
    },

    async update(id, patch, opts) {
      // C018：优先用内存索引定位（O(1)）；未命中回落逐库 locate 并回填索引。
      await ensureIndexBanksHydrated();
      const idx = Qi.of();
      const known = idx.byId.get(id);
      let bankId = null;
      let loc = null;
      if (known) {
        const holder = known.legacy ? QuestionShards.legacyOf(known.bankId) : QuestionShards.shardOf(known.bankId, known.idx);
        if (holder[known.pos] && holder[known.pos].id === id) {
          bankId = known.bankId;
          loc = known;
        } else {
          idx.byId.delete(id);
        }
      }
      if (!loc) {
        const bankList = await banks.list();
        for (const b of bankList) {
          const found = QuestionShards.locate(b.id, id);
          if (!found) continue;
          bankId = b.id;
          loc = found;
          idx.byId.set(id, { bankId: b.id, legacy: !!found.legacy, idx: found.idx, pos: found.pos });
          break;
        }
      }
      if (!loc) throw new Error('题目不存在: ' + id);

      // #11：写入前以磁盘权威值重新定位（另一标签可能已改同片或重编号），
      // 写后回读校验；被覆盖则重试，仍冲突显式报错（不静默丢改动）。
      const ATTEMPTS = 3;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const found = await QuestionShards.locateFresh(bankId, id);
        if (!found) throw new Error('题目不存在: ' + id);
        if (found.legacy) {
          const list = await QuestionShards.readAllFresh(bankId);
          const pos = list.findIndex((q) => q && q.id === id);
          if (pos < 0) throw new Error('题目不存在: ' + id);
          assertQuestionVersion(list[pos], opts);
          const oldHash = list[pos].contentHash;
          const merged = Object.assign({}, list[pos], patch, { id: id, bankId: bankId, updatedAt: Core.now() });
          merged.contentHash = QB.makeContentHash(merged);
          list[pos] = merged;
          QuestionShards.writeAll(bankId, list); // 旧单 blob：一次性迁移为分片
          Core.bumpRev();
          if (oldHash && oldHash !== merged.contentHash) remapUserData(bankId, oldHash, merged.contentHash);
          return merged;
        }
        const shard = await QuestionShards.shardOfFresh(bankId, found.idx);
        assertQuestionVersion(shard[found.pos], opts);
        const oldHash = shard[found.pos].contentHash;
        const merged = Object.assign({}, shard[found.pos], patch, { id: id, bankId: bankId, updatedAt: Core.now() });
        merged.contentHash = QB.makeContentHash(merged);
        shard[found.pos] = merged;
        QuestionShards.setShard(bankId, found.idx, shard); // 只重写所在分片
        // LS 模式立即落盘；IDB 必须先 flush 再回读，否则读到的是本页缓存（H-01）
        try {
          const flushing = Storage.forceSync();
          if (flushing && typeof flushing.catch === 'function') flushing.catch(() => {});
        } catch (e) { throw e; }
        await Storage.flush();
        const check = (await QuestionShards.shardOfFresh(bankId, found.idx)).find((q) => q && q.id === id);
        if (check && check.updatedAt === merged.updatedAt && check.contentHash === merged.contentHash) {
          // 位置未变：索引可继续命中，仅同步该库哈希集（去重仍准确）
          const hashes = idx.hashesByBank.get(bankId);
          if (hashes) {
            if (oldHash) hashes.delete(oldHash);
            if (merged.contentHash) hashes.add(merged.contentHash);
          }
          Core.bumpRev();
          if (oldHash && oldHash !== merged.contentHash) remapUserData(bankId, oldHash, merged.contentHash);
          return merged;
        }
      }
      {
        const e = new Error('题目更新冲突：检测到其它标签页并发写入，重试 ' + ATTEMPTS + ' 次仍未合并');
        e.code = 'UPDATE_CONFLICT';
        throw e;
      }
    },

    async remove(id) {
      // C018：索引定位（O(1) 命中）；删除会改变同片位置 → 删除后整表失效。
      await ensureIndexBanksHydrated();
      const idx = Qi.of();
      const known = idx.byId.get(id);
      let bankId = null;
      let loc = null;
      if (known) {
        const holder = known.legacy ? QuestionShards.legacyOf(known.bankId) : QuestionShards.shardOf(known.bankId, known.idx);
        if (holder[known.pos] && holder[known.pos].id === id) { bankId = known.bankId; loc = known; }
      }
      if (!loc) {
        const bankList = await banks.list();
        for (const b of bankList) {
          const found = QuestionShards.locate(b.id, id);
          if (!found) continue;
          bankId = b.id;
          loc = found;
          break;
        }
      }
      if (!loc) { Qi.invalidate(); return null; }

      // #11：与 update 同口径——写入前 fresh 定位，写后回读校验并重试
      const ATTEMPTS = 3;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const found = await QuestionShards.locateFresh(bankId, id);
        if (!found) { Qi.invalidate(); return null; }
        if (found.legacy) {
          const list = await QuestionShards.readAllFresh(bankId);
          const pos = list.findIndex((q) => q && q.id === id);
          if (pos < 0) { Qi.invalidate(); return null; }
          const [removed] = list.splice(pos, 1);
          QuestionShards.writeAll(bankId, list);
          Qi.invalidate();
          Core.bumpRev();
          return removed;
        }
        const meta = await QuestionShards.metaOfFresh(bankId);
        if (!meta) continue; // 竞态：清单消失，下一轮重新定位
        const shard = await QuestionShards.shardOfFresh(bankId, found.idx);
        const [removed] = shard.splice(found.pos, 1);
        if (!removed) continue;
        const expected = shard.map((q) => q && q.id).filter(Boolean);
        let compacted = false;
        if (!shard.length) {
          if (Array.isArray(meta.sizes) && found.idx === meta.sizes.length - 1) {
            // 尾分片清空：删键 + 收缩清单即可，不必整库重写（P1-04，M-04）
            QuestionShards.removeShard(bankId, found.idx);
            meta.sizes.pop();
            meta.count -= 1;
            QuestionShards.setMeta(bankId, meta);
          } else {
            // 中间分片被清空：保持「无空分片」布局，用权威数据整体重写（等价 compact，但不读本页缓存）
            QuestionShards.removeShard(bankId, found.idx);
            QuestionShards.writeAll(bankId, await QuestionShards.readAllFresh(bankId));
            compacted = true;
          }
        } else {
          QuestionShards.setShard(bankId, found.idx, shard);
          meta.sizes[found.idx] = shard.length;
          meta.count -= 1;
          QuestionShards.setMeta(bankId, meta);
        }
        try {
          const flushing = Storage.forceSync();
          if (flushing && typeof flushing.catch === 'function') flushing.catch(() => {});
        } catch (e) { throw e; }
        await Storage.flush();
        // P1-04（M-04）：写后回读只读「目标分片 + 清单」。删除是原地 splice，不改其它分片，
        // 因此整库 readAllFresh 是纯读放大（50k 题 = 250 个分片全量反序列化）。
        // 压缩分支已经整库重写过，仍用全量读回校验（比例上不再是放大）。
        if (compacted) {
          const ids = (await QuestionShards.readAllFresh(bankId)).map((q) => q && q.id);
          if (ids.indexOf(id) < 0 && expected.every((x) => ids.indexOf(x) >= 0)) {
            Qi.invalidate(); // 重编号改变位置，索引必须重建
            Core.bumpRev();
            return removed;
          }
          continue;
        }
        const back = await QuestionShards.shardOfFresh(bankId, found.idx);
        const backIds = back.map((q) => q && q.id);
        const metaBack = await QuestionShards.metaOfFresh(bankId);
        const shardOk = backIds.length === expected.length
          && backIds.indexOf(id) < 0
          && expected.every((x, i) => backIds[i] === x);
        const metaOk = !metaBack || metaBack.count === meta.count;
        if (shardOk && metaOk) {
          Qi.invalidate(); // 同片后续题目位置前移，索引必须重建
          Core.bumpRev();
          return removed;
        }
      }
      Qi.invalidate();
      {
        const e = new Error('题目删除冲突：检测到其它标签页并发写入，重试 ' + ATTEMPTS + ' 次仍未合并');
        e.code = 'REMOVE_CONFLICT';
        throw e;
      }
    },

    /**
     * 批量新增（导入路径复用此方法，不另写落库逻辑）
     * merge 模式仅重写尾分片；overwrite 模式清库重写。
     * @returns {Promise<{inserted:number, duplicates:number, skipped:number, total:number}>}
     */
    async insertMany(bankId, incoming, options) {
      options = options || {};
      const dedupe = options.dedupe !== false;
      const mode = options.mode || 'merge'; // 'merge' | 'overwrite'
      const overwrite = mode === 'overwrite';
      // 分阶段水合：读写目标库分片与跨库去重索引都需要全量可见性（ensureAll 失败上抛）
      await ensureIndexBanksHydrated();

      // 配额口径（D-Q=A 修订）：IDB 同步上限为 Infinity，浏览器按磁盘配额管理；
      // 不做任何 estimate 预检（物理字节 ≠ 字符口径）。放不下的唯一判定是真实落盘，
      // 失败由下方回滚基线把半批数据撤销，绝不半写。

      // 回滚基线（C006）：overwrite 必须保留原库全量（失败时整库恢复）；
      // merge 只追加尾部分片，失败时用「索引前的总数」截断即可，无需预先 readAll（C018）。
      const before = overwrite ? QuestionShards.readAll(bankId) : null;
      const existingCount = overwrite ? 0 : QuestionShards.count(bankId);

      // 去重集合（C018）：merge 直接复用内存索引的 bankId 哈希集，免去每次全量 readAll + 重建 Set。
      let seen;
      if (dedupe) {
        if (overwrite) {
          seen = new Set();
        } else {
          const idx = Qi.of();
          seen = idx.hashesByBank.get(bankId);
          if (!seen) { seen = new Set(); idx.hashesByBank.set(bankId, seen); }
        }
      } else {
        seen = new Set();
      }

      let inserted = 0;
      let duplicates = 0;
      let skipped = 0;
      const fresh = [];
      /** P0-4：本次真正新增的去重 hash（失败时只回退这些，不动索引中既有项） */
      const addedHashes = [];

      (incoming || []).forEach((raw) => {
        const item = stampQuestion(raw, bankId);
        if (!item.question || !String(item.question).trim()) {
          skipped++;
          return;
        }
        if (dedupe && seen.has(item.contentHash)) {
          duplicates++;
          return;
        }
        if (!seen.has(item.contentHash)) addedHashes.push(item.contentHash);
        seen.add(item.contentHash);
        fresh.push(item);
        inserted++;
      });

      const total = overwrite ? fresh.length : existingCount + fresh.length;

      // 落盘确认（C006）：LS 模式的 set 是「缓存先行、写盘失败经 onError 通知」的，
      // IDB 模式是异步入队——两条路径都必须显式确认，否则 toast 的「成功」可能只是内存幻觉。
      const persist = () => {
        if (QB.Storage && typeof QB.Storage._isIdb === 'function' && QB.Storage._isIdb()) {
          return QB.Storage.flush();
        }
        if (QB.Storage && typeof QB.Storage.forceSync === 'function') QB.Storage.forceSync();
        return Promise.resolve();
      };

      // 落盘回读校验：overwrite 重写全部分片 → 全量核对；
      // merge 只写尾分片 → 核对清单总数与尾分片实际长度即可（避免 O(全库) 读取）。
      const verify = async () => {
        if (overwrite) {
          // Q-H07：必须读盘。writeAll 刚更新过缓存，readAll（缓存视图）在这条路径上恒等于 total，
          // 等于没校验；readAllFresh 逐片读回，才可能发现「写入静默丢片」。
          const actual = (await QuestionShards.readAllFresh(bankId)).length;
          if (actual !== total) throw new Error('导入落盘校验失败：期望 ' + total + ' 题，回读 ' + actual + ' 题');
          return;
        }
        // P0-3：并发追加下并集可能大于本批预期，只能断言「不少于本批总数」；
        // 同时校验清单自洽（sizes 之和 == count），仍能发现落盘丢失/清单损坏。
        // H-01：校验读必须真读盘（IDB 下读本页缓存会恒真）
        const meta = await QuestionShards.metaOfFresh(bankId);
        const actualCount = meta ? meta.count : (await QuestionShards.legacyOfDisk(bankId)).length;
        if (actualCount < total) {
          throw new Error('导入落盘校验失败：期望至少 ' + total + ' 题，清单回读 ' + actualCount + ' 题');
        }
        if (meta) {
          const sum = meta.sizes.reduce((n, x) => n + (Number(x) || 0), 0);
          if (sum !== meta.count) {
            throw new Error('导入落盘校验失败：清单总数 ' + meta.count + ' 与分片长度合计 ' + sum + ' 不一致');
          }
        }
      };

      try {
        if (overwrite) {
          QuestionShards.writeAll(bankId, fresh);
        } else if (fresh.length) {
          await QuestionShards.append(bankId, fresh);
        }
        await persist();
        await verify();
      } catch (e) {
        // P0-4：先回退本批新增的去重 hash，避免失败批次污染索引导致重试被判重复
        addedHashes.forEach((h) => { seen.delete(h); });
        try {
          let rollback;
          if (before) {
            rollback = before; // overwrite：整库恢复为导入前快照
          } else {
            // merge：按 id 差集只撤销本批条目，保留其它标签并发新增（不能按 count 截断）
            const own = new Set(fresh.map((q) => q.id));
            rollback = (await QuestionShards.readAllFresh(bankId)).filter((q) => !(q && own.has(q.id)));
          }
          QuestionShards.writeAll(bankId, rollback);
          // 回滚也要真的落盘：否则「回滚成功」同样只是内存幻觉
          await persist();
        } catch (e2) {
          // 回滚失败：保留原始错误（上层据此报错），且绝不 bumpRev 假装成功
        }
        throw e;
      }
      if (overwrite || fresh.length) Core.bumpRev();
      return { inserted, duplicates, skipped, total };
    },

    /**
     * 批量删除（Q-M05）：落盘前不返回。
     * 旧实现改完缓存就返回 `removed`，既不 flush 也不回读——写盘失败时 UI 显示成功、
     * 盘上半删。现流程：真读盘取基线 → 同一微任务写入 → `flush` → 逐分片/清单/整表回读，
     * 任一处不符即回滚到基线并抛错（宁可不删，不半删）。
     */
    async removeMany(ids) {
      Qi.invalidate(); // C018：批量删除会改变多个分片的位置，先整体失效
      await ensureIndexBanksHydrated(); // 外壳水合：逐分片改写/compact 需要全量题目视图
      const idSet = new Set(ids || []);
      if (!idSet.size) return { removed: 0 };
      const bankList = await banks.list();
      const touched = [];
      let removed = 0;
      const verifyError = (bankId, msg) => {
        const e = new Error('批量删除落盘校验失败：' + bankId + ' ' + msg);
        e.code = 'REMOVE_MANY_VERIFY';
        return e;
      };
      try {
        for (const b of bankList) {
          const meta = await QuestionShards.metaOfFresh(b.id);
          if (!meta) {
            // 旧单 blob：真读盘为基线，失败可整表回滚
            const before = await QuestionShards.readAllFresh(b.id);
            const kept = before.filter((q) => !(q && idSet.has(q.id)));
            if (kept.length === before.length) continue;
            QuestionShards.writeAll(b.id, kept);
            touched.push({ kind: 'legacy', bankId: b.id, before: before, expectedIds: kept.map((q) => q && q.id) });
            removed += before.length - kept.length;
            continue;
          }
          // 先用缓存定位候选分片（与旧实现同成本），再只对候选分片真读盘取基线
          const candidates = new Map();
          idSet.forEach((id) => {
            const found = QuestionShards.locate(b.id, id);
            if (!found || found.legacy) return;
            if (!candidates.has(found.idx)) candidates.set(found.idx, new Set());
            candidates.get(found.idx).add(id);
          });
          if (!candidates.size) continue;
          const beforeMeta = meta;
          const beforeShards = new Map();
          const writes = [];
          let emptied = false;
          let removedInBank = 0;
          for (const [idx, delSet] of candidates) {
            const shard = await QuestionShards.shardOfFresh(b.id, idx);
            const kept = shard.filter((q) => !(q && delSet.has(q.id)));
            if (kept.length === shard.length) continue;
            beforeShards.set(idx, shard.slice());
            removedInBank += shard.length - kept.length;
            writes.push({ idx: idx, kept: kept });
            if (!kept.length) emptied = true;
          }
          if (!writes.length) continue;
          // 有空分片 → 需要 compact 重编号：先取整表权威快照（写前），回滚与重写都以它为准
          const beforeAll = emptied ? await QuestionShards.readAllFresh(b.id) : null;
          const nextSizes = (meta.sizes || []).slice();
          writes.forEach((w) => {
            if (!w.kept.length) QuestionShards.removeShard(b.id, w.idx);
            else { QuestionShards.setShard(b.id, w.idx, w.kept); nextSizes[w.idx] = w.kept.length; }
          });
          if (emptied) {
            QuestionShards.writeAll(b.id, beforeAll.filter((q) => !(q && idSet.has(q.id))));
          } else {
            QuestionShards.setMeta(b.id, {
              v: meta.v, shardSize: meta.shardSize,
              count: meta.count - removedInBank, sizes: nextSizes
            });
          }
          touched.push({
            kind: 'shards', bankId: b.id, beforeMeta: beforeMeta, beforeShards: beforeShards,
            beforeAll: beforeAll, emptied: emptied, removedInBank: removedInBank
          });
          removed += removedInBank;
        }
        if (!removed) return { removed: 0 };
        await Storage.flush();
        // 落盘回读：legacy 比整表 id 序列；分片比被改分片的 id 序列 + 清单 count；
        // compact 比整表（重编号后位置全变，只能整表验证）。
        for (const t of touched) {
          if (t.kind === 'legacy') {
            const back = (await QuestionShards.readAllFresh(t.bankId)).map((q) => q && q.id);
            if (back.length !== t.expectedIds.length || t.expectedIds.some((x, i) => back[i] !== x)) {
              throw verifyError(t.bankId, 'legacy 整表回读与预期不一致');
            }
            continue;
          }
          if (t.emptied) {
            const all = await QuestionShards.readAllFresh(t.bankId);
            const metaBack = await QuestionShards.metaOfFresh(t.bankId);
            // 整库删空时 writeAll([]) 会连清单一起清掉，metaBack=null 等价于 count=0
            const expectedCount = metaBack ? metaBack.count : 0;
            if (all.some((q) => q && idSet.has(q.id)) || expectedCount !== all.length) {
              throw verifyError(t.bankId, 'compact 后回读仍含待删题或清单计数不一致');
            }
            continue;
          }
          for (const [idx, beforeShard] of t.beforeShards) {
            const expected = beforeShard.filter((q) => !(q && idSet.has(q.id))).map((q) => q && q.id);
            const got = (await QuestionShards.shardOfFresh(t.bankId, idx)).map((q) => q && q.id);
            if (got.length !== expected.length || expected.some((x, i) => got[i] !== x)) {
              throw verifyError(t.bankId, '分片 ' + idx + ' 回读与预期不一致');
            }
          }
          const metaBack = await QuestionShards.metaOfFresh(t.bankId);
          if (!metaBack || metaBack.count !== t.beforeMeta.count - t.removedInBank) {
            throw verifyError(t.bankId, '清单 count 回读与预期不一致');
          }
        }
        Core.bumpRev();
        return { removed: removed };
      } catch (e) {
        // 回滚到删除前基线：legacy/compact 整表写回，普通分片逐片写回并恢复清单。
        try {
          for (let i = touched.length - 1; i >= 0; i--) {
            const t = touched[i];
            if (t.kind === 'legacy') QuestionShards.writeAll(t.bankId, t.before);
            else if (t.emptied) QuestionShards.writeAll(t.bankId, t.beforeAll);
            else {
              t.beforeShards.forEach((shard, idx) => QuestionShards.setShard(t.bankId, idx, shard));
              QuestionShards.setMeta(t.bankId, t.beforeMeta);
            }
          }
          await Storage.flush();
          e.rolledBack = true;
        } catch (rollbackErr) {
          e.rollbackError = rollbackErr;
          e.rolledBack = false;
        }
        throw e;
      }
    }
  };

  /**
   * 单题内容变化后的用户数据重映射（错题/收藏/复习状态/评分日志）。
   * 唯一入口：题目 update 与迁移都走这里，禁止各自复制键列表合并规则。
   */
  function remapUserData(bankId, oldHash, newHash) {
    if (!oldHash || !newHash || oldHash === newHash) return 0;
    const mapping = new Map([[oldHash, newHash]]);
    const st = ReviewStore.remap(bankId, mapping);
    QB.HashRemap.remapList(K.wrong(bankId), mapping, QB.HashRemap.mergeWrong, bankId);
    QB.HashRemap.remapList(K.favorite(bankId), mapping, QB.HashRemap.mergeFav, bankId);
    const log = RevlogStore.remap(mapping);
    return st + log;
  }

  QB.LocalAdapterCore.questions = questions;
})(window);
