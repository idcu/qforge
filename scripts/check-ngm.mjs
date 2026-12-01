#!/usr/bin/env node
/* check-ngm.mjs —— 消费方公共模块接线自检（零第三方依赖）
 *
 * 断言六件事：
 *   1. ngm.json 的 schemaVersion 为 3、每条依赖 ↔ ngm.lock 的模块条目一一对应，版本一致；
 *   2. ngm.vendor 下的物理模块目录与 lock 一一对应，无未登记模块；
 *   3. 源码/入口里出现的 ngm.vendor 路径都能归到已登记的 subPath；
 *   4. .ngm-version 与 lockfileVersion 3.0.0 存在且格式合理；
 *   5. lock 条目的 requiredBy 为数组（lock v3 恒写依赖图的直接边）；
 *   6. vendor **实际字节**与仓库内清单 `scripts/ngm-vendor-digest.json` 一致。
 *
 * 第 6 条的边界（必须诚实写明）：lock 的 moduleDigest 由 ngm 对 commit tree 计算，
 * `ngm verify --content` 才是来源证明；本脚本不调用 ngm，用仓库内 sha256 清单兜底。
 * 于是「有人手改了 vendor 文件」本地/CI 都会红并指出具体文件，而不必依赖本机装没装 ngm。
 * 清单的 lockModuleDigest 复制自 ngm.lock：lock 重新锁定而清单未刷新也会红。
 * 这段与 plotpin 的同名门禁同构——判据脚本**刻意不抽**成公共模块（各自的消费方约束不同，
 * 理由见 ngm-repo 的 `docs/decisions/0001-what-we-did-not-extract.md` §3.1）。
 *
 * 用法：
 *   node scripts/check-ngm.mjs                     校验（默认；verify:fast 第一道）
 *   node scripts/check-ngm.mjs --update-vendor-digest --reason "升级说明"
 *       按当前 vendor 字节重写清单（改 vendor 后必须执行；CI 禁止，必须留原因）
 *   node scripts/check-ngm.mjs --selftest          三种清单缺失的负例
 *
 * 只读；不调用 ngm，不访问网络。CI 与本地测试都可直接运行。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/* --root 仅供 --selftest 在临时根上构造「缺文件」负例；默认仍是仓库根。 */
const ARGS = process.argv.slice(2);
const rootIdx = ARGS.indexOf('--root');
const ROOT = rootIdx >= 0 && ARGS[rootIdx + 1]
  ? path.resolve(ARGS[rootIdx + 1])
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELFTEST = ARGS.includes('--selftest');
const REPO_SLUG = 'gitee:idcu/ngm-repo';
const VENDOR_REPO = 'gitee.com/idcu/ngm-repo';
const LOCKFILE_VERSION = '3.0.0';
const PROJECT_SCHEMA_VERSION = 3;
const errors = [];
const warnings = [];

const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
const fail = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);

/** 唯一的失败出口：缺失/非法清单与任何接线错误都从这里退 1（不允许静默 exit 0） */
function reportFailure() {
  console.error(`check-ngm: FAILED (${errors.length} error(s), ${warnings.length} warning(s))`);
  for (const e of errors) console.error(`  - ${e}`);
  for (const w of warnings) console.error(`  ! ${w}`);
  process.exit(1);
}

/* ---------- 自检：缺 ngm.json / ngm.lock / ngm.mappings.json 都必须 exit 1 ----------
   历史缺陷：整段接线检查包在 `if (project && lock)` 里，两个清单缺失时连错误汇总都跳过，
   于是「依赖清单没了」也能 exit 0——门禁在，但它不发火。这里用临时根把三种缺失各跑一遍。 */
if (SELFTEST) {
  const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qforge-ngm-selftest-'));
  const MANIFESTS = ['ngm.json', 'ngm.lock', 'ngm.mappings.json'];
  let ok = true;
  try {
    MANIFESTS.forEach((missing) => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.mkdirSync(tmpRoot, { recursive: true });
      MANIFESTS.forEach((f) => {
        if (f !== missing && fs.existsSync(path.join(SRC, f))) {
          fs.copyFileSync(path.join(SRC, f), path.join(tmpRoot, f));
        }
      });
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--root', tmpRoot], {
        encoding: 'utf8', cwd: tmpRoot
      });
      const out = (r.stdout || '') + (r.stderr || '');
      const hit = r.status === 1 && out.includes('缺少 ' + missing);
      console.log('[selftest] 缺 ' + missing + ' → exit=' + r.status + ' ' + (hit ? '已拦截' : '未拦截（门禁失效）'));
      if (!hit) ok = false;
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  process.exit(ok ? 0 : 1);
}


function readJson(relPath) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) {
    fail(`缺少 ${relPath}`);
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    fail(`${relPath} 不是合法 JSON：${e.message}`);
    return null;
  }
}

function isSemver(v) {
  return typeof v === 'string' && /^[0-9]+(?:\.[0-9]+){2}(?:-[0-9A-Za-z.-]+)?$/.test(v);
}

function semverFromRef(ref) {
  const m = String(ref || '').match(/\/v([0-9]+(?:\.[0-9]+){2}(?:-[0-9A-Za-z.-]+)?)$/);
  return m ? m[1] : null;
}

/* ---- vendor 字节锚定：清单里的 sha256 与 vendor 实际文件逐字节对 ----
   算法说明写进清单本身并被校验：换了算法（例如改成 sha1）时必须重跑 --update-vendor-digest，
   否则「清单还是旧的、判据已经变了」会静默变成永远绿。 */
const VENDOR_DIGEST_PATH = 'scripts/ngm-vendor-digest.json';
const VENDOR_HISTORY_PATH = 'scripts/ngm-vendor-digest-history.json';
const VENDOR_DIGEST_ALGORITHM = 'sha256 per file; module digest = sha256 of sorted "<rel>\\0<fileSha256>\\n"';
const sha256 = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');
const digestHex = (s) => createHash('sha256').update(s).digest('hex');
/* 用 execFileSync 传参数数组：走 cmd.exe 的字符串形式里 `^{commit}` 的 `^` 会被当转义符吃掉，
   祖先校验会永远落到「对象不存在」的降级分支（等于没校验）。 */
const gitOut = (args) => {
  try { return execFileSync('git', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
  catch (_) { return ''; }
};
const gitOk = (args) => {
  try { execFileSync('git', args, { cwd: ROOT, stdio: 'ignore' }); return true; }
  catch (_) { return false; }
};

function listModuleFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    if (fs.statSync(abs).isDirectory()) listModuleFiles(abs, base, out);
    else out.push({ abs, rel: path.relative(base, abs).replace(/\\/g, '/') });
  }
  return out;
}

/** 模块 vendor 目录的实际文件哈希与聚合摘要 */
function moduleVendorState(subPath) {
  const dir = path.join(ROOT, 'ngm.vendor', VENDOR_REPO, subPath);
  const files = {};
  for (const f of listModuleFiles(dir)) files[f.rel] = sha256(fs.readFileSync(f.abs));
  const canonical = Object.keys(files).sort().map((r) => `${r}\0${files[r]}\n`).join('');
  return { dir, files, digest: sha256(Buffer.from(canonical, 'utf8')) };
}

/* 重写清单必须留痕：history 每条由前一条 hash 串联，改任意字段或删条目都会断链，
   --check 同时要求最后一条与当前清单一致。重写它的人只能「加一条」，不能「改成对的」。 */
const historyPath = () => path.join(ROOT, VENDOR_HISTORY_PATH);
function readVendorHistory() {
  const p = historyPath();
  if (!fs.existsSync(p)) return { version: 1, entries: [] };
  try {
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!doc || !Array.isArray(doc.entries)) throw new Error('entries 必须为数组');
    return doc;
  } catch (e) {
    fail(`${VENDOR_HISTORY_PATH} 不合法：${e.message}`);
    return { version: 1, entries: [] };
  }
}
const chainHash = (prevHash, entry) => {
  const { hash, ...rest } = entry;
  return digestHex(prevHash + '\n' + JSON.stringify(rest));
};
function verifyVendorHistory(doc) {
  let prev = 'genesis';
  doc.entries.forEach((e, i) => {
    if (!e || !e.reason) fail(`${VENDOR_HISTORY_PATH} 第 ${i + 1} 条缺少 reason`);
    if (!e.head) fail(`${VENDOR_HISTORY_PATH} 第 ${i + 1} 条缺少 head`);
    const want = chainHash(prev, e);
    if (e.hash !== want) fail(`${VENDOR_HISTORY_PATH} 第 ${i + 1} 条哈希断链（历史被改写）`);
    prev = e.hash;
  });
  return doc.entries.length ? doc.entries[doc.entries.length - 1] : null;
}

function walkFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules' || name === 'ngm.vendor') continue;
    const abs = path.join(dir, name);
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      if (name === 'analysis' || name === 'data' || name.startsWith('.tmp-') || name === '.trae' || name === '.screenshots') continue;
      if (name === 'vendor' && path.basename(dir) === 'public') continue;
      walkFiles(abs, out);
    } else if (['.js', '.mjs', '.cjs', '.html'].includes(path.extname(name))) {
      out.push(abs);
    }
  }
}

const project = readJson('ngm.json');
const lock = readJson('ngm.lock');
const mappings = readJson('ngm.mappings.json');
const versionFile = path.join(ROOT, '.ngm-version');

if (!fs.existsSync(versionFile)) {
  fail('缺少 .ngm-version（消费方必须固定 ngm 构建版本）');
} else {
  const ngmVersion = fs.readFileSync(versionFile, 'utf8').trim();
  if (!isSemver(ngmVersion) || ngmVersion === '0.0.0-dev') {
    fail(`.ngm-version 的值不可用：${ngmVersion || '(空)'}`);
  }
}

if (project && lock) {
  if (project.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    fail(`ngm.json schemaVersion 应为 ${PROJECT_SCHEMA_VERSION}，实际 ${project.schemaVersion}`);
  }
  /* L-30：应用版本在 package.json 与 ngm.json 双写，此前无人比对——发版只改一处时
     清单仍是旧版，外部工具读到的是错的版本号。这里要求两者一致。 */
  const pkg = readJson('package.json');
  if (pkg && project.version !== pkg.version) {
    fail(`ngm.json version (${project.version}) 与 package.json version (${pkg.version}) 不一致`);
  }
  const declared = new Map();
  for (const d of project.dependencies || []) {
    if (d.name !== REPO_SLUG) {
      fail(`ngm.json 出现非预期依赖仓库：${d.name}`);
      continue;
    }
    if (!d.path) {
      fail(`ngm.json 依赖缺少 path：${JSON.stringify(d)}`);
      continue;
    }
    if (d.refType !== 'tag') {
      fail(`${d.path} 的 refType 必须是 tag，实际 ${d.refType}`);
    }
    const version = semverFromRef(d.ref);
    if (!version) {
      fail(`${d.path} 的 ref 不是 <path>/v<semver>：${d.ref}`);
      continue;
    }
    if (d.ref !== `${d.path}/v${version}`) {
      fail(`${d.path} 的 ref 与 path 不一致：${d.ref}`);
    }
    if (declared.has(d.path)) {
      fail(`ngm.json 重复声明模块：${d.path}`);
      continue;
    }
    declared.set(d.path, { ...d, version });
  }

  if (!lock.dependencies || !Array.isArray(lock.dependencies)) {
    fail('ngm.lock 缺少 dependencies 数组');
  } else {
    if (lock.version !== 1) {
      fail(`ngm.lock version 应为 1，实际 ${lock.version}`);
    }
    if (lock.lockfileVersion !== LOCKFILE_VERSION) {
      fail(`ngm.lock lockfileVersion 应为 ${LOCKFILE_VERSION}，实际 ${lock.lockfileVersion}`);
    }
    const locked = new Map();
    for (const d of lock.dependencies) {
      if (d.name !== REPO_SLUG) {
        fail(`ngm.lock 出现非预期依赖仓库：${d.name}`);
        continue;
      }
      if (!d.subPath) {
        fail(`ngm.lock 条目缺少 subPath：${JSON.stringify(d)}`);
        continue;
      }
      if (locked.has(d.subPath)) {
        fail(`ngm.lock 重复模块：${d.subPath}`);
        continue;
      }
      if (!isSemver(d.version)) fail(`${d.subPath} 的 lock version 不可用：${d.version}`);
      if (!/^[0-9a-f]{40}$/.test(String(d.commit))) fail(`${d.subPath} 的 commit 不是 40 位十六进制：${d.commit}`);
      if (!/^sha256:[0-9a-f]{64}$/.test(String(d.moduleDigest))) fail(`${d.subPath} 缺少合法 moduleDigest：${d.moduleDigest}`);
      if (!/^(sha1|sha256):[0-9a-f]{40,64}$/.test(String(d.subtreeOid))) fail(`${d.subPath} 缺少合法 subtreeOid：${d.subtreeOid}`);
      if (d.vendorPath !== VENDOR_REPO) fail(`${d.subPath} 的 vendorPath 应为 ${VENDOR_REPO}，实际 ${d.vendorPath}`);
      if (!Array.isArray(d.requiredBy)) fail(`${d.subPath} 的 requiredBy 应为数组（lock v3 必写）`);
      locked.set(d.subPath, d);
    }

    for (const [subPath, d] of declared) {
      const l = locked.get(subPath);
      if (!l) {
        fail(`ngm.json 声明了 ${subPath}，但 ngm.lock 没有对应条目`);
        continue;
      }
      if (l.version !== d.version) {
        fail(`${subPath} 版本不一致：ngm.json ${d.version} / ngm.lock ${l.version}`);
      }
    }
    for (const subPath of locked.keys()) {
      if (!declared.has(subPath)) fail(`ngm.lock 登记了未声明模块：${subPath}`);
    }

    for (const [subPath, d] of declared) {
      const moduleDir = path.join(ROOT, 'ngm.vendor', VENDOR_REPO, subPath);
      if (!fs.existsSync(moduleDir)) {
        fail(`${subPath} 的 vendor 目录不存在：${rel(moduleDir)}`);
        continue;
      }
      const manifestPath = path.join(moduleDir, 'ngm.json');
      if (!fs.existsSync(manifestPath)) {
        fail(`${subPath} 的 vendor ngm.json 不存在：${rel(manifestPath)}`);
        continue;
      }
      try {
        const vm = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (!String(vm.name || '').startsWith('@idcu/')) {
          fail(`${subPath} 的 vendor 模块名异常：${vm.name}`);
        }
        if (vm.version !== d.version) {
          fail(`${subPath} 的 vendor manifest 版本不一致：期望 ${d.version}，实际 ${vm.version}`);
        }
      } catch (e) {
        fail(`${subPath} 的 vendor ngm.json 不合法：${e.message}`);
      }
    }

    if (mappings) {
      const mapEntries = Array.isArray(mappings.mappings) ? mappings.mappings : [];
      const mapped = new Map();
      for (const m of mapEntries) {
        if (!m.path) continue;
        mapped.set(m.path, m);
        if (!declared.has(m.path)) fail(`ngm.mappings.json 登记了未声明模块：${m.path}`);
        if (m.to) {
          const abs = path.resolve(ROOT, m.to);
          if (!fs.existsSync(abs)) fail(`ngm.mappings.json 的 to 不存在：${m.to}`);
        }
      }
      for (const subPath of declared.keys()) {
        if (!mapped.has(subPath)) warn(`ngm.mappings.json 缺少 ${subPath} 的映射（不影响运行时）`);
      }
    }

    const vendorPackages = path.join(ROOT, 'ngm.vendor', VENDOR_REPO, 'packages');
    const found = new Set();
    if (fs.existsSync(vendorPackages)) {
      for (const domain of fs.readdirSync(vendorPackages)) {
        const domainDir = path.join(vendorPackages, domain);
        if (!fs.statSync(domainDir).isDirectory()) continue;
        for (const name of fs.readdirSync(domainDir)) {
          const moduleDir = path.join(domainDir, name);
          if (!fs.statSync(moduleDir).isDirectory()) continue;
          if (fs.existsSync(path.join(moduleDir, 'ngm.json'))) {
            found.add(`packages/${domain}/${name}`);
          }
        }
      }
    }
    for (const subPath of found) {
      if (!declared.has(subPath)) fail(`ngm.vendor 存在未登记模块：${subPath}`);
    }
    for (const subPath of declared.keys()) {
      if (!found.has(subPath)) fail(`ngm.vendor 缺少模块目录：${subPath}`);
    }

    const refCount = new Map();
    const files = [];
    walkFiles(ROOT, files);
    const refRe = /ngm\.vendor\/gitee\.com\/idcu\/ngm-repo\/(packages\/[A-Za-z0-9._/-]+)/g;
    for (const file of files) {
      if (file === fileURLToPath(import.meta.url)) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(refRe)) {
        const refPath = match[1].replace(/\/$/, '');
        let owner = null;
        for (const subPath of declared.keys()) {
          if (refPath === subPath || refPath.startsWith(`${subPath}/`)) {
            owner = subPath;
            break;
          }
        }
        if (!owner) {
          fail(`${rel(file)} 引用了未登记 vendor 模块：${refPath}`);
        } else {
          refCount.set(owner, (refCount.get(owner) || 0) + 1);
        }
      }
    }
    for (const subPath of declared.keys()) {
      if (!refCount.has(subPath)) warn(`${subPath} 没有在源码/入口中以字面路径出现（可能由动态路径拼接）`);
    }

    /* ---- 6. vendor 实际字节 ↔ 仓库内 sha256 清单 ----
       结构性检查（目录在、版本对）只能发现「少装/错版」，发现不了「文件被手改一行」：
       vendor 是随包分发的第三方字节，改了它等于改了上游结论却没有任何痕迹。
       这里逐文件比字节，红了直接指出被改的是哪个文件。 */
    if (process.argv.includes('--update-vendor-digest')) {
      const ri = process.argv.indexOf('--reason');
      const reason = ri >= 0 ? String(process.argv[ri + 1] || '').trim() : '';
      const isCI = !!(process.env.GITHUB_ACTIONS || process.env.GITEE_CI || process.env.GITLAB_CI
        || process.env.JENKINS_URL || process.env.BUILDKITE || process.env.TF_BUILD);
      if (isCI) {
        fail('CI 禁止重写 vendor 摘要：请在本地终端执行 --update-vendor-digest --reason "<说明>" 并提交');
      } else if (!reason) {
        fail('--update-vendor-digest 必须提供 --reason "<升级说明>"');
      } else {
        const doc = { algorithm: VENDOR_DIGEST_ALGORITHM, modules: {} };
        for (const subPath of declared.keys()) {
          const v = moduleVendorState(subPath);
          if (!fs.existsSync(v.dir)) continue;       /* 缺目录已在上面 fail */
          doc.modules[subPath] = {
            version: declared.get(subPath).version,
            lockModuleDigest: (locked.get(subPath) || {}).moduleDigest || '',
            digest: v.digest,
            files: v.files
          };
        }
        fs.writeFileSync(path.join(ROOT, VENDOR_DIGEST_PATH), JSON.stringify(doc, null, 2) + '\n');
        const history = readVendorHistory();
        const prevHash = history.entries.length ? history.entries[history.entries.length - 1].hash : 'genesis';
        const modules = {};
        for (const subPath of Object.keys(doc.modules).sort()) modules[subPath] = doc.modules[subPath].digest;
        const entry = { at: new Date().toISOString(), head: gitOut(['rev-parse', 'HEAD']), reason, modules };
        entry.hash = chainHash(prevHash, entry);
        history.entries.push(entry);
        fs.writeFileSync(historyPath(), JSON.stringify(history, null, 2) + '\n');
        console.log(`check-ngm: 已重写 ${VENDOR_DIGEST_PATH}（${Object.keys(doc.modules).length} 个模块 / `
          + `${Object.values(doc.modules).reduce((n, m) => n + Object.keys(m.files).length, 0)} 个文件）`);
        console.log(`check-ngm: 已追加 ${VENDOR_HISTORY_PATH}（第 ${history.entries.length} 条，head ${entry.head.slice(0, 8) || '未知'}；请提交两份文件）`);
      }
    } else {
      const doc = readJson(VENDOR_DIGEST_PATH);
      if (doc) {
        if (doc.algorithm !== VENDOR_DIGEST_ALGORITHM) {
          fail(`${VENDOR_DIGEST_PATH} 的算法说明已变化：请重跑 --update-vendor-digest`);
        }
        let verifiedFiles = 0;
        for (const subPath of declared.keys()) {
          const rec = (doc.modules || {})[subPath];
          if (!rec) {
            fail(`vendor 摘要清单缺少模块：${subPath}（运行 node scripts/check-ngm.mjs --update-vendor-digest）`);
            continue;
          }
          const lockDigest = (locked.get(subPath) || {}).moduleDigest || '';
          if (rec.lockModuleDigest !== lockDigest) {
            fail(`${subPath} 的 lock moduleDigest 与清单记录不一致（lock 已重新锁定？请重跑 --update-vendor-digest）`);
          }
          const v = moduleVendorState(subPath);
          const listed = rec.files || {};
          const changed = [], missing = [], extra = [];
          for (const [r, hash] of Object.entries(listed)) {
            if (!(r in v.files)) missing.push(r);
            else if (v.files[r] !== hash) changed.push(r);
          }
          for (const r of Object.keys(v.files)) if (!(r in listed)) extra.push(r);
          if (changed.length || missing.length || extra.length) {
            fail(`${subPath} 的 vendor 字节与清单不一致：改动 ${changed.length} / 缺失 ${missing.length} / 新增 ${extra.length}`
              + `（${[...changed, ...missing, ...extra].slice(0, 3).join('、')}）—— vendor 是上游字节，不许手改`);
          } else if (rec.digest !== v.digest) {
            fail(`${subPath} 的模块聚合摘要与清单不一致（请重跑 --update-vendor-digest）`);
          }
          verifiedFiles += Object.keys(listed).length;
        }
        for (const subPath of Object.keys(doc.modules || {})) {
          if (!declared.has(subPath)) fail(`vendor 摘要清单登记了未声明模块：${subPath}`);
        }
        console.log(`check-ngm: vendor 字节锚定 ${verifiedFiles} 个文件 / ${Object.keys(doc.modules || {}).length} 个模块`
          + '（moduleDigest 由 ngm verify --content 重放；此处是离线字节兜底）');
      }
      const history = readVendorHistory();
      const last = verifyVendorHistory(history);
      if (!last) {
        fail(`缺少 ${VENDOR_HISTORY_PATH}：请用 --update-vendor-digest --reason "<说明>" 重写并提交`);
      } else {
        const doc2 = readJson(VENDOR_DIGEST_PATH);
        if (doc2) {
          const modules = {};
          for (const subPath of Object.keys(doc2.modules || {}).sort()) modules[subPath] = doc2.modules[subPath].digest;
          if (JSON.stringify(modules) !== JSON.stringify(last.modules || {})) {
            fail(`${VENDOR_HISTORY_PATH} 最后一条与当前 vendor 摘要清单不一致（清单被改但未留痕？）`);
          }
        }
        const cur = gitOut(['rev-parse', 'HEAD']);
        if (!cur) {
          /* 非 git 检出（源码归档、门禁牙齿用的破坏副本）：链哈希仍能防改写，
             祖先关系无从校验，降级为告警而不是硬红。 */
          warn(`${VENDOR_HISTORY_PATH} 的 head 无法校验：当前目录不是 git 检出（链哈希校验仍生效）`);
        } else if (last.head && last.head !== cur) {
          if (!gitOk(['cat-file', '-e', String(last.head)])) {
            warn(`${VENDOR_HISTORY_PATH} 的 head ${String(last.head).slice(0, 8)} 不在当前克隆中，跳过祖先校验`);
          } else if (!gitOk(['merge-base', '--is-ancestor', String(last.head), cur])) {
            fail(`${VENDOR_HISTORY_PATH} 最后一条的 head ${String(last.head).slice(0, 8)} 不是当前 HEAD 的祖先`);
          }
        }
      }
    }

    const ngmVersion = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : '(missing)';
    /* 换行必须全 LF：moduleDigest 按**字节**算，CRLF 与 LF 是两个不同的内容。
       Windows 上 `core.autocrlf=true` 会在 checkout 时把 LF 换成 CRLF，于是 verify
       在本地红、在 Linux CI 绿——两边跑的是同一份代码，这类「平台相关」失效最难查。
       `.gitattributes` 的 `eol=lf` 是预防，这一条是**发现**：预防失效时它还在。 */
    const vendorDir = path.join(ROOT, 'ngm.vendor');
    const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.css', '.html']);
    const crlfFiles = [];
    const walkVendor = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const abs = path.join(dir, name);
        if (fs.statSync(abs).isDirectory()) { walkVendor(abs); continue; }
        if (!TEXT_EXT.has(path.extname(name))) continue;
        if (fs.readFileSync(abs).includes(0x0d)) crlfFiles.push(rel(abs));
      }
    };
    if (fs.existsSync(vendorDir)) walkVendor(vendorDir);
    if (crlfFiles.length) {
      fail(`ngm.vendor 里 ${crlfFiles.length} 个文件含 CRLF（应全为 LF）：${crlfFiles.slice(0, 3).join('、')}`
        + ' —— moduleDigest 按字节算，CRLF 会让 verify 在本机红、在 Linux CI 绿');
    }

    /* 适配层清单：公共模块升级改了导出名，适配层仍保留旧名字，调用方拿到 undefined，
       而没有任何东西会红。清单声明每个适配层依赖哪个公共模块、保留了哪些名字。
       反向扫全仓，保证新增适配层不会漏登记。 */
    const ADAPTER_MARK = /适配层|实现已抽到|实现由公共模块|保留原有.{0,20}全局导出名|适配 @idcu\//;
    const SKIP_SCAN = new Set(['node_modules', 'ngm.vendor', 'scripts', 'test', 'tests',
      'legacy', 'data', 'dist', 'analysis', '.trae', 'public', 'coverage', '.tmp']);
    const adapterFiles = [];
    const scanAdapters = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith('.') || SKIP_SCAN.has(name)) continue;
        const abs = path.join(dir, name);
        if (fs.statSync(abs).isDirectory()) { scanAdapters(abs); continue; }
        if (!name.endsWith('.js')) continue;
        if (ADAPTER_MARK.test(fs.readFileSync(abs, 'utf8').slice(0, 700))) adapterFiles.push(rel(abs));
      }
    };
    scanAdapters(ROOT);

    const adaptersDoc = readJson('contracts/adapters.json');
    if (!adaptersDoc) {
      fail('缺少 contracts/adapters.json（适配层清单本身也要在）');
    } else {
      const declaredPaths = new Set((project.dependencies || []).map((d) => d.path));
      const listed = new Set();
      for (const a of adaptersDoc.adapters || []) {
        listed.add(a.file);
        const full = path.join(ROOT, a.file);
        if (!fs.existsSync(full)) { fail(`适配层清单登记的文件不存在：${a.file}`); continue; }
        const src = fs.readFileSync(full, 'utf8');
        for (const m of a.modules || []) {
          if (!declaredPaths.has(m)) fail(`适配层 ${a.file} 声明依赖 ${m}，但 ngm.json 里没有`);
        }
        for (const k of a.keeps || []) {
          if (!src.includes(k)) fail(`适配层 ${a.file} 没有保留承诺的名字：${k}`);
        }
      }
      for (const f of adapterFiles) {
        if (!listed.has(f)) fail(`发现未登记的适配层：${f}（公共模块升级时它会静默失效）`);
      }
      console.log(`check-ngm: adapters ${listed.size} 条登记 / ${adapterFiles.length} 个实际适配层`);
    }

    if (errors.length) reportFailure();
    console.log(`check-ngm: OK (${declared.size} declared, ${locked.size} locked, ${found.size} vendor modules, ${refCount.size} referenced modules, ngm ${ngmVersion})`);
    for (const w of warnings) console.log(`  ! ${w}`);
  }
}

/* 清单缺失（project/lock 为 null）时上面的整段检查会被跳过——这里必须兜住，
   否则「缺少 ngm.json」只被记录、不会被读出来，进程仍 exit 0。 */
if (errors.length) reportFailure();
