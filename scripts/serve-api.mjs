/**
 * qforge 参考后端（零依赖 Node HTTP 服务）
 *
 * 用途：把 `CONFIG.DATA_BACKEND` 切到 `'api'` 后端到端验证「启用后端后 UI 代码零改动」。
 * 组成：静态文件服务（复用 lib/static-server.mjs）+ `/api/*`（照 docs/API-CONTRACT.md）。
 * 落盘：JSON 文件落在 dataDir（默认 <工程根>/.qforge-data，已 gitignore），
 *      写入用 tmp + rename **原子替换**，读取带内存缓存；仅单用户参考实现，
 *      可选 Bearer 令牌（API_TOKEN）保护 /api/*（静态文件与 /health 公开）。
 *
 * 用法：
 *   node scripts/serve-api.mjs [port] [host] [dataDir]
 *   PORT=8788 HOST=0.0.0.0 DATA_DIR=/tmp/qf node scripts/serve-api.mjs
 * 默认 127.0.0.1:8788，根目录为工程根。
 *
 * 已知裁剪（如实标注，见 docs/API-CONTRACT.md）：
 *   - 资产上传走**原始字节**（POST /api/assets，body=bytes），**不支持 multipart**；
 *     POST /api/banks/{id}/import 仅实现 `{ questions, mode }` JSON 分支。
 *   - 单用户；`/api/*` 默认无鉴权，设置 `API_TOKEN` 后要求 `Authorization: Bearer <token>`
 *     （未带/错误 → 401 `UNAUTHORIZED` + `WWW-Authenticate: Bearer`）；无多用户账号体系；
 *     `reviews` 以每库 `review_rev` 做乐观并发（`base_rev` 不符 → 409 + current，由客户端按
 *     `last` 合并后重试一次）；无账号级多端实时推送。
 *   - CORS 默认关闭（同源部署零配置）；跨源验收需显式 `CORS_ORIGIN`（逗号分隔来源或 `*`），
 *     仅用于本机/受信环境；对公网放行前必须同时启用 `API_TOKEN`。
 *   - **静态文件不得暴露数据目录/开发目录**：`resolveSafePath` 拒绝点目录、`scripts`、
 *     `qforge-evaluation`、`CHANGELOG.internal.md`，并按绝对路径拒绝 dataDir；`API_TOKEN`
 *     只保护 `/api/*`，不保护静态文件（见 2026-11-01 评估 P0-1）。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveSafePath, sendFile } from './lib/static-server.mjs';
import { makeContentHash } from './lib/question-hash.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = path.join(ROOT, '.qforge-data');
const DEFAULT_PORT = 8788;
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES) || 32 * 1024 * 1024; // 请求体上限（默认 32MB）

/* ================= FNV-1a 内容寻址（与 js/utils/assets.js::idFor 逐字节一致） ================= */
function assetId(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'as' + h.toString(16).padStart(8, '0') + '-' + bytes.length;
}

/* ================= 数据存储（JSON 文件 + 原子写） ================= */
export function createStore(dataDir) {
  const root = dataDir || DEFAULT_DATA_DIR;
  const files = {
    banks: path.join(root, 'banks.json'),
    history: path.join(root, 'history.json'),
    session: path.join(root, 'session.json'),
    revlog: path.join(root, 'revlog.json'),
    weights: path.join(root, 'weights.json'),
    // 版本号补写审计：旧题缺/非法 updated_at 时的修复记录（可回溯，不进备份载荷）
    repairs: path.join(root, 'repairs.json')
  };
  const dirs = {
    questions: path.join(root, 'questions'),
    progress: path.join(root, 'progress'),
    assets: path.join(root, 'assets')
  };
  [root, dirs.questions, dirs.progress, dirs.assets].forEach((d) => fs.mkdirSync(d, { recursive: true }));

  const cache = new Map();
  function readJson(file, fallback) {
    if (cache.has(file)) return cache.get(file);
    let value = fallback;
    if (fs.existsSync(file)) {
      try {
        value = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) {
        // 数据文件损坏不能静默当空库：否则下一次写入会覆盖原文件，造成不可恢复的数据丢失。
        const err = new Error('数据文件损坏或不是合法 JSON：' + path.basename(file));
        err.status = 500;
        throw err;
      }
    }
    cache.set(file, value);
    return value;
  }
  function writeJson(file, value) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file); // 原子替换
    cache.set(file, value);
    return value;
  }
  function dropKey(file) { cache.delete(file); try { fs.unlinkSync(file); } catch (e) { /* 不存在 */ } }

  /** 合法的版本时间戳：有限且 > 0；NaN/null/负数/字符串脏值一律视为非法 */
  function validVersion(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /** 补写审计（可回溯）：最多保留 200 条，供人工核对旧题版本号修复 */
  function logRepair(kind, detail) {
    const log = readJson(files.repairs, []);
    log.unshift(Object.assign({ at: now(), kind: kind }, detail || {}));
    writeJson(files.repairs, log.slice(0, 200));
  }
  const bankFile = (bankId) => path.join(dirs.questions, bankId + '.json');
  const progressFile = (bankId) => path.join(dirs.progress, bankId + '.json');
  const now = () => Date.now();
  const cleanId = (id) => String(id || '').replace(/[^A-Za-z0-9_.-]/g, ''); // 防路径穿越

  const banks = {
    list() { return readJson(files.banks, []).slice(); },
    get(id) { return banks.list().find((b) => b.id === id) || null; },
    create(data) {
      const t = now();
      const bank = {
        id: 'bank_' + randomUUID(),
        name: (data && data.name) || '未命名题库',
        description: (data && data.description) || '',
        category: (data && data.category) || '',
        created_at: t,
        updated_at: t
      };
      if (data && data.sched) bank.sched = data.sched;
      const list = banks.list();
      list.push(bank);
      writeJson(files.banks, list);
      return bank;
    },
    update(id, patch) {
      const list = banks.list();
      const idx = list.findIndex((b) => b.id === id);
      if (idx < 0) return null;
      // updated_at 单调递增（同一毫秒内多次写也能区分版本，供 base_updated_at 并发校验）
      const nextUpdated = Math.max(now(), Number(list[idx].updated_at) + 1 || 0);
      list[idx] = Object.assign({}, list[idx], patch, { id: id, updated_at: nextUpdated });
      writeJson(files.banks, list);
      return list[idx];
    },
    remove(id, cascade) {
      const list = banks.list();
      const idx = list.findIndex((b) => b.id === id);
      if (idx < 0) return false;
      list.splice(idx, 1);
      writeJson(files.banks, list);
      if (cascade !== false) cascadeDelete(id);
      return true;
    }
  };

  /** 删库级联：题目/进度/复习计划/评分日志/权重 preset/历史（与 local-adapter.cascadeDelete 同语义） */
  function cascadeDelete(id) {
    dropKey(bankFile(id));
    dropKey(progressFile(id));
    const log = readJson(files.revlog, []);
    const kept = log.filter((e) => !e || e.b !== id);
    if (kept.length !== log.length) writeJson(files.revlog, kept);
    const hist = readJson(files.history, []).filter((h) => h.bank_id !== id);
    writeJson(files.history, hist);
    const w = readJson(files.weights, { global: null, banks: {} });
    if (w.banks && Object.prototype.hasOwnProperty.call(w.banks, id)) {
      delete w.banks[id];
      writeJson(files.weights, w);
    }
  }

  const questions = {
    all(bankId) { return readJson(bankFile(bankId), []).slice(); },
    count(bankId) { return questions.all(bankId).length; },
    list(bankId, query) {
      query = query || {};
      let items = questions.all(bankId);
      if (query.type) items = items.filter((q) => q.type === query.type);
      if (query.category) items = items.filter((q) => q.category === query.category);
      if (query.q) {
        const kw = String(query.q).toLowerCase();
        items = items.filter((q) => String(q.question || '').toLowerCase().indexOf(kw) >= 0);
      }
      const total = items.length;
      const size = Number(query.size) || total || 1;
      const page = Number(query.page) || 1;
      // offset 优先（与前端本地语义一致）；未给 offset 时按 page/size。
      const start = query.offset !== undefined && query.offset !== null
        ? Math.max(0, Number(query.offset) || 0)
        : (page - 1) * size;
      return {
        items: items.slice(start, start + size),
        total: total,
        page: Math.floor(start / size) + 1,
        size: size
      };
    },
    get(qid) {
      for (const b of banks.list()) {
        const found = questions.all(b.id).find((q) => q.id === qid);
        if (found) return found;
      }
      return null;
    },
    stamp(bankId, raw) {
      const t = now();
      const item = Object.assign({}, raw, {
        id: raw.id || 'q_' + randomUUID(),
        bank_id: bankId,
        created_at: raw.created_at || t,
        updated_at: t
      });
      delete item.bankId; // 旧驼峰字段一律不落盘
      // 服务端权威重算：不信任客户端传入的 content_hash（第三方直连可伪造去重键）
      item.content_hash = makeContentHash(item);
      return item;
    },
    create(bankId, raw) {
      const item = questions.stamp(bankId, raw);
      const list = questions.all(bankId);
      list.push(item);
      writeJson(bankFile(bankId), list);
      return item;
    },
    update(qid, patch, opts) {
      opts = opts || {};
      for (const b of banks.list()) {
        const list = questions.all(b.id);
        const idx = list.findIndex((q) => q.id === qid);
        if (idx < 0) continue;
        const prev = list[idx];
        // 乐观并发：调用方给出 base_updated_at 且与服务端版本不一致 → 409 冲突，不覆盖对方修改。
        // 显式给出但非有限数值（如 "abc"）→ 400，避免 NaN 比较静默通过/失败。
        if (opts.baseUpdatedAt !== undefined && opts.baseUpdatedAt !== null) {
          const base = Number(opts.baseUpdatedAt);
          if (!Number.isFinite(base)) return { invalid: true };
          if (base !== Number(prev.updated_at)) return { conflict: true, current: prev };
        }
        // updated_at 单调递增（同一毫秒内多次写也能区分版本）。
        // 旧数据缺字段/NaN/null 时：补写为 now() 并记入 repairs.json 审计（可回溯）。
        const prevU = validVersion(prev.updated_at);
        let nextUpdated;
        if (prevU === null) {
          nextUpdated = Math.max(now(), 1);
          logRepair('updated_at_missing', {
            bank_id: b.id, question_id: qid, before: prev.updated_at === undefined ? null : prev.updated_at
          });
        } else {
          nextUpdated = Math.max(now(), prevU + 1);
        }
        Object.assign(prev, patch, { id: qid, bank_id: b.id, updated_at: nextUpdated });
        delete prev.bankId;
        // 内容可能被 patch 改动：以合并后的完整题目重算（客户端传来的 hash 不落盘）
        prev.content_hash = makeContentHash(prev);
        writeJson(bankFile(b.id), list);
        return { conflict: false, question: prev };
      }
      return null;
    },
    remove(qid) {
      for (const b of banks.list()) {
        const list = questions.all(b.id);
        const idx = list.findIndex((q) => q.id === qid);
        if (idx < 0) continue;
        const [removed] = list.splice(idx, 1);
        writeJson(bankFile(b.id), list);
        return removed;
      }
      return null;
    },
    /** 批量增（dedupe 按 content_hash，mode=overwrite 先清库），与 local-adapter.insertMany 同语义 */
    insertMany(bankId, incoming, options) {
      options = options || {};
      const dedupe = options.dedupe !== false;
      const mode = options.mode || 'merge';
      const existing = mode === 'overwrite' ? [] : questions.all(bankId);
      // 双读去重：存量行可能是旧版/伪造 hash，除原值外再按现算法重算一份参与比对，
      // 避免服务端权威重算上线后「同内容老题 + 再导入」被重复插入。
      const seen = new Set();
      existing.forEach((q) => {
        if (!q) return;
        if (q.content_hash) seen.add(q.content_hash);
        seen.add(makeContentHash(q));
      });
      let inserted = 0;
      let duplicates = 0;
      let skipped = 0;
      const fresh = [];
      (incoming || []).forEach((raw) => {
        const item = questions.stamp(bankId, raw);
        if (!item.question || !String(item.question).trim()) { skipped++; return; }
        if (dedupe && item.content_hash && seen.has(item.content_hash)) { duplicates++; return; }
        if (item.content_hash) seen.add(item.content_hash);
        fresh.push(item);
        inserted++;
      });
      const list = mode === 'overwrite' ? fresh : existing.concat(fresh);
      writeJson(bankFile(bankId), list);
      return { inserted: inserted, duplicates: duplicates, skipped: skipped, total: list.length };
    },
    removeMany(ids) {
      const idSet = new Set(ids || []);
      let removed = 0;
      banks.list().forEach((b) => {
        const list = questions.all(b.id);
        const kept = list.filter((q) => {
          if (idSet.has(q.id)) { removed++; return false; }
          return true;
        });
        if (kept.length !== list.length) writeJson(bankFile(b.id), kept);
      });
      return { removed: removed };
    }
  };

  const progress = {
    _of(bankId) { return readJson(progressFile(bankId), { wrong: [], favorite: [], review: {} }); },
    _save(bankId, value) { return writeJson(progressFile(bankId), value); },
    wrongList(bankId) { return progress._of(bankId).wrong.slice(); },
    wrongAdd(bankId, questionKey, eventId) {
      const p = progress._of(bankId);
      let found = p.wrong.find((w) => w.question_key === questionKey);
      // 可选幂等键（Q-M04）：同一次批量提交的重试不再重复计数；
      // 不同批次 event_id 不同 → 仍按既有语义 wrong_count+1。
      if (found && eventId && found.last_event_id === eventId) return p.wrong.slice();
      if (found) {
        found.wrong_count = (found.wrong_count || 1) + 1;
        found.last_at = now();
      } else {
        found = { question_key: questionKey, wrong_count: 1, last_at: now() };
        p.wrong.push(found);
      }
      if (eventId) found.last_event_id = eventId;
      progress._save(bankId, p);
      return p.wrong.slice();
    },
    wrongRemove(bankId, questionKey) {
      const p = progress._of(bankId);
      p.wrong = p.wrong.filter((w) => w.question_key !== questionKey);
      progress._save(bankId, p);
    },
    wrongClear(bankId) { const p = progress._of(bankId); p.wrong = []; progress._save(bankId, p); },
    favoriteList(bankId) { return progress._of(bankId).favorite.slice(); },
    favoriteToggle(bankId, questionKey) {
      const p = progress._of(bankId);
      const idx = p.favorite.findIndex((f) => f.question_key === questionKey);
      let added;
      if (idx >= 0) { p.favorite.splice(idx, 1); added = false; }
      else { p.favorite.push({ question_key: questionKey, added_at: now() }); added = true; }
      progress._save(bankId, p);
      return { added: added, list: p.favorite.slice() };
    },
    favoriteClear(bankId) { const p = progress._of(bankId); p.favorite = []; progress._save(bankId, p); },
    // 复习状态（reviews 仓库的底层，同一 progress 文件）；review_rev 单调递增供多端冲突检测
    reviewGet(bankId) {
      const p = progress._of(bankId);
      return { items: p.review || {}, rev: Number(p.review_rev) || 0 };
    },
    reviewMap(bankId) { return progress._of(bankId).review || {}; },
    /**
     * 整表写；opts.baseRev 给定时校验版本，不一致返回 { conflict:true, current, rev } 且不落盘。
     * 成功返回 { conflict:false, rev }。
     */
    reviewSave(bankId, map, opts) {
      opts = opts || {};
      const p = progress._of(bankId);
      const rev = Number(p.review_rev) || 0;
      if (opts.baseRev !== undefined && opts.baseRev !== null && Number(opts.baseRev) !== rev) {
        return { conflict: true, current: p.review || {}, rev: rev };
      }
      p.review = map || {};
      p.review_rev = rev + 1;
      progress._save(bankId, p);
      return { conflict: false, rev: p.review_rev };
    },
    /**
     * 增量写（PATCH /reviews）：仅合并调用方给出的 content_hash → 状态，其余键保持不变。
     * 值为 null 表示删除该键；opts.baseRev 同 reviewSave 的乐观并发校验。
     */
    reviewPatch(bankId, patch, opts) {
      opts = opts || {};
      const p = progress._of(bankId);
      const rev = Number(p.review_rev) || 0;
      if (opts.baseRev !== undefined && opts.baseRev !== null && Number(opts.baseRev) !== rev) {
        return { conflict: true, current: p.review || {}, rev: rev };
      }
      const items = p.review || {};
      Object.keys(patch || {}).forEach((k) => {
        if (patch[k] === null) delete items[k];
        else items[k] = patch[k];
      });
      p.review = items;
      p.review_rev = rev + 1;
      progress._save(bankId, p);
      return { conflict: false, rev: p.review_rev };
    },
    reviewRemove(bankId) {
      const p = progress._of(bankId);
      p.review = {};
      p.review_rev = (Number(p.review_rev) || 0) + 1;
      progress._save(bankId, p);
    }
  };

  const history = {
    list(bankId) {
      const all = readJson(files.history, []);
      return (bankId ? all.filter((h) => h.bank_id === bankId) : all).slice();
    },
    add(record) {
      const max = 500;
      const all = readJson(files.history, []);
      all.unshift(Object.assign({ id: 'h_' + randomUUID(), created_at: now() }, record));
      writeJson(files.history, all.slice(0, max));
      return all[0];
    },
    update(id, patch) {
      const all = readJson(files.history, []);
      const idx = all.findIndex((h) => h.id === id);
      if (idx < 0) return null;
      const prev = all[idx];
      all[idx] = Object.assign({}, prev, patch || {}, { id: prev.id, created_at: prev.created_at });
      writeJson(files.history, all);
      return all[idx];
    },
    remove(id) {
      const all = readJson(files.history, []).filter((h) => h.id !== id);
      writeJson(files.history, all);
    },
    clear(bankId) {
      const all = bankId ? readJson(files.history, []).filter((h) => h.bank_id !== bankId) : [];
      writeJson(files.history, all);
    }
  };

  const session = {
    load() { return readJson(files.session, null); },
    save(state) { return writeJson(files.session, Object.assign({}, state, { updatedAt: now() })); },
    clear() { dropKey(files.session); }
  };

  const revlog = {
    list() { return readJson(files.revlog, []).slice(); },
    /** 追加（补 id/时间戳 + FIFO 50000 上限；服务端保留策略），返回追加后的完整日志 */
    append(entries) {
      const list = readJson(files.revlog, []);
      (entries || []).forEach((e) => {
        list.push({
          id: 'rl_' + randomUUID(),
          t: e.t || now(),
          h: e.h,
          r: e.r,
          ...(e.b ? { b: e.b } : {})
        });
      });
      const MAX = 50000;
      const trimmed = list.length > MAX ? list.slice(list.length - MAX) : list;
      writeJson(files.revlog, trimmed);
      return trimmed.slice();
    }
  };

  const weights = {
    read() {
      const raw = readJson(files.weights, { global: null, banks: {} });
      return { global: raw.global || null, banks: raw.banks || {} };
    },
    write(store) {
      const value = { global: (store && store.global) || null, banks: (store && store.banks) || {} };
      if (!value.global && !Object.keys(value.banks).length) { dropKey(files.weights); return; }
      writeJson(files.weights, value);
    },
    remove(scope) {
      const w = weights.read();
      if (scope) delete w.banks[scope]; else w.global = null;
      weights.write(w);
    }
  };

  const assets = {
    put(bytes, mime) {
      const id = assetId(bytes);
      fs.writeFileSync(path.join(dirs.assets, id + '.bin'), bytes);
      fs.writeFileSync(path.join(dirs.assets, id + '.mime'), String(mime || 'application/octet-stream'));
      return { id: id, mime: String(mime || 'application/octet-stream'), bytes: bytes.length };
    },
    ids() {
      return fs.readdirSync(dirs.assets)
        .filter((f) => f.endsWith('.bin'))
        .map((f) => f.slice(0, -4));
    },
    get(id) {
      const b = path.join(dirs.assets, cleanId(id) + '.bin');
      if (!fs.existsSync(b)) return null;
      return {
        id: id,
        bytes: new Uint8Array(fs.readFileSync(b)),
        mime: fs.existsSync(path.join(dirs.assets, id + '.mime')) ? fs.readFileSync(path.join(dirs.assets, id + '.mime'), 'utf8') : 'application/octet-stream'
      };
    },
    remove(id) {
      const b = path.join(dirs.assets, cleanId(id) + '.bin');
      const m = path.join(dirs.assets, cleanId(id) + '.mime');
      const had = fs.existsSync(b);
      try { fs.unlinkSync(b); } catch (e) { /* 不存在 */ }
      try { fs.unlinkSync(m); } catch (e) { /* 不存在 */ }
      return had;
    },
    clear() {
      assets.ids().forEach((id) => assets.remove(id));
    }
  };

  /** 全量状态载荷（后端口径；图片不走此载荷，经 /api/assets 进出） */
  function exportData() {
    const qs = {};
    banks.list().forEach((b) => { qs[b.id] = questions.all(b.id); });
    return {
      banks: banks.list(),
      questions: qs,
      progress: banks.list().reduce((acc, b) => { acc[b.id] = progress._of(b.id); return acc; }, {}),
      history: readJson(files.history, []),
      session: readJson(files.session, null),
      revlog: readJson(files.revlog, []),
      weights: weights.read()
    };
  }

  function importData(data, mode) {
    data = data || {};
    if (mode === 'merge') {
      if (data.banks) writeJson(files.banks, data.banks);
      Object.keys(data.questions || {}).forEach((bankId) => writeJson(bankFile(bankId), data.questions[bankId]));
      Object.keys(data.progress || {}).forEach((bankId) => writeJson(progressFile(bankId), data.progress[bankId]));
      if (data.history) writeJson(files.history, data.history);
      if (data.session !== undefined && data.session !== null) writeJson(files.session, data.session);
      if (data.revlog) writeJson(files.revlog, data.revlog);
      if (data.weights) weights.write(data.weights);
      return { keys: Object.keys(data).length, mode: 'merge' };
    }
    banks.list().forEach((b) => { dropKey(bankFile(b.id)); dropKey(progressFile(b.id)); });
    writeJson(files.banks, data.banks || []);
    Object.keys(data.questions || {}).forEach((bankId) => writeJson(bankFile(bankId), data.questions[bankId]));
    Object.keys(data.progress || {}).forEach((bankId) => writeJson(progressFile(bankId), data.progress[bankId]));
    writeJson(files.history, data.history || []);
    if (data.session === null || data.session === undefined) dropKey(files.session); else writeJson(files.session, data.session);
    writeJson(files.revlog, data.revlog || []);
    weights.write(data.weights || { global: null, banks: {} });
    return { keys: Object.keys(data).length, mode: 'replace' };
  }

  return { root: root, files: files, banks, questions, progress, history, session, revlog, weights, assets, exportData, importData };
}

/* ================= HTTP 处理 ================= */
function json(res, status, body) {
  const text = JSON.stringify(body === undefined ? null : body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}
/**
 * R-09：带 ETag 的 JSON 响应。内容哈希做 ETag，`If-None-Match` 命中回 304（空体）。
 * 只用于可缓存的 GET 列表（banks / 题目列表）；仍带 `Cache-Control: no-store`，
 * 让浏览器不要自己缓存，条件请求由 api-adapter 显式发起，行为可预期。
 */
function jsonEtag(req, res, body) {
  const text = JSON.stringify(body === undefined ? null : body);
  const tag = '"' + createHash('sha1').update(text).digest('base64url').slice(0, 20) + '"';
  const inm = String(req.headers['if-none-match'] || '');
  const hit = inm.split(',').some((s) => s.trim().replace(/^W\//, '') === tag);
  if (hit) {
    res.writeHead(304, { ETag: tag, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: tag });
  res.end(text);
}
function fail(res, status, code, message) {
  json(res, status, { error: { code: code, message: message } });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('请求体超过上限（' + Math.round(MAX_BODY_BYTES / 1024 / 1024) + 'MB）');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 依 allow 配置生成 CORS 响应头；allow 为空/来源不匹配时返回 null（不添加任何头） */
export function corsHeaders(origin, allow) {
  if (!allow) return null;
  const allowed = String(allow).split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.length) return null;
  const wildcard = allowed.indexOf('*') >= 0;
  if (!wildcard && (!origin || allowed.indexOf(origin) < 0)) return null;
  return {
    'Access-Control-Allow-Origin': wildcard ? '*' : origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

/** 常量时间比较 Bearer 令牌（长度不等直接 false，避免逐字符时序泄漏） */
function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerToken(req) {
  const h = (req.headers && req.headers.authorization) || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(h));
  return m ? m[1] : '';
}

/**
 * 限流配置归一：默认 1200 次/分钟/IP（单用户正常使用远低于该值；公开部署防暴力探测/滥用），
 * `RATE_LIMIT_MAX=0` 可关闭。`trustProxy` 仅在可信反向代理后开启，否则可伪造 X-Forwarded-For。
 */
function normalizeRateLimit(input) {
  if (input === false) return { max: 0, windowMs: 60000, trustProxy: false };
  const o = input && typeof input === 'object' ? input : {};
  const rawMax = o.max == null
    ? (process.env.RATE_LIMIT_MAX == null ? 1200 : process.env.RATE_LIMIT_MAX)
    : o.max;
  const rawWindow = o.windowMs == null
    ? (process.env.RATE_LIMIT_WINDOW_MS == null ? 60000 : process.env.RATE_LIMIT_WINDOW_MS)
    : o.windowMs;
  return {
    max: Math.max(0, Math.floor(Number(rawMax) || 0)),
    windowMs: Math.max(1000, Math.floor(Number(rawWindow) || 60000)),
    trustProxy: o.trustProxy == null ? process.env.TRUST_PROXY === '1' : !!o.trustProxy
  };
}

function clientKey(req, trustProxy) {
  if (trustProxy && req.headers && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',')[0].trim() || 'unknown';
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

export function createHandler(opts) {
  const store = opts.store;
  const root = opts.root || ROOT;
  // 可选共享令牌：空 = 不启用鉴权（默认，旧部署零影响）；启用后仅保护 /api/*，静态文件仍公开
  const apiToken = opts.token == null ? (process.env.API_TOKEN || '') : opts.token;
  const rateCfg = normalizeRateLimit(opts.rateLimit);
  const rateBuckets = new Map();
  const nowMs = typeof opts.now === 'function' ? opts.now : Date.now;

  /** 固定窗口按 IP 限流；返回 false 表示已应答 429。仅作用于 /api/*，静态与 /health 不受影响。 */
  function applyRateLimit(req, res) {
    if (rateCfg.max <= 0) return true;
    const rawNow = Number(nowMs());
    const t = Number.isFinite(rawNow) ? rawNow : Date.now();
    const key = clientKey(req, rateCfg.trustProxy);
    let b = rateBuckets.get(key);
    if (!b || t >= b.resetAt) {
      b = { count: 0, resetAt: t + rateCfg.windowMs };
      rateBuckets.set(key, b);
    }
    b.count += 1;
    if (rateBuckets.size > 10000) {
      for (const [k, v] of rateBuckets) if (t >= v.resetAt) rateBuckets.delete(k);
    }
    const remaining = Math.max(0, rateCfg.max - b.count);
    res.setHeader('X-RateLimit-Limit', String(rateCfg.max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(b.resetAt / 1000)));
    if (b.count > rateCfg.max) {
      const retry = Math.max(1, Math.ceil((b.resetAt - t) / 1000));
      res.setHeader('Retry-After', String(retry));
      json(res, 429, {
        error: { code: 'RATE_LIMITED', message: '请求过于频繁，请在 ' + retry + ' 秒后重试' }
      });
      return false;
    }
    return true;
  }

  async function api(req, res, url, segs) {
    if (!applyRateLimit(req, res)) return;
    if (apiToken && !tokenMatches(bearerToken(req), apiToken)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '需要有效的 API 令牌（Authorization: Bearer <token>）' } });
    }
    const m = req.method;
    const q = url.searchParams;
    const has = (n) => segs.length === n;

    // ---- banks ----
    if (has(2) && segs[1] === 'banks') {
      if (m === 'GET') return jsonEtag(req, res, { items: store.banks.list(), total: store.banks.list().length });
      if (m === 'POST') return json(res, 201, store.banks.create(await readJsonBody(req)));
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    if (segs.length === 3 && segs[1] === 'banks') {
      const id = segs[2];
      if (m === 'GET') { const b = store.banks.get(id); return b ? json(res, 200, b) : fail(res, 404, 'NOT_FOUND', '题库不存在'); }
      if (m === 'PATCH') {
        const body = await readJsonBody(req) || {};
        const current = store.banks.get(id);
        if (!current) return fail(res, 404, 'NOT_FOUND', '题库不存在');
        // 乐观并发：调用方给出 base_updated_at 且与服务端版本不一致 → 409，不覆盖他端修改
        if (body.base_updated_at !== undefined && body.base_updated_at !== null &&
            Number(current.updated_at) !== Number(body.base_updated_at)) {
          return json(res, 409, {
            error: { code: 'CONFLICT', message: '题库已在其他设备修改，请刷新后重试' },
            current: current
          });
        }
        delete body.base_updated_at;
        const b = store.banks.update(id, body);
        return b ? json(res, 200, b) : fail(res, 404, 'NOT_FOUND', '题库不存在');
      }
      if (m === 'DELETE') {
        const ok = store.banks.remove(id, q.get('cascade') !== 'false');
        return ok ? (res.writeHead(204), res.end()) : fail(res, 404, 'NOT_FOUND', '题库不存在');
      }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    // ---- questions（按库） ----
    if (segs.length === 4 && segs[1] === 'banks' && segs[3] === 'questions') {
      const bankId = segs[2];
      if (m === 'GET') return jsonEtag(req, res, store.questions.list(bankId, {
        type: q.get('type'), category: q.get('category'), q: q.get('q'),
        page: q.get('page'), size: q.get('size'), offset: q.get('offset')
      }));
      if (m === 'POST') return json(res, 201, store.questions.create(bankId, await readJsonBody(req)));
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    if (segs.length === 5 && segs[1] === 'banks' && segs[3] === 'questions' && segs[4] === 'batch') {
      if (m !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
      const body = await readJsonBody(req);
      const op = body.op;
      if (op === 'add') return json(res, 200, store.questions.insertMany(segs[2], body.items, { mode: body.mode, dedupe: body.dedupe }));
      if (op === 'delete') return json(res, 200, store.questions.removeMany(body.ids));
      return fail(res, 400, 'BAD_REQUEST', 'op 必须是 add | delete');
    }
    if (segs.length === 4 && segs[1] === 'banks' && segs[3] === 'import') {
      if (m !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
      if (String(req.headers['content-type'] || '').indexOf('multipart/form-data') === 0) {
        return fail(res, 400, 'NOT_IMPLEMENTED', '参考后端不支持 multipart 导入，请用 { questions, mode } JSON 分支');
      }
      const body = await readJsonBody(req);
      return json(res, 200, store.questions.insertMany(segs[2], body.questions, { mode: body.mode, dedupe: body.dedupe }));
    }
    // ---- questions（单题） ----
    if (segs.length === 3 && segs[1] === 'questions') {
      const qid = segs[2];
      if (m === 'GET') { const x = store.questions.get(qid); return x ? json(res, 200, x) : fail(res, 404, 'NOT_FOUND', '题目不存在'); }
      if (m === 'PATCH') {
        const body = await readJsonBody(req) || {};
        const base = body.base_updated_at;
        delete body.base_updated_at;
        const x = store.questions.update(qid, body, { baseUpdatedAt: base });
        if (!x) return fail(res, 404, 'NOT_FOUND', '题目不存在');
        if (x.invalid) return fail(res, 400, 'BAD_REQUEST', 'base_updated_at 必须为有限数值');
        if (x.conflict) {
          return json(res, 409, {
            error: { code: 'CONFLICT', message: '题目已在其他设备修改，请刷新后重试' },
            current: x.current
          });
        }
        return json(res, 200, x.question);
      }
      if (m === 'DELETE') { const x = store.questions.remove(qid); return x ? (res.writeHead(204), res.end()) : fail(res, 404, 'NOT_FOUND', '题目不存在'); }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    // ---- progress：wrong / favorites ----
    if (segs.length >= 4 && segs[1] === 'banks' && (segs[3] === 'wrong' || segs[3] === 'favorites')) {
      const bankId = segs[2];
      const kind = segs[3];
      if (kind === 'wrong') {
        if (segs.length === 4) {
          if (m === 'GET') return json(res, 200, { items: store.progress.wrongList(bankId) });
          if (m === 'POST') {
            const body = await readJsonBody(req);
            const key = body.question_key || body.questionKey;
            if (!key) return fail(res, 400, 'BAD_REQUEST', '缺少 question_key');
            const eventId = body.event_id || body.eventId || null;
            return json(res, 200, { items: store.progress.wrongAdd(bankId, key, eventId) });
          }
          if (m === 'DELETE') { store.progress.wrongClear(bankId); return (res.writeHead(204), res.end()); }
        }
        if (segs.length === 5 && m === 'DELETE') { store.progress.wrongRemove(bankId, segs[4]); return (res.writeHead(204), res.end()); }
      } else {
        if (segs.length === 4) {
          if (m === 'GET') return json(res, 200, { items: store.progress.favoriteList(bankId) });
          if (m === 'DELETE') { store.progress.favoriteClear(bankId); return (res.writeHead(204), res.end()); }
        }
        if (segs.length === 5 && segs[4] === 'toggle' && m === 'POST') {
          const body = await readJsonBody(req);
          const key = body.question_key || body.questionKey;
          if (!key) return fail(res, 400, 'BAD_REQUEST', '缺少 question_key');
          return json(res, 200, store.progress.favoriteToggle(bankId, key));
        }
      }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    // ---- reviews（SRS 调度状态：PUT 整表 / PATCH 增量） ----
    if (segs.length === 4 && segs[1] === 'banks' && segs[3] === 'reviews') {
      const bankId = segs[2];
      if (m === 'GET') return json(res, 200, store.progress.reviewGet(bankId));
      if (m === 'PUT' || m === 'PATCH') {
        const body = await readJsonBody(req);
        // 契约 §6：体必须是 { items:{...}, revlog?:[], base_rev? }。
        // 缺 items 时旧实现把 body 本身当调度表，会把 base_rev/revlog 写成伪状态键污染 FSRS。
        const bad = reviewBodyError(body);
        if (bad) return fail(res, 400, 'BAD_REQUEST', bad);
        const map = body.items;
        // PUT = 整表替换；PATCH = 仅合并给出键（null 删除），上行体积随改动数而非库规模增长
        const saved = m === 'PUT'
          ? store.progress.reviewSave(bankId, map, { baseRev: body.base_rev })
          : store.progress.reviewPatch(bankId, map, { baseRev: body.base_rev });
        if (saved.conflict) {
          return json(res, 409, {
            error: { code: 'CONFLICT', message: '复习进度已在其他设备修改，请重试' },
            current: saved.current,
            rev: saved.rev
          });
        }
        let logged = 0;
        if (Array.isArray(body.revlog) && body.revlog.length) {
          store.revlog.append(body.revlog);
          logged = body.revlog.length;
        }
        return json(res, 200, { saved: Object.keys(map).length, logged: logged, rev: saved.rev });
      }
      if (m === 'DELETE') { store.progress.reviewRemove(bankId); return (res.writeHead(204), res.end()); }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    // ---- history ----
    if (segs.length === 2 && segs[1] === 'history') {
      if (m === 'GET') { const items = store.history.list(q.get('bank_id') || q.get('bankId')); return json(res, 200, { items: items, total: items.length }); }
      if (m === 'POST') return json(res, 201, store.history.add(await readJsonBody(req)));
      if (m === 'DELETE') { store.history.clear(q.get('bank_id') || q.get('bankId')); return (res.writeHead(204), res.end()); }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    if (segs.length === 3 && segs[1] === 'history') {
      if (m === 'PATCH') {
        const rec = store.history.update(segs[2], await readJsonBody(req));
        return rec ? json(res, 200, rec) : fail(res, 404, 'NOT_FOUND', '历史记录不存在');
      }
      if (m === 'DELETE') { store.history.remove(segs[2]); return (res.writeHead(204), res.end()); }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    // ---- session ----
    if (segs.length === 2 && segs[1] === 'session') {
      if (m === 'GET') { const s = store.session.load(); return s ? json(res, 200, s) : fail(res, 404, 'NOT_FOUND', '无会话'); }
      if (m === 'PUT') { store.session.save(await readJsonBody(req)); return json(res, 200, { saved: true }); }
      if (m === 'DELETE') { store.session.clear(); return (res.writeHead(204), res.end()); }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    // ---- stats ----
    if (segs.length === 2 && segs[1] === 'stats' && m === 'GET') {
      const bankId = q.get('bank_id') || q.get('bankId');
      const items = bankId ? store.questions.all(bankId) : store.banks.list().reduce((acc, b) => acc.concat(store.questions.all(b.id)), []);
      const byType = {};
      items.forEach((x) => { byType[x.type] = (byType[x.type] || 0) + 1; });
      return json(res, 200, { total: items.length, byType: byType });
    }
    // ---- revlog ----
    if (segs.length === 2 && segs[1] === 'revlog') {
      if (m === 'GET') { const items = store.revlog.list(); return json(res, 200, { items: items, total: items.length }); }
      if (m === 'POST') {
        const body = await readJsonBody(req);
        const items = store.revlog.append(body.items || []);
        return json(res, 200, { saved: Array.isArray(body.items) ? body.items.length : 0, items: items });
      }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    // ---- fsrs-weights ----
    if (segs.length === 2 && segs[1] === 'fsrs-weights') {
      if (m === 'GET') return json(res, 200, store.weights.read());
      if (m === 'PUT') { store.weights.write(await readJsonBody(req)); return json(res, 200, { saved: true }); }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    if (segs.length === 3 && segs[1] === 'fsrs-weights' && m === 'DELETE') {
      store.weights.remove(segs[2] === 'global' ? '' : segs[2]);
      return (res.writeHead(204), res.end());
    }
    // ---- backup ----
    if (segs.length === 2 && segs[1] === 'backup') {
      if (m === 'GET') return json(res, 200, { data: store.exportData() });
      if (m === 'POST') {
        const body = await readJsonBody(req);
        const mode = q.get('mode') === 'merge' ? 'merge' : 'replace';
        return json(res, 200, store.importData(body && body.data, mode));
      }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    // ---- assets（原始字节，无 multipart） ----
    if (segs.length === 2 && segs[1] === 'assets') {
      if (m === 'GET') { const ids = store.assets.ids(); return json(res, 200, { items: ids, total: ids.length }); }
      if (m === 'POST') {
        const bytes = await readBody(req);
        if (!bytes.length) return fail(res, 400, 'BAD_REQUEST', '空资产');
        const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
        return json(res, 201, store.assets.put(bytes, mime));
      }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }
    if (segs.length === 3 && segs[1] === 'assets') {
      const id = segs[2];
      if (m === 'GET') {
        const rec = store.assets.get(id);
        if (!rec) return fail(res, 404, 'NOT_FOUND', '资产不存在');
        res.writeHead(200, { 'Content-Type': rec.mime, 'Content-Length': rec.bytes.length, 'Cache-Control': 'no-store' });
        return res.end(Buffer.from(rec.bytes));
      }
      if (m === 'DELETE') { store.assets.remove(id); return (res.writeHead(204), res.end()); }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', m);
    }

    return fail(res, 404, 'NOT_FOUND', '未知 API：' + segs.join('/'));
  }

  async function readJsonBody(req) {
    const buf = await readBody(req);
    if (!buf.length) return {};
    try { return JSON.parse(buf.toString('utf8')); }
    catch (e) { const err = new Error('请求体不是合法 JSON'); err.status = 400; throw err; }
  }

  /** reviews 写入体校验（PUT 整表 / PATCH 增量共用）：items 必须是对象，revlog 若存在必须是数组 */
  function reviewBodyError(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !body.items || typeof body.items !== 'object' || Array.isArray(body.items)) {
      return 'items 必须为对象（content_hash → 调度状态）';
    }
    if (body.revlog !== undefined && !Array.isArray(body.revlog)) return 'revlog 必须为数组';
    return null;
  }

  return async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const segs = url.pathname.split('/').filter(Boolean);
    const cors = corsHeaders(req.headers.origin, opts.corsOrigin);
    if (cors) Object.keys(cors).forEach((k) => res.setHeader(k, cors[k]));
    if (req.method === 'OPTIONS') {
      if (!cors) { res.writeHead(403); res.end('Forbidden（CORS 未放行该来源）'); return; }
      res.writeHead(204);
      res.end();
      return;
    }
    try {
      if (segs[0] === 'api') return await api(req, res, url, segs);
      if (url.pathname === '/health') return json(res, 200, { ok: true, backend: 'qforge-reference', dataDir: store.root });
      const filePath = resolveSafePath(root, req.url, { denyDirs: [store.root] });
      if (!filePath) { res.writeHead(403); res.end('Forbidden'); return; }
      return sendFile(res, filePath, req.url);
    } catch (e) {
      const status = e && Number(e.status) ? Number(e.status) : 500;
      const code = status === 400 ? 'BAD_REQUEST' : status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL';
      return fail(res, status, code, (e && e.message) || '服务端错误');
    }
  };
}

/** 起服务（测试用 port:0 取随机端口） */
export function createServer(options) {
  options = options || {};
  const store = createStore(options.dataDir);
  const staticRoot = path.resolve(options.root || ROOT);
  // 数据目录若位于静态根内：静态服务已按绝对路径拒绝，但启动时仍显式告警，
  // 提醒部署者这是“被拒绝访问”而非“物理隔离”；彻底隔离请把 DATA_DIR 移出静态根。
  if (store.root === staticRoot || store.root.startsWith(staticRoot + path.sep)) {
    console.warn('[qforge] 注意：dataDir 位于静态根内（' + store.root + '），静态服务已拒绝访问；生产部署建议把 DATA_DIR 移出静态根。');
  }
  const handler = createHandler({
    store: store,
    root: options.root || ROOT,
    corsOrigin: options.corsOrigin == null ? (process.env.CORS_ORIGIN || '') : options.corsOrigin,
    token: options.token == null ? (process.env.API_TOKEN || '') : options.token,
    rateLimit: options.rateLimit,
    now: options.now
  });
  const server = http.createServer(handler);
  // Node 默认 keepAliveTimeout=5s 明显短于浏览器复用空闲 socket 的预期：空闲 >5s 后浏览器
  // 复用被回收的 socket 会得到 RST，DevTools 记 `net::ERR_ABORTED`（请求重发后才成功）。
  // 抬高到 >60s（headersTimeout 需 ≥ keepAliveTimeout），消除该类噪声。
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  const port = options.port == null ? DEFAULT_PORT : options.port;
  const host = options.host || '127.0.0.1';
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      resolve({
        server: server,
        store: store,
        port: server.address().port,
        dataDir: store.root,
        close: () => new Promise((r) => server.close(() => r()))
      });
    });
  });
}

/** 直接执行时启动（被 import 时不启动） */
export function run() {
  const dataDir = process.argv[4] || process.env.DATA_DIR || DEFAULT_DATA_DIR;
  const port = parseInt(process.argv[2] || process.env.PORT, 10) || DEFAULT_PORT;
  const host = process.argv[3] || process.env.HOST || '127.0.0.1';
  return createServer({ port: port, host: host, dataDir: dataDir }).then((s) => {
    const shown = host === '0.0.0.0' ? 'localhost（局域网可达）' : host;
    console.log('参考后端已启动: http://' + shown + ':' + s.port + '/  (监听 ' + host + '，静态根 ' + ROOT + '，数据目录 ' + s.dataDir + ')');
    console.log('前端切换：CONFIG.DATA_BACKEND="api" + API_BASE_URL=""（同源）或指向本服务');
    if (process.env.CORS_ORIGIN) console.log('CORS 放行来源：' + process.env.CORS_ORIGIN);
    return s;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
