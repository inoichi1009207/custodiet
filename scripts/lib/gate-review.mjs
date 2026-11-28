// 闸引擎的内容指纹与「审查到场记录」(批 313;规则 P 的取证面)。
//
// 为什么有它:规则 P 要「改了闸引擎文件的批,红队猎手 / 误拦猎手 / 跨模型三方都审过」。批 309 试过在关账时**事后从会话转录里重建**
//   「谁、什么时候、对着哪些改动审过」,三种推法(按批范围 / 按会话 / 按主会话写文件的时刻)各有看不见的角落
//   (子代理写的、merge / cherry-pick 带进来的、先改后开批的、换了会话的),补一处冒一处。
//   用户 2026-11-28 定的改法(原话「那就按甲来」):不事后猜;审查到场时记一行,绑闸引擎文件的**内容指纹**;关账只比对指纹。
//   先例是 GitHub 受保护分支:批准记在当时那一版上,内容变了旧批准自然不算。
//
// 本文件只做取数与落账,不做判断:欠不欠审的判定唯一实现在 gate-rules 的 `RULE_P._p.reviewVerdict`
//   (收尾钩子的提示看工作树现状,`batch-goal --clear / --dry-check` 看 HEAD,其余同一个函数)。
//
// ── 指纹 ──
//   对象 = 一棵工作树里匹配 `ENGINE_REL` 的文件(仓内相对路径;与规则 P 同一个正则对象,P 从这里 import)。
//   每个文件取 git 的 blob 号(工作树现状 = 「原样 git add 并提交后」会得到的 blob:干净的取索引,改过的 / 未跟踪的
//   在临时索引副本里 add 后取,见 worktreeFiles;提交走 `git ls-tree -r`),按路径排序后整体 sha256,取前 16 位十六进制。
//   ⇒ 换行设置不同的检出、已提交 / 未提交,只要内容相同就是同一个值。文件不在场就不进清单。
//   只读小命令:`node --no-warnings scripts/lib/gate-review.mjs --gate-fp [--dir <目录>] [--rev <提交>]` ⇒ 打印一行 `GATE_FP=<指纹>`。
//
// ── 到场记录 ──
//   落在**主检出**的 `.claude/.review-ledger.jsonl`(主检出 = `git rev-parse --git-common-dir` 的上一级;各工作树共用这一本,
//   「在工作树里审、合并后在主检出里关账」因此对得上)。一行一条,只追加:
//     · `{ kind: "review", cell, fp, at, origin }`——cell ∈ bypass(红队猎手)/ falseblock(误拦猎手)/ crossSub(跨模型替补);
//       收尾钩子写(条件见 hook-stop-closure 的 recordReviewArrivals);跨模型那一格不在这里,在 codex-run 自己的作业记录里(`gateFp`)。
//     · `{ kind: "baseline", fp, files, at, batch, checkout, via }`——每次成功关账记一行(不管这一批碰没碰闸)。
//   读不了 / 坏行 ⇒ 当作没有那些记录并出声,不抛。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** 本仓闸引擎(仓相对路径,锚定)。规则 P 的 `_p.ENGINE_REL` 就是这一个对象(安装器的清单口径也认它)。
 *  批 260 / 276 / 276b / P0 收口各轮纳入的文件见 gate-rules RULE_P 头注;改这里要同批改 ENGINE_PATHSPECS / ENGINE_PATH_RE /
 *  GATE_ENGINE / hunterBound(收尾闸自测「五处」那几条钉着)。 */
export const ENGINE_REL = /^scripts\/(?:hook-stop-closure|hook-guard|fp-audit|gate-replay|hook-remote-check|install-git-hooks|hook-start-gate|batch-goal|verify-laws|codex-run)\.mjs$|^scripts\/git-hooks\/[^/]*\.mjs$|^scripts\/lib\/(?:gate-[\w-]+|write-effects|write-checks|write-state|debt-schema|obligations|install-config)\.mjs$|^scripts\/gate-deps\/package(?:-lock)?\.json$/i;
/** 与 ENGINE_REL 同一口径的 git pathspec(收尾闸自测「五处同步」钉着;取清单时只按 `scripts` 收窄再按 ENGINE_REL 过滤——ls-tree 不认 :(glob))。 */
export const ENGINE_PATHSPECS = ["scripts/hook-stop-closure.mjs", "scripts/hook-guard.mjs", "scripts/fp-audit.mjs", "scripts/gate-replay.mjs", "scripts/hook-remote-check.mjs", "scripts/install-git-hooks.mjs", ":(glob)scripts/git-hooks/*.mjs", ":(glob)scripts/lib/gate-*.mjs",
  "scripts/lib/write-effects.mjs", "scripts/gate-deps/package.json", "scripts/gate-deps/package-lock.json",
  "scripts/hook-start-gate.mjs", "scripts/batch-goal.mjs", "scripts/verify-laws.mjs", "scripts/codex-run.mjs",
  "scripts/lib/write-checks.mjs", "scripts/lib/write-state.mjs", "scripts/lib/debt-schema.mjs", "scripts/lib/obligations.mjs", "scripts/lib/install-config.mjs"];

export const LEDGER_REL = path.join(".claude", ".review-ledger.jsonl");
export const CELLS = ["bypass", "falseblock", "crossSub"];
export const CELL_NAME = { bypass: "红队猎手 `_gate-bypass-hunter`", falseblock: "误拦猎手 `_gate-false-block-hunter`", cross: "跨模型(codex)", crossSub: "跨模型替补(grill 只读子代理)" };
/** 取指纹的命令(提示与拒绝那段话里原样给)。 */
export const FP_CMD = "node --no-warnings scripts/lib/gate-review.mjs --gate-fp";
export const FP_RE_SRC = "[0-9a-f]{16}";
export const CUSTODIET_MANIFEST = ".claude/custodiet-manifest.json";
/** codex-run 的作业目录(与 codex-run.mjs 的 JOB_ROOT 同一算法;那边改了这里要跟)。 */
export const JOB_ROOT = path.join(os.tmpdir(), "codex-run-jobs");

const git = (dir, args, input, env) => {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true, timeout: 20000, maxBuffer: 32 * 1024 * 1024, input, env: env || process.env });
  return r && r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
};

/** 这棵工作树的仓根、git 公共目录与主检出。不在 git 仓里 / git 跑不起来 ⇒ null。 */
export function repoInfo(dir = process.cwd()) {
  const out = git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
  if (!out) return null;
  const [top, common] = out.split(/\r?\n/).map((s) => s.trim());
  if (!top || !common) return null;
  const main = path.basename(common).toLowerCase() === ".git" ? path.dirname(common) : common;
  return { top, common, main };
}

const sortedPaths = (files) => Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
/** 文件清单 { 路径: blob } ⇒ 指纹(16 位十六进制)。空清单也有一个固定值。 */
export function combineFp(files) {
  const h = crypto.createHash("sha256");
  for (const p of sortedPaths(files || {})) h.update(`${p}\0${String(files[p]).toLowerCase()}\n`);
  return h.digest("hex").slice(0, 16);
}

/** `ls-files -s -z` 的输出 ⇒ { 路径: { blob, stage } }。 */
const parseStage = (out) => {
  const m = {};
  for (const ent of String(out || "").split("\0").filter(Boolean)) {
    const x = /^(\d+) ([0-9a-f]{40,64}) (\d)\t(.+)$/i.exec(ent);
    if (x) m[x[4]] = { blob: x[2].toLowerCase(), stage: x[3] };
  }
  return m;
};
/** 工作树现状的闸文件清单(含已暂存 / 未暂存的改动与未跟踪的新文件;被忽略的不算;不在磁盘上的不算)。取不到 ⇒ null。
 *  不变量(审查回件 A,批 313 r1):每个 blob 号 == 「把工作树现状原样 `git add` 并提交后,`ls-tree` 会给出的 blob 号」,对任何 git 配置成立。
 *  原用 `hash-object --stdin-paths`:它不读索引,索引里本来是 CRLF 的文件在 autocrlf=true 下被它归一成 LF,而 `git add` 照 CRLF 入库(safer-crlf)
 *  ⇒ 两种取法恒不等,改闸的批怎么重审都 review-missing。现在:干净的已跟踪文件直接取索引 blob(提交时就是它);
 *  改过的、冲突中的、未跟踪的,在**真实索引的临时副本**里 `git add` 后读 blob(GIT_INDEX_FILE;真实索引不动;blob 写进对象库,与 hash-object -w 同)。 */
export function worktreeFiles(top) {
  const onDisk = (p) => { try { return fs.statSync(path.join(top, p)).isFile(); } catch { return false; } };
  const idxOut = git(top, ["ls-files", "-s", "-z", "--", "scripts"]);
  const dirtyOut = git(top, ["diff-files", "--name-only", "-z", "--", "scripts"]);
  const untrOut = git(top, ["ls-files", "-z", "-o", "--exclude-standard", "--", "scripts"]);
  if (idxOut === null || dirtyOut === null || untrOut === null) return null;
  const idx = parseStage(idxOut), dirty = new Set(dirtyOut.split("\0").filter(Boolean));
  const files = {}, need = [];
  for (const [p, e] of Object.entries(idx)) {
    if (!ENGINE_REL.test(p) || !onDisk(p)) continue;
    if (e.stage === "0" && !dirty.has(p)) files[p] = e.blob; else need.push(p);
  }
  for (const p of [...new Set(untrOut.split("\0").filter(Boolean))]) if (ENGINE_REL.test(p) && onDisk(p) && !(p in files) && !need.includes(p)) need.push(p);
  if (!need.length) return files;
  const gp = git(top, ["rev-parse", "--git-path", "index"]);
  if (gp === null) return null;
  const real = path.resolve(top, gp.trim());
  let tdir = null;
  try {
    tdir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-fp-idx-"));
    const tidx = path.join(tdir, "index");
    if (fs.existsSync(real)) fs.copyFileSync(real, tidx);
    const env = { ...process.env, GIT_INDEX_FILE: tidx };
    if (git(top, ["add", "--", ...need], undefined, env) === null) return null;
    const got = parseStage(git(top, ["ls-files", "-s", "-z", "--", ...need], undefined, env));
    for (const p of need) { if (!got[p] || got[p].stage !== "0") return null; files[p] = got[p].blob; }
    return files;
  } catch { return null; }
  finally { if (tdir) { try { fs.rmSync(tdir, { recursive: true, force: true }); } catch { /* 清不掉不判 */ } } }
}

/** 某个提交那棵树的闸文件清单。取不到(提交不存在、git 失败)⇒ null。 */
export function treeFiles(top, rev) {
  if (typeof rev !== "string" || !rev.trim() || /^-/.test(rev)) return null;
  const out = git(top, ["ls-tree", "-r", "-z", "--full-tree", `${rev}^{tree}`, "--", "scripts"]);
  if (out === null) return null;
  const files = {};
  for (const ent of out.split("\0").filter(Boolean)) {
    const m = /^(\d+) (\w+) ([0-9a-f]{40,64})\t(.+)$/i.exec(ent);
    if (!m || m[2] !== "blob" || !ENGINE_REL.test(m[4])) continue;
    files[m[4]] = m[3].toLowerCase();
  }
  return files;
}

/** 指纹:`{ fp, files, top, common, main }`;取不到 ⇒ null。rev 缺省 ⇒ 工作树现状。 */
export function gateFingerprint({ dir = process.cwd(), rev = null } = {}) {
  const info = repoInfo(dir);
  if (!info) return null;
  const files = rev ? treeFiles(info.top, rev) : worktreeFiles(info.top);
  if (!files) return null;
  return { fp: combineFp(files), files, ...info };
}

/** 两份清单之间变了哪些闸文件:[{ path, was, now }](was / now 为 null = 那一边没有)。 */
export function changedFiles(a, b) {
  const A = a || {}, B = b || {}, out = [];
  for (const p of [...new Set([...Object.keys(A), ...Object.keys(B)])].sort()) {
    if (A[p] !== B[p]) out.push({ path: p, was: A[p] || null, now: B[p] || null });
  }
  return out;
}

export const ledgerFile = (info) => path.join(info.main, LEDGER_REL);

/** 读到场记录:`{ rows, bad, error }`。文件不在 ⇒ 空、不算错;读不了 ⇒ error;坏行(半行、不是对象)⇒ 跳过并计数。 */
export function readLedger(file) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) { return { rows: [], bad: 0, error: e && e.code === "ENOENT" ? null : String((e && e.code) || e).slice(0, 80) }; }
  const rows = []; let bad = 0;
  for (const l of raw.split("\n")) {
    if (!l.trim()) continue;
    let o; try { o = JSON.parse(l); } catch { bad++; continue; }
    if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.fp !== "string" || !new RegExp(`^${FP_RE_SRC}$`).test(o.fp)) { bad++; continue; }
    rows.push(o);
  }
  return { rows, bad, error: null };
}

/** 追加若干行(每行一次 appendFileSync;目录不在就建)。返回 { ok, error }。 */
export function appendLedger(file, rows) {
  try {
    if (!rows || !rows.length) return { ok: true, error: null };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: String((e && e.code) || e).slice(0, 80) }; }
}

/** 内容摘要 = CRLF 归一为 LF 后的 sha256(与安装器写清单的口径一致)。 */
export const contentDigest = (s) => crypto.createHash("sha256").update(String(s).replace(/\r\n/g, "\n"), "utf8").digest("hex");

/** 原样装入的整树核法(参照清单取不到时的退路,见 vendoredChange):清单(`.claude/custodiet-manifest.json`,源树干净)逐个覆盖这份清单里的每个闸文件,且内容摘要相等。
 *  与改前 P 的 `vendoredEngine` 同一认法,只是对象从「一个提交里改到的闸文件」换成「整棵树的闸文件」。
 *  readText(相对路径) ⇒ 内容或 null。任何一步取不到 ⇒ false(偏严:照旧要三方)。 */
export function vendoredTree(files, readText) {
  try {
    const paths = Object.keys(files || {});
    if (!paths.length) return false;
    const m = JSON.parse(String(readText(CUSTODIET_MANIFEST) || ""));
    const want = m && typeof m.files === "object" && m.files ? m.files : null;
    if (!want || m.sourceClean !== true) return false;
    return paths.every((p) => {
      const w = want[p];
      if (typeof w !== "string" || !/^[0-9a-f]{64}$/i.test(w)) return false;
      const body = readText(p);
      return typeof body === "string" && contentDigest(body) === w.toLowerCase();
    });
  } catch { return false; }
}

/** 原样装入(审查回件 B,批 313 r1):相对参照 `ref`(本检出最近一条基线行的文件清单;没有就是批基点那棵树的)**变了的那些闸文件**
 *  全部在树里、在清单里、内容摘要与清单一致,且没有任何闸文件相对参照被删掉 ⇒ 真。
 *  只核变了的:安装方自己的同名闸件(不在清单里、本批没动)不该让升级豁免整个失效(误拦猎手 FB-5:真实安装方仓 28 个里 4 个不在清单)。
 *  删掉一个装进来的闸文件、剩下的仍一致 ⇒ 不算(红队 BP-5;改前的逐提交认法也明写删除 / 改名不算)。
 *  ref 取不到(null)⇒ 退回整树核法 vendoredTree(偏严)。清单缺失 / 坏 / sourceClean 不为真 ⇒ 假。变了的集合为空 ⇒ 假(那是「没变」,走不到这里)。 */
export function vendoredChange(files, ref, readText) {
  if (!ref || typeof ref !== "object") return vendoredTree(files, readText);
  try {
    const cur = files || {};
    if (Object.keys(ref).some((p) => !(p in cur))) return false;
    const changed = Object.keys(cur).filter((p) => cur[p] !== ref[p]);
    if (!changed.length) return false;
    const m = JSON.parse(String(readText(CUSTODIET_MANIFEST) || ""));
    const want = m && typeof m.files === "object" && m.files ? m.files : null;
    if (!want || m.sourceClean !== true) return false;
    return changed.every((p) => {
      const w = want[p];
      if (typeof w !== "string" || !/^[0-9a-f]{64}$/i.test(w)) return false;
      const body = readText(p);
      return typeof body === "string" && contentDigest(body) === w.toLowerCase();
    });
  } catch { return false; }
}

/** 作业目录(cwd 往上找第一个含 `.git` 的祖先;不起 git)。找不到 ⇒ null。 */
function gitTopOf(cwd) {
  try {
    let d = String(cwd || "").replace(/^\\\\\?\\/, "").replace(/^\/\/\?\//, "");
    if (!d) return null;
    try { d = fs.realpathSync.native(d); } catch { /* 用原值 */ }
    for (let i = 0; i < 64; i++) {
      if (fs.existsSync(path.join(d, ".git"))) return d;
      const up = path.dirname(d);
      if (up === d) return null;
      d = up;
    }
  } catch { /* 取不到 */ }
  return null;
}
const ms = (v) => (Number.isFinite(v) ? v : (() => { const t = Date.parse(String(v ?? "")); return Number.isFinite(t) ? t : null; })());

/** 读 codex-run 的作业记录(只取判据要的字段)。只留带本指纹的,和没带指纹、发起不早于 since 的(通道不可用的旧记录与诊断用)。
 *  读不了的单份跳过;目录读不了 ⇒ []。每目录最多看 3000 份(与收尾钩子的 listJobs 同一上限)。 */
export function readJobRecords(fp, since = null, dir = JOB_ROOT) {
  const out = [], tops = new Map();
  let names;
  try { names = fs.readdirSync(dir).filter((n) => /^[A-Za-z0-9_-]{1,64}\.json$/.test(n)); } catch { return out; }
  for (const n of names.slice(-3000)) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }
    if (!j || typeof j !== "object") continue;
    const startedAt = ms(j.startedAt);
    const mine = typeof j.gateFp === "string" && j.gateFp === fp;
    const loose = Number.isFinite(since) && Number.isFinite(startedAt) && startedAt >= since;
    if (!mine && !loose) continue;
    const ck = String(j.gateTop || j.cwd || "");
    if (!tops.has(ck)) tops.set(ck, j.gateTop ? String(j.gateTop) : gitTopOf(ck));
    out.push({ id: String(j.id || n.slice(0, -5)), state: typeof j.state === "string" ? j.state : null, exitCode: Number.isFinite(j.exitCode) ? j.exitCode : null,
      threadId: typeof j.threadId === "string" ? j.threadId : null, startedAt, resultAt: ms(j.resultAt), endedAt: ms(j.endedAt),
      top: tops.get(ck), gateFp: typeof j.gateFp === "string" ? j.gateFp : null,
      ...(Object.prototype.hasOwnProperty.call(j, "binSource") ? { binSource: j.binSource } : {}),
      ...(j.unavailable && typeof j.unavailable === "object" ? { unavailable: { reason: typeof j.unavailable.reason === "string" ? j.unavailable.reason : null } } : {}) });
  }
  return out;
}

/** 判定要的全部事实(只取数,不判;判定在 RULE_P._p.reviewVerdict)。mode:"head"(关账)/ "worktree"(收尾钩子)。
 *  按「便宜的先取、够判就停」:现值在已认可的指纹里 ⇒ 到此为止(不读作业记录、不核清单)。
 *  batch = 批状态({ baseCommit, armedAt },可缺)。返回 `{ error }` = 现值都取不到。 */
export function gatherReviewFacts({ dir = process.cwd(), mode = "head", batch = null, jobsDir = JOB_ROOT } = {}) {
  const info = repoInfo(dir);
  if (!info) return { error: "不在 git 仓里或 git 跑不起来" };
  const files = mode === "worktree" ? worktreeFiles(info.top) : treeFiles(info.top, "HEAD");
  if (!files) return { error: mode === "worktree" ? "取不到工作树的闸文件清单" : "取不到 HEAD 的闸文件清单" };
  const current = { fp: combineFp(files), files };
  const ledger = ledgerFile(info);
  const led = readLedger(ledger);
  const baselines = led.rows.filter((r) => r.kind === "baseline");
  const facts = { mode, current, ledger, ledgerError: led.error, badRows: led.bad, checkout: info.top,
    accepted: [...new Set(baselines.map((r) => r.fp))],
    lastBaseline: (() => { const own = baselines.filter((r) => r.checkout === info.top); const b = (own.length ? own : baselines).at(-1); return b ? { fp: b.fp, files: b.files && typeof b.files === "object" ? b.files : null, at: ms(b.at) } : null; })(),
    rows: led.rows.filter((r) => r.kind === "review" && CELLS.includes(r.cell)) };
  if (facts.accepted.includes(current.fp)) return facts;
  const base = batch && typeof batch.baseCommit === "string" && /^[0-9a-f]{7,64}$/i.test(batch.baseCommit) ? batch.baseCommit : null;
  if (!facts.accepted.length) {
    // 收尾钩子:没有基线也没有批基点 ⇒ 退用 HEAD(只看得见「工作树里没提交的闸改动」)
    const rev = base || (mode === "worktree" ? "HEAD" : null);
    if (!rev) facts.noBase = true;
    else {
      const bf = treeFiles(info.top, rev);
      if (bf) facts.base = { fp: combineFp(bf), files: bf, rev };
      else facts.baseError = `取不到 ${String(rev).slice(0, 12)} 的闸文件清单`;
    }
    if (facts.noBase || facts.baseError || (facts.base && facts.base.fp === current.fp)) return facts;
  }
  // 原样装入的参照(审查回件 B):本检出最近一条基线行的文件清单;没有就批基点那棵树的;都取不到 ⇒ null(整树核)
  const ownB = baselines.filter((r) => r.checkout === info.top && r.files && typeof r.files === "object").at(-1);
  let ref = ownB ? ownB.files : (facts.base ? facts.base.files : null);
  if (!ref && base) ref = treeFiles(info.top, base);
  facts.vendored = vendoredChange(files, ref, mode === "worktree"
    ? (rel) => { try { return fs.readFileSync(path.join(info.top, rel), "utf8"); } catch { return null; } }
    : (rel) => git(info.top, ["show", `HEAD:${rel}`]));
  if (facts.vendored) return facts;
  const armed = ms(batch && batch.armedAt);
  const since = [armed, facts.lastBaseline && facts.lastBaseline.at].filter(Number.isFinite);
  facts.since = since.length ? Math.max(...since) : null;
  facts.jobs = { root: info.top, list: readJobRecords(current.fp, facts.since, jobsDir) };
  return facts;
}

// ── CLI ──
const SELF = fileURLToPath(import.meta.url);
if (path.resolve(process.argv[1] || "") === path.resolve(SELF)) {
  const argv = process.argv.slice(2);
  const val = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes("--self-test")) {
    const { selfTest } = await import("./gate-review.selftest.mjs");
    process.exit(selfTest({ ENGINE_REL, ENGINE_PATHSPECS, CUSTODIET_MANIFEST, repoInfo, combineFp, worktreeFiles, treeFiles, gateFingerprint, changedFiles, ledgerFile, readLedger, appendLedger, contentDigest, vendoredTree, vendoredChange, readJobRecords, gatherReviewFacts }));
  }
  if (argv.includes("--gate-fp")) {
    const dir = val("--dir") || process.cwd(), rev = val("--rev") || null;
    const r = gateFingerprint({ dir, rev });
    if (!r) { console.error(`取不到闸引擎指纹:${dir}${rev ? ` @ ${rev}` : ""} 不是 git 仓,或 git 跑不起来 / 提交不存在`); process.exit(1); }
    console.log(`GATE_FP=${r.fp}`);
    if (argv.includes("--list")) for (const p of sortedPaths(r.files)) console.log(`${r.files[p].slice(0, 12)} ${p}`);
    process.exit(0);
  }
  console.error("用法:node --no-warnings scripts/lib/gate-review.mjs --gate-fp [--dir <目录>] [--rev <提交>] [--list] | --self-test");
  process.exit(2);
}
