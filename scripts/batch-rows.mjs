#!/usr/bin/env node
// batch-rows.mjs —— 每批记一行数据(流程图第 5 站「记一行数据」;0.18.0)。
//
// 做什么:对台账里每个已结清的批(以及发车脚本停下的批)给出一行,把散在各本台账里、属于这一批的数汇到一起,
//   落在**主检出**的 `.claude/.batch-rows.jsonl`(工作树里跑也写主检出那一份;主检出的找法同 lib/gate-review 的 repoInfo)。
//   一行八类:身份与时间、指令与主尺、完成条件、闸、审查、发车、方向复核、放宽记录。用法与每个字段的来源见 docs/batch-rows.md。
//
// 三条不变量(改这里先读):
//   ① 取不到就是空(null),并在 `empty[<字段路径>]` 写一句原因与原因码;**绝不写成 0**。
//      「0 次」只在来源读到了、覆盖了本批整个窗口、窗口里确实没有时才写。台账不在、读不了、最早一条晚于武装、
//      窗口里夹着读不懂的行、字段是后来才有的——都是「没观测到」,写空。
//   ② 归属拿不准就不算。一条记录要算进本批,得有时间之外的联系:会话号是武装本批的会话(arm 行的 armedBy),
//      或者记录出自发车脚本给本批建的工作树。只对得上时间窗口的(codex 作业记录没有会话号;别的会话在同一检出里留下的报警)
//      不算进本批的数,另记在各节的 `uncertain` 里,解释输出(--explain)会说有几条。
//      关账那一轮:结清落盘以后、那一轮收尾时闸才记报警。结清之后到下一个轮次边界(心跳「全过」或本会话没被拦的收尾,至多 30 分钟)
//      之间本会话的收尾算本批。同一轮里既结清一批又武装另一批的,那一段的收尾两批都不算(记成「两批共用的一轮」)。详见 intervalsOf。
//   ③ 关账当时就算,不回头翻转录补。要读转录才有的数(方向复核),只在这一批**第一次**生成行时读;之后的版本原样沿用第一次的结果。
//      读不懂转录就安静地填空。主尺不读转录:关账时已经算好存在结清行里。
//      报警与申诉的「只是下界」核对(会话目录停在后来删掉的工作树里收尾过)同理,见 stopCheck;读不懂就标下界,不退回成精确数。
//
// 幂等与版本:同一批(批号 + 武装时刻)已有行、而算出来的内容摘要没变 ⇒ 不追加;变了 ⇒ 追加新版本(`version` +1,
//   `supersedes` 写明取代的是哪一版),旧行不改不删。来源后来消失(临时目录被清、台账被删)导致某一节变空的,
//   沿用之前观测到的值(`carried` 记从第几版沿用),不因此出新版本。
//
// 命令行:
//   node --no-warnings scripts/batch-rows.mjs                补齐并打印一张表(缺省)
//   node --no-warnings scripts/batch-rows.mjs --batch <批号>  补齐,只打印这一批
//   node --no-warnings scripts/batch-rows.mjs --json          补齐,每批最新一行按 JSON 一行一条打印
//   node --no-warnings scripts/batch-rows.mjs --explain <批号>   补齐,逐个字段写来源、空值原因、拿不准的条数
//   附加:--dir <检出>(缺省当前目录)、--no-write(只算不落盘)、--self-test
// 退出码:0 正常;2 用法错或不在 git 仓里;1 内部错误。
//
// 不是闸引擎文件(不在 lib/gate-review 的 ENGINE_REL 里);只读各本台账,只写 `.claude/.batch-rows.jsonl`。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { repoInfo, JOB_ROOT } from "./lib/gate-review.mjs";
import { ledgerAppend } from "./lib/ledger-chain.mjs";
import { transcriptDirs } from "./lib/write-checks.mjs";

export const ROWS_REL = path.join(".claude", ".batch-rows.jsonl");
export const ROW_V = 1;
const DAY = 86_400_000;
/** 同一次收尾钩子写下的几行(只记账那行、主落账那行、到场记录)之间的时间差上限。 */
const SLACK_MS = 10_000;
const CELLS = ["bypass", "falseblock", "crossSub"];

/** 空值原因码 ⇒ 一句通用说明(行里另有针对这一格的具体原因)。 */
export const EMPTY_CODES = {
  "no-source": "没有结构化来源",
  "not-batch-run": "交互会话里开的批",
  "not-closed": "批没有结清",
  "ledger-absent": "台账文件不在",
  "ledger-unreadable": "台账读不了",
  "ledger-later": "台账最早一条记录晚于本批武装,之前的没观测到",
  "bad-lines": "本批窗口内夹着读不懂的行",
  "field-later": "这一版之前的记录没有这个字段",
  "not-recorded": "这一批没有登记这一项",
  "unmeasured": "关账时量不出",
  "no-sessions": "武装行没有记武装者会话号,归不了属",
  "transcript-absent": "会话转录不在",
  "no-attribution": "记录只对得上时间窗口,没有会话号或批号,不算进本批",
  "jobs-cleaned": "作业目录里早于本批的记录可能已被清掉",
};
/** 「只是下界」的原因码(partial[<节>]):值读到了一部分,真数可能更大。打表时这一格前面带 ≥。 */
export const PARTIAL_CODES = {
  "stops-elsewhere": "有几次收尾的工作目录在读不到的检出(用完删掉的工作树)里,那几次的报警和申诉读不到",
  "blocked-mismatch": "转录里「收尾闸阻断」的次数比台账里读到的多",
  "transcript-absent": "会话转录不在,核不了收尾都落在哪个检出",
  "transcript-unparsed": "会话转录读不懂(内部格式变了?),核不了收尾都落在哪个检出",
};

/** 各节的来源(--explain 用;与 docs/batch-rows.md 同口径)。 */
export const FIELD_SOURCES = {
  identity: "批台账 .claude/.batch-goal.jsonl 的 arm / clear 行;工作树里开的批读工作树自己的台账,工作树已删时读主检出的 .batch-goal.worktrees.jsonl 镜像(只有 arm / clear 两种行)。发车脚本停下的批,结束时刻取运行状态的 updatedAt",
  instruction: "clear 行(没结清的取 arm 行)的 instruction;主尺取 clear 行的 ruler(关账时算好存下的)",
  conditions: "clear 行的 conditions / checks / verdicts / decisions / outcomes / withdrawn;强过检查取批台账里本批窗口内的 force-over-checks 行",
  "gate.alerts": "各检出的 .claude/.gate-alerts.jsonl(收尾闸每次有命中时记一行;只记账档另记一行,按会话号 + 转录条目数并成一次收尾)。关账那一轮的边界看 .claude/.gate-heartbeat.log 的「全过」行",
  "gate.fp": "各检出的 .claude/.gate-fp-ledger.jsonl:claimed_fp(申诉,自签误报)按它指向的那次报警归属;盲审结论取 fp_audit 行,撤回取 retraction 行",
  "review.p": "clear 行的 review(关账时规则 P 的结论;0.17.0 起)",
  "review.arrivals": "主检出的 .claude/.review-ledger.jsonl 的 review 行(收尾钩子在审查回件到场时记),按 origin.sid 与时刻归属",
  "review.codex": "codex-run 的作业目录(系统临时目录下 codex-run-jobs,可能被清)。作业记录没有会话号:发车脚本的批按「作业目录在本批工作树里」归属;交互会话的批只列窗口内的候选,不算进本批",
  launch: "主检出 .claude/.batch-run/<批号>.json(运行状态)与 runs.jsonl;花费、轮数、时长、模型取无头运行 result 里的原生字段(0.18.0 起发车脚本把它们存进拉起记录的 native)",
  judge: "发车脚本的批:运行状态里的 judge;交互会话的批:会话转录目录 <会话号>/subagents 下 agentType 为 _direction-judge 的子代理转录(内部格式,只在第一次生成行时读)",
  relax: "没有结构化来源",
};

// ── 小工具 ───────────────────────────────────────────────────────────────────────────
const fwd = (p) => String(p || "").replace(/\\/g, "/");
const normPath = (p) => fwd(p).replace(/^\/\/\?\//, "").replace(/\/+$/, "").toLowerCase();
const under = (p, root) => { const a = normPath(p), b = normPath(root); return !!a && !!b && (a === b || a.startsWith(b + "/")); };
const ms = (v) => { if (Number.isFinite(v)) return v; const t = Date.parse(String(v ?? "")); return Number.isFinite(t) ? t : null; };
const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : null);
const arr = (v) => (Array.isArray(v) ? v : []);
const E = (code, why) => ({ code, why });
const cut = (s, n) => { const x = String(s ?? ""); return x.length > n ? x.slice(0, n) + "…" : x; };
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
function readText(file) {
  try { return { text: fs.readFileSync(file, "utf8"), exists: true, error: null }; }
  catch (e) { return e && e.code === "ENOENT" ? { text: null, exists: false, error: null } : { text: null, exists: true, error: String((e && e.code) || e).slice(0, 80) }; }
}

/** 一份 JSONL ⇒ { exists, error, rows:[{o,i,t}], bad:[行号], badSpans:[[前一条好行的时刻, 后一条好行的时刻]], firstT }。
 *  链首(genesis)行不算记录。坏行的位置用前后好行的时刻夹住,判它落没落在某个窗口里。 */
export function parseLedger(src, tsOf) {
  const L = { exists: !!src.exists, error: src.error || null, rows: [], bad: [], badSpans: [], firstT: null };
  if (typeof src.text !== "string") return L;
  const lines = src.text.split("\n");
  lines.forEach((l, i) => {
    if (!l.trim()) return;
    let o; try { o = JSON.parse(l); } catch { L.bad.push(i); return; }
    if (!o || typeof o !== "object" || Array.isArray(o)) { L.bad.push(i); return; }
    if (o.genesis) return;
    L.rows.push({ o, i, t: tsOf(o) });
  });
  for (const r of L.rows) if (Number.isFinite(r.t) && (L.firstT === null || r.t < L.firstT)) L.firstT = r.t;
  for (const b of L.bad) {
    let lo = -Infinity, hi = Infinity;
    for (const r of L.rows) { if (!Number.isFinite(r.t)) continue; if (r.i < b) lo = Math.max(lo, r.t); else if (r.i > b && r.t < hi) hi = r.t; }
    L.badSpans.push([lo, hi]);
  }
  return L;
}
const spanHits = (L, a, c) => L.badSpans.filter(([lo, hi]) => lo <= c && hi >= a).length;

/** 一本台账能不能为窗口 [a, c] 作证。home = 本批所在检出的那一本(要求覆盖整个窗口);其余检出的只是补充(不在就跳过)。 */
/** fresh = 本批所在检出是发车脚本为本批新建的工作树(台账不可能早于武装),gateRan = 那棵树里有本批窗口内收尾闸跑过的证据(心跳或报警):
 *  这时台账不在 = 窗口里确实没记过,按空台账算;没有闸跑过的证据就仍是「没观测到」。 */
function ledgerGate(L, a, c, label, home, { fresh = false, gateRan = false } = {}) {
  const absentOk = home && fresh && gateRan;
  if (!L || !L.exists) { if (L && L.error) return E("ledger-unreadable", `${label}读不了(${L.error})`); return home && !absentOk ? E("ledger-absent", `${label}不在${fresh ? ",这棵工作树里也没有收尾闸跑过的痕迹" : ""}`) : null; }
  if (L.error) return E("ledger-unreadable", `${label}读不了(${L.error})`);
  const n = spanHits(L, a, c);
  if (n) return E("bad-lines", `${label}在本批窗口内夹着 ${n} 行读不懂的记录,数会少`);
  if (home && !fresh && (L.firstT === null || L.firstT > a)) return E("ledger-later", `${label}最早一条记录(${iso(L.firstT) || "没有"})晚于本批武装(${iso(a)}),之前的没观测到`);
  return null;
}

// ── 检出与快照 ───────────────────────────────────────────────────────────────────────
const RT = { journal: ".batch-goal.jsonl", alerts: ".gate-alerts.jsonl", fp: ".gate-fp-ledger.jsonl", heartbeat: ".gate-heartbeat.log" };
/** 读一个检出的运行时台账原文(发车脚本在清理工作树之前调它,工作树删了以后照样能算)。 */
export function snapshotCheckout(root) {
  const files = {};
  for (const [k, f] of Object.entries(RT)) files[k] = readText(path.join(root, ".claude", f));
  return { root: fwd(root), files, takenAt: new Date().toISOString() };
}
function listCheckouts(main, snapshots) {
  const roots = [main];
  const r = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: main, encoding: "utf8", windowsHide: true, timeout: 20000 });
  if (r && r.status === 0) for (const m of String(r.stdout || "").matchAll(/^worktree (.+)$/gm)) roots.push(m[1].trim());
  const out = new Map();
  for (const root of roots) {
    const k = normPath(root);
    if (out.has(k)) continue;
    const snap = arr(snapshots).find((s) => s && normPath(s.root) === k);
    out.set(k, { root: fwd(root), key: k, label: k === normPath(main) ? "main" : `worktree:${path.basename(root)}`, home: k === normPath(main), files: snap ? snap.files : null });
  }
  for (const s of arr(snapshots)) {
    const k = normPath(s && s.root);
    if (!k || out.has(k)) continue;
    out.set(k, { root: fwd(s.root), key: k, label: `worktree:${path.basename(s.root)}`, home: false, files: s.files });
  }
  return out;
}
function fileOf(co, kind) {
  if (co.files && co.files[kind]) return co.files[kind];
  return readText(path.join(co.root, ".claude", RT[kind]));
}

// ── 批的实例(批号 + 武装时刻)──────────────────────────────────────────────────────
/** 一份批台账(按追加顺序)⇒ 实例清单。同一检出里同时只有一个开着的批:武装另一个批号 ⇒ 前一个被顶掉(没有行)。 */
export function buildInstances(rows, co) {
  const out = []; let open = null;
  for (const { o } of rows) {
    if (!o || typeof o.batch !== "string") continue;
    if (o.action === "arm") {
      if (open && open.batch === o.batch) { open.arms.push(o); continue; }
      if (open) open.abandoned = true;
      open = { batch: o.batch, co, arms: [o], clear: null, events: [] };
      out.push(open);
    } else if (o.action === "clear") {
      if (open && open.batch === o.batch) { open.clear = o; open = null; continue; }
      out.push({ batch: o.batch, co, arms: [], clear: o, events: [] });   // 武装行不在(台账早于链首、或镜像只写进了结清)
      open = null;
    } else if (open && open.batch === o.batch) open.events.push(o);
  }
  return out;
}
const armedAtOf = (inst) => (inst.clear && typeof inst.clear.armedAt === "string" ? inst.clear.armedAt : inst.arms[0]?.armedAt || inst.arms[0]?.at || null);
const keyOf = (inst) => `${inst.batch}@${armedAtOf(inst)}`;
const sessionsOf = (inst) => new Set(inst.arms.map((a) => a && a.armedBy).filter((s) => typeof s === "string" && s));

// ── 报警的「收尾」与时间线 ──────────────────────────────────────────────────────────
/** 报警台账的行 ⇒ 一次次收尾(同一会话、同一转录条目数的几行并成一次)。 */
function firingsOf(L, label) {
  const m = new Map();
  for (const { o, t } of L.rows) {
    if (!Number.isFinite(t)) continue;
    const sid = typeof o.sid === "string" && o.sid ? o.sid : null;
    const k = `${sid}|${o.channel || "Stop"}|${o.at ?? o.ts}`;
    let f = m.get(k);
    if (!f) { f = { src: label, sid, t, channel: o.channel || "Stop", ids: new Set(), blocked: new Set(), logged: new Set(), observed: new Set(), demoted: new Set(), hs: new Set() }; m.set(k, f); }
    f.t = Math.min(f.t, t);
    for (const x of arr(o.ids)) f.ids.add(x);
    for (const x of arr(o.blocked)) f.blocked.add(x);
    for (const x of arr(o.logged)) f.logged.add(x);
    for (const x of arr(o.observed)) f.observed.add(x);
    for (const x of arr(o.demoted)) f.demoted.add(x);
    if (typeof o.h === "string") f.hs.add(o.h);
  }
  return [...m.values()].sort((x, y) => x.t - y.t);
}
const cleansOf = (src) => (typeof src.text === "string" ? src.text.split("\n").map((l) => /^(\S+) CLEAN\b/.exec(l)).filter(Boolean).map((m) => ms(m[1])).filter(Number.isFinite).sort((a, b) => a - b) : []);

/** 关账那一轮最长算多久:结清之后这么久还没有「全过」,后面的收尾就认不出是不是同一轮(钩子出错、超时、被中断时既不记报警也不写心跳)。 */
const CLOSING_MAX_MS = 30 * 60_000;
/** 本检出在 [x, y] 里有没有别的会话收尾过(心跳的「全过」行没有会话号;别的会话在场时它们当不了本批的轮次边界)。 */
const othersActive = (W, inst, x, y) => W.firings.some((f) => f.src === inst.co.label && f.sid && !inst.sessions.has(f.sid) && f.t >= x && f.t <= y);
/** 本批的归属区间:[lo, hi] 算本批;ambig 里的区间两批共用或认不出轮次,谁都不算(只计进 uncertain)。
 *  轮次边界:心跳里的「全过」行,和本会话**没被拦**的收尾(被拦的收尾让同一轮接着跑,下一次收尾重判整轮,不是边界)。
 *  「全过」行没有会话号:用它的那一段里本检出有别的会话在收尾,就不用它。没被拦的收尾若出了新提示,同一轮其实也会续下去——
 *  这时会把它当成边界,是已知限制(见 docs/batch-rows.md)。
 *  发车脚本的批:执行会话只跑这一批、关账在会话外面做,窗口就是武装到结清(或停下)。 */
function intervalsOf(inst, W) {
  const { a, c } = inst.win;
  const iv = { lo: a, hi: c, ambig: [], closing: null, notes: [] };
  if (inst.batchRun) return iv;
  const H6 = 6 * 3600_000;
  const cl = W.cleans.get(inst.co.key) || { list: [], first: null };
  const own = W.firings.filter((f) => f.channel === "Stop" && f.sid && inst.sessions.has(f.sid) && !f.blocked.size && !f.demoted.size).map((f) => f.t);
  const cleanOk = (x, y) => cl.first !== null && cl.first <= x && !othersActive(W, inst, x - CLOSING_MAX_MS, y);
  const after = (t) => { let r = Infinity; for (const x of own) if (x > t && x < r) r = x; for (const x of cl.list) if (x > t && x < r && cleanOk(t, x)) r = x; return r; };
  const before = (t) => { let r = -Infinity; for (const x of own) if (x < t && x > r) r = x; for (const x of cl.list) if (x < t && x > r && cleanOk(x, t)) r = x; return r; };
  // 开批那一轮:从武装之前最后一个边界算起(找不到就往前看 6 小时),那一段里有别的批结清(不论哪个会话、哪个检出)
  //   ⇒ 武装之后到下一个边界为止的收尾两批共用
  const L0 = before(a);
  const from = Number.isFinite(L0) ? L0 : a - H6;
  if (W.instances.some((p) => p !== inst && p.clear && Number.isFinite(p.win.c) && p.win.c > from && p.win.c <= a)) {
    const e = Math.min(after(a), c);
    iv.ambig.push([a, e]); iv.lo = e + 1; iv.notes.push("开批那一轮也结清了别的批");
  }
  // 关账那一轮:只一个武装会话时,结清之后到下一个边界(至多 30 分钟)之间本会话的收尾算本批;这一段里有人武装了别的批 ⇒ 两批共用;
  //   30 分钟里没有边界(钩子出错、超时、被中断时既不记报警也不写心跳)⇒ 之后到下一个边界之间的收尾认不出是哪一轮,不算
  if (inst.clear) {
    if (inst.sessions.size !== 1) { iv.ambig.push([c, c + CLOSING_MAX_MS]); return iv; }
    const E1 = after(c), end = Math.min(E1, c + CLOSING_MAX_MS);
    const nextArm = W.arms.filter((r) => r.t > c).reduce((m, r) => Math.min(m, r.t), Infinity);
    if (nextArm <= end) iv.ambig.push([c, end]);
    else { iv.hi = end; iv.closing = [c, end]; if (E1 > end) iv.ambig.push([end + 1, Math.min(E1, nextArm, c + H6)]); }
  }
  return iv;
}
/** 一条记录(会话 sid、时刻 t)对本批:in / ambiguous / other-session / out。同一会话同时开着的另一批的区间也罩着这一刻 ⇒ ambiguous。 */
function classify(inst, sid, t, W) {
  if (!Number.isFinite(t)) return "out";
  const { a } = inst.win, iv = inst.iv;
  if (!sid || !inst.sessions.has(sid)) return t >= a && t <= iv.hi ? "other-session" : "out";
  for (const [x, y] of iv.ambig) if (t >= x && t <= y) return "ambiguous";
  if (!(t >= iv.lo && t <= iv.hi)) return "out";
  if (W && W.instances.some((p) => p !== inst && p.iv && p.sessions.has(sid) && t >= p.iv.lo && t <= p.iv.hi)) return "ambiguous";
  return "in";
}

// ── 各节 ─────────────────────────────────────────────────────────────────────────────
/** 发车脚本给本批新建的工作树:台账不会早于武装;那棵树里窗口内有心跳或报警 ⇒ 收尾闸跑过,台账不在就是确实没记过。 */
function homeFresh(inst, W) {
  if (!inst.batchRun || inst.co.home) return {};
  const { a, c } = inst.win;
  const hb = W.cleans.get(inst.co.key);
  const al = W.alertL.get(inst.co.key);
  const ran = !!(hb && hb.list.some((t) => t >= a && t <= c)) || !!(al && al.rows.some((r) => r.t >= a && r.t <= c));
  return { fresh: true, gateRan: ran };
}
const GONE = (what) => E("ledger-absent", `本批所在的工作树已删、也没有清理前的快照,它的${what}读不到`);
function gateAlerts(inst, W, empty) {
  if (!inst.sessions.size) { empty["gate.alerts"] = E("no-sessions", EMPTY_CODES["no-sessions"]); return null; }
  if (!W.cos.has(inst.co.key)) { empty["gate.alerts"] = GONE("报警台账"); return null; }
  const { a } = inst.win, hi = inst.iv.hi;
  const fresh = homeFresh(inst, W);
  for (const co of W.cos.values()) {
    const L = W.alertL.get(co.key);
    const g = ledgerGate(L, a, hi, `${co.label} 的报警台账 .gate-alerts.jsonl`, co.key === inst.co.key, fresh);
    if (g) { empty["gate.alerts"] = g; return null; }
  }
  const out = { firings: 0, blockedFirings: 0, observedFirings: 0, byRule: {}, logged: {}, subagentFirings: null, closingTurn: 0, sources: [], uncertain: { otherSession: 0, sharedTurn: 0 } };
  const src = new Set();
  for (const f of W.firings) {
    const k = classify(inst, f.sid, f.t, W);
    if (k === "other-session") { out.uncertain.otherSession++; continue; }
    if (k === "ambiguous") { out.uncertain.sharedTurn++; continue; }
    if (k !== "in") continue;
    src.add(f.src);
    if (f.channel !== "Stop") continue;
    const shown = [...f.ids].filter((x) => !f.logged.has(x) || f.blocked.has(x));
    for (const x of f.logged) out.logged[x] = (out.logged[x] || 0) + 1;
    if (!shown.length && !f.blocked.size) continue;
    out.firings++;
    if (f.blocked.size) out.blockedFirings++;
    // 观察档(blocked 为空、本该拦的记在 observed)与泄压降级(demoted):不是「不会拦」,单独计
    if (f.observed.size || f.demoted.size) out.observedFirings++;
    if (inst.iv.closing && f.t > inst.iv.closing[0] && f.t <= inst.iv.closing[1]) out.closingTurn++;
    for (const x of shown) { const r = out.byRule[x] || (out.byRule[x] = { hits: 0, blocked: 0, observed: 0 }); r.hits++; if (f.blocked.has(x)) r.blocked++; if (f.observed.has(x) || f.demoted.has(x)) r.observed++; }
  }
  out.sources = [...src].sort();
  // 子代理的收尾(SubagentStop)只在观察档才落账,而且记在子代理所在检出的台账里(常是用完就删的工作树),读不全 ⇒ 不给数
  empty["gate.alerts.subagentFirings"] = E("ledger-absent", "子代理的收尾只在观察档才落账,且记在子代理所在检出的台账里,用完就删的工作树读不到;不给这个数");
  return out;
}
function gateFp(inst, W, empty) {
  if (!inst.sessions.size) { empty["gate.fp"] = E("no-sessions", EMPTY_CODES["no-sessions"]); return null; }
  if (!W.cos.has(inst.co.key)) { empty["gate.fp"] = GONE("误报账"); return null; }
  const { a } = inst.win, hi = inst.iv.hi;
  const rows = [], src = new Set();
  const fresh = homeFresh(inst, W);
  for (const co of W.cos.values()) {
    const L = W.fpL.get(co.key);
    const g = ledgerGate(L, a, hi, `${co.label} 的误报账 .gate-fp-ledger.jsonl`, co.key === inst.co.key, fresh);
    if (g) { empty["gate.fp"] = g; return null; }
    if (L) rows.push(...L.rows.map((r) => ({ ...r.o, _co: co })));
  }
  const byH = new Map();
  for (const f of W.firings) for (const h of f.hs) byH.set(h, f);
  const out = { claims: 0, byRule: {}, byWho: {}, audit: {}, retracted: 0, sources: [], uncertain: { otherSession: 0, sharedTurn: 0, noAlert: 0 } };
  let auditBlind = 0;
  for (const r of rows) {
    if (r.kind !== "claimed_fp") continue;
    const al = r.alert && typeof r.alert === "object" ? r.alert : null;
    const f = al && typeof al.h === "string" ? byH.get(al.h) : null;
    let k = f ? classify(inst, f.sid, f.t, W) : al ? classify(inst, al.sid, ms(al.ts), W) : null;
    if (k === null) { const t = ms(r.ts); if (Number.isFinite(t) && t >= a && t <= hi) out.uncertain.noAlert++; continue; }
    // 申诉自己不带会话号,它指向的报警是「申诉前 3 小时内最后一条含该规则的报警」,不分会话(fp-audit)。
    //   那段时间里别的会话也报过同一条规则 ⇒ 指针可能指错了会话,不算
    const ct = ms(r.ts);
    if (k === "in" && Number.isFinite(ct) && W.firings.some((g) => g.sid && !inst.sessions.has(g.sid) && g.ids.has(r.id) && g.t >= ct - 3 * 3600_000 && g.t <= ct)) k = "other-session";
    if (k === "other-session") { out.uncertain.otherSession++; continue; }
    if (k === "ambiguous") { out.uncertain.sharedTurn++; continue; }
    if (k !== "in") continue;
    out.claims++;
    out.byRule[r.id] = (out.byRule[r.id] || 0) + 1;
    out.byWho[r.by || "?"] = (out.byWho[r.by || "?"] || 0) + 1;
    const audits = rows.filter((x) => x.kind === "fp_audit" && x.ref && x.ref === r.h);
    const decisive = audits.filter((x) => /^(?:拦对了|拦错了|已人工撤回)$/.test(x.verdict)).pop();
    const v = decisive ? decisive.verdict : audits.length ? String(audits[audits.length - 1].verdict || "?") : "未审";
    src.add(r._co.label);
    // 盲审结论写回申诉所在检出的误报账;那棵树已删、只剩清理前的快照时,之后写的结论看不到 ⇒ 不写成「未审」
    if (!decisive && r._co.files) auditBlind++;
    out.audit[v] = (out.audit[v] || 0) + 1;
    if (rows.some((x) => x.kind === "retraction" && x.ref && x.ref === r.h)) out.retracted++;
  }
  out.sources = [...src].sort();
  if (auditBlind) { out.audit = null; empty["gate.fp.audit"] = E("ledger-absent", `${auditBlind} 笔申诉记在清理前的工作树快照里,盲审结论写在后来删掉的工作树里,看不到`); }
  return out;
}
function reviewArrivals(inst, W, empty) {
  if (!inst.sessions.size) { empty["review.arrivals"] = E("no-sessions", EMPTY_CODES["no-sessions"]); return null; }
  const { a } = inst.win, hi = inst.iv.hi;
  const g = ledgerGate(W.reviewL, a, hi, "主检出的审查到场记录 .review-ledger.jsonl", true);
  if (g) { empty["review.arrivals"] = g; return null; }
  const out = { bypass: { n: 0, fps: 0 }, falseblock: { n: 0, fps: 0 }, crossSub: { n: 0, fps: 0 }, uncertain: { otherSession: 0, sharedTurn: 0 } };
  const fps = { bypass: new Set(), falseblock: new Set(), crossSub: new Set() };
  for (const { o, t } of W.reviewL.rows) {
    if (o.kind !== "review" || !CELLS.includes(o.cell)) continue;
    const k = classify(inst, o.origin && o.origin.sid, t, W);
    if (k === "other-session") { out.uncertain.otherSession++; continue; }
    if (k === "ambiguous") { out.uncertain.sharedTurn++; continue; }
    if (k !== "in") continue;
    out[o.cell].n++; fps[o.cell].add(o.fp);
  }
  for (const c of CELLS) out[c].fps = fps[c].size;
  return out;
}
function lastLine(file) {
  const r = readText(file);
  if (typeof r.text !== "string") return null;
  const ls = r.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return ls.length ? ls[ls.length - 1] : null;
}
function jobSummary(j) {
  const line = typeof j.result === "string" && j.result ? lastLine(j.result) : null;
  return { id: String(j.id || ""), state: typeof j.state === "string" ? j.state : null, startedAt: j.startedAt || null,
    model: j.modelUsed || j.model || null, modelLabel: j.modelLabel || null, fallback: j.modelFallback && j.modelFallback.to ? j.modelFallback.to : null,
    conclusion: line === null ? null : cut(line, 160), verdict: line === null ? null : /不用再审/.test(line) ? "pass" : /要改/.test(line) ? "fail" : "other",
    ...(j.unavailable && j.unavailable.reason ? { unavailable: j.unavailable.reason } : {}) };
}
function reviewCodex(inst, W, empty, now) {
  const J = W.jobs;
  const { a, c } = inst.win;
  const why = !J.exists ? E("ledger-absent", "codex 作业目录不在")
    : J.error ? E("ledger-unreadable", `codex 作业目录读不了(${J.error})`)
    : J.badMtimes.some((m) => m >= a - 2000) ? E("bad-lines", "作业目录里有读不懂的作业记录,而它在本批武装之后动过")
    : !(Number.isFinite(J.oldestT) && J.oldestT <= a) && !(now - a < DAY) ? E("jobs-cleaned", `作业目录里最早的作业发起于 ${iso(J.oldestT) || "(没有作业)"},晚于本批武装;系统临时目录会被清,早于它的没观测到`)
    : null;
  // 交互批:作业记录归不了属,这一格恒空(原因与作业目录在不在无关,免得目录被清后原因变了、白出一版)
  if (!inst.batchRun) empty["review.codex.attributed"] = E("no-attribution", "codex 作业记录没有会话号也没有批号,只能按时间窗口对;按规矩不算进本批,窗口内的候选见 windowOnly");
  if (why) { if (inst.batchRun) { empty["review.codex.attributed"] = why; return { attributed: null }; } empty["review.codex.windowOnly"] = why; return { attributed: null, windowOnly: null }; }
  const inWin = J.jobs.filter((j) => { const t = ms(j.startedAt); return Number.isFinite(t) && t >= a && t <= c; });
  // 发车脚本的批:作业目录在本批工作树里 ⇒ 是本批的(发车脚本验收时也这么认);没有「只对得上窗口」的候选这一说
  if (inst.batchRun) { const mine = inWin.filter((j) => under(j.cwd, inst.co.root)); return { attributed: { n: mine.length, jobs: mine.map(jobSummary) } }; }
  const cand = inWin.filter((j) => [...W.cos.values()].some((co) => under(j.cwd, co.root) || under(j.gateTop, co.root)));
  return { attributed: null, windowOnly: { n: cand.length, jobs: cand.map(jobSummary) } };
}
export function parseJudgeText(text) {
  const t = String(text || "");
  const m = /读数\s*[:：]\s*报\s*(\d+)\s*·\s*修\s*(\d+)\s*·\s*不修\s*(\d+)(?:[^·\n]*·\s*已不适用\s*(\d+))?/.exec(t);
  const d = /^方向\s*[:：]\s*(\S+)/m.exec(t) || /方向判定\s*[:：]\s*(在路上|偏了|该停)/.exec(t);
  return { v1: /DIRECTION-JUDGE v1/.test(t), reported: m ? +m[1] : null, fix: m ? +m[2] : null, noFix: m ? +m[3] : null, notApplicable: m && m[4] !== undefined ? +m[4] : null, direction: d ? d[1] : null };
}
function judgeFromTranscripts(inst, W, empty) {
  if (!inst.sessions.size) { empty.judge = E("no-sessions", EMPTY_CODES["no-sessions"]); return null; }
  const dirs = W.transcriptDirs();
  if (!dirs) { empty.judge = E("transcript-absent", "转录根目录(~/.claude/projects)读不了"); return null; }
  const { a, c } = inst.win;
  const out = { dispatched: 0, entries: [], source: "转录(第一次生成行时读)" };
  let unread = 0;
  for (const sid of inst.sessions) {
    const have = dirs.filter((d) => fs.existsSync(path.join(d, `${sid}.jsonl`)));
    if (!have.length) { empty.judge = E("transcript-absent", `会话 ${sid.slice(0, 8)} 的转录不在(官方缺省 30 天清理)`); return null; }
    for (const d of have) {
      const sub = path.join(d, sid, "subagents");
      let names = [];
      try { names = fs.readdirSync(sub).filter((n) => /\.meta\.json$/.test(n)); } catch { names = []; }
      for (const n of names) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(sub, n), "utf8"));
          if (!meta || typeof meta.agentType !== "string") { unread++; continue; }
          if (meta.agentType !== "_direction-judge") continue;
          const lines = fs.readFileSync(path.join(sub, n.replace(/\.meta\.json$/, ".jsonl")), "utf8").split("\n").filter(Boolean);
          // 回件正文:交回工具(SubagentHandback)的 message 优先,没有就取最后一条助手正文(两种都是内部格式,读不到就空)
          let first = null, text = "", handback = "";
          for (const l of lines) { let o; try { o = JSON.parse(l); } catch { continue; } if (first === null && ms(o.timestamp) !== null) first = ms(o.timestamp);
            if (o.type !== "assistant" || !o.message || !Array.isArray(o.message.content)) continue;
            for (const b of o.message.content) if (b && b.type === "tool_use" && b.name === "SubagentHandback" && b.input && typeof b.input.message === "string") handback = b.input.message;
            const s = o.message.content.filter((b) => b && b.type === "text").map((b) => b.text).join("\n"); if (s.trim()) text = s; }
          if (handback) text = handback;
          if (first === null || first < a || first > c) continue;
          const p = parseJudgeText(text);
          out.dispatched++;
          out.entries.push({ at: iso(first), finished: meta.finished === true, ...p });
        } catch { unread++; /* 读不懂的这一份:不猜它是不是方向复核,整格置空 */ }
      }
    }
  }
  if (unread) { empty.judge = E("transcript-absent", `会话转录里有 ${unread} 份子代理记录读不懂(内部格式变了?),派了几次数不准`); return null; }
  out.entries.sort((x, y) => String(x.at).localeCompare(String(y.at)));
  return out;
}

// ── 发车脚本的记录 ───────────────────────────────────────────────────────────────────
function runStateOf(W, inst) {
  if (!/^[\w.-]+$/.test(inst.batch)) return null;
  const f = path.join(W.main, ".claude", ".batch-run", `${inst.batch}.json`);
  const r = readText(f);
  if (typeof r.text !== "string") return null;
  let s; try { s = JSON.parse(r.text); } catch { return null; }
  if (!s || typeof s !== "object" || s.batch !== inst.batch) return null;
  if (!inst.sessions.has(s.sessionId)) return null;
  if (!inst.co.home && s.worktree && normPath(s.worktree) !== inst.co.key) return null;
  return s;
}
function runsRowOf(W, st) {
  const r = readText(path.join(W.main, ".claude", ".batch-run", "runs.jsonl"));
  if (typeof r.text !== "string") return null;
  let hit = null;
  for (const l of r.text.split("\n")) { if (!l.trim()) continue; try { const o = JSON.parse(l); if (o && o.batch === st.batch && o.sessionId === st.sessionId) hit = o; } catch { /* 坏行跳过 */ } }
  return hit;
}
function launchSection(st, run, empty) {
  const rounds = arr(st.rounds);
  const nat = rounds.map((r) => (r && r.native && typeof r.native === "object" ? r.native : null));
  const anyNat = nat.some(Boolean);
  const deniedBy = {};
  let dCount = 0, dHook = 0, dKnown = rounds.length > 0;
  for (const r of rounds) {
    if (!r || !r.denied || typeof r.denied !== "object") { dKnown = false; continue; }
    dCount += Number(r.denied.count) || 0; dHook += Number(r.denied.hookRewrite) || 0;
    for (const [k, v] of Object.entries(r.denied.tools || {})) deniedBy[k] = (deniedBy[k] || 0) + (Number(v) || 0);
  }
  const watch = rounds.map((r) => r && r.watch).find(Boolean) || null;
  const out = {
    status: st.status || null, reasonCode: st.reasonCode || null, stage: st.stage || null,
    triage: st.triage ? { route: st.triage.route ?? null, source: st.triage.source ?? null, votes: st.triage.votes ?? null, ruleHits: st.triage.ruleHits ?? null, costUsd: st.triage.costUsd ?? null } : null,
    launches: rounds.length, repairs: rounds.filter((r) => r && r.kind === "repair").length, acceptRounds: Number.isFinite(st.acceptRounds) ? st.acceptRounds : null,
    watchHit: !!watch, watch: watch ? { tool: watch.tool ?? null, count: watch.count ?? null, line: watch.line ?? null } : null,
    denied: dKnown ? { count: dCount, hookRewrite: dHook, byTool: deniedBy } : null,
    costUsd: Number.isFinite(st.costUsd) ? st.costUsd : null,
    sessionCostUsd: anyNat ? (nat[nat.length - 1] && Number.isFinite(nat[nat.length - 1].total_cost_usd) ? nat[nat.length - 1].total_cost_usd : null) : null,
    turns: anyNat ? nat.map((n) => (n && Number.isFinite(n.num_turns) ? n.num_turns : null)) : null,
    durationMs: anyNat ? nat.map((n) => (n && Number.isFinite(n.duration_ms) ? n.duration_ms : null)) : null,
    durationApiMs: anyNat ? nat.map((n) => (n && Number.isFinite(n.duration_api_ms) ? n.duration_api_ms : null)) : null,
    permissionDenials: anyNat ? nat.map((n) => (n && Number.isFinite(n.permissionDenials) ? n.permissionDenials : null)) : null,
    modelsUsed: anyNat ? [...new Set(nat.flatMap((n) => (n && n.modelUsage && typeof n.modelUsage === "object" ? Object.keys(n.modelUsage) : [])))].sort() : null,
    model: st.model ?? null, judgeModel: st.judgeModel ?? null, settingSources: st.settingSources ?? null,
    wallMs: run && Number.isFinite(run.totalMs) ? run.totalMs : null,
  };
  if (!dKnown) empty["launch.denied"] = E("field-later", "拉起记录里没有 denied(0.17.1 之前的版本),或一次都没拉起");
  if (!anyNat) for (const k of ["sessionCostUsd", "turns", "durationMs", "durationApiMs", "permissionDenials", "modelsUsed"]) empty[`launch.${k}`] = E("field-later", "拉起记录里没有原生 result 字段(0.18.0 之前的发车脚本没存),或一次都没拉起");
  if (out.wallMs === null) empty["launch.wallMs"] = E(run ? "field-later" : "ledger-absent", run ? "runs.jsonl 那一行没有 totalMs" : "runs.jsonl 里没有这次运行的那一行");
  if (!st.triage) empty["launch.triage"] = E("field-later", "运行状态里没有分流判词(0.15.0 之前的版本)");
  return out;
}
function judgeFromState(st, empty) {
  const j = st.judge;
  if (!j || typeof j !== "object") return { dispatched: 0, entries: [], source: "发车脚本运行状态", scope: "只数发车脚本自己拉的那一次;执行会话自己派的不在内" };
  if (!Object.prototype.hasOwnProperty.call(j, "costUsd")) return { dispatched: 0, entries: [], source: "发车脚本运行状态", scope: "只数发车脚本自己拉的那一次;执行会话自己派的不在内", skipped: cut(j.why, 120) };
  const p = parseJudgeText(j.text);
  void empty;
  return { dispatched: 1, entries: [{ at: null, finished: !!j.verdict, ...p, direction: j.verdict || p.direction, why: j.verdict ? undefined : cut(j.why, 120) }], source: "发车脚本运行状态", scope: "只数发车脚本自己拉的那一次;执行会话自己派的不在内" };
}

// ── 收尾落在哪个检出(转录核对)──────────────────────────────────────────────────
/** 收尾钩子用相对路径起闸,进程目录是会话当时所在检出的根,报警台账和心跳都写进那个检出。会话目录停在一棵后来删掉的
 *  工作树里时,那几次收尾的报警读不到。这里读武装会话转录里的收尾汇总(`stop_hook_summary`,带 cwd),看本批算进来的那些
 *  收尾落在哪个检出。只在第一次生成行时读(转录是内部格式、默认 30 天清理),之后沿用。读不懂就安静地退到「只是下界」。 */
function treeOf(cwd, W) {
  const k = normPath(cwd);
  if (!k) return null;
  let best = null;
  for (const co of W.cos.values()) if (k === co.key || k.startsWith(co.key + "/")) { if (!best || co.key.length > best.key.length) best = co; }
  // 落在某个检出的 .claude/worktrees/<名> 下、而那棵工作树不在这次读得到的检出里 ⇒ 读不到
  const m = /^(.*)\/\.claude\/worktrees\/([^/]+)/.exec(k);
  if (m && !(best && best.key.length >= (m[1] + "/.claude/worktrees/" + m[2]).length)) return { readable: false, label: `worktree:${m[2]}` };
  return best ? { readable: true, label: best.label } : { readable: false, label: path.basename(fwd(cwd)) || "?" };
}
function stopCheck(inst, W) {
  const P = (code, why) => ({ code, why });
  const dirs = W.transcriptDirs();
  if (!dirs) return { partial: P("transcript-absent", "转录根目录(~/.claude/projects)读不了,核不了收尾都落在哪个检出") };
  let blocked = 0, total = 0, bad = 0;
  const elsewhere = new Map(), seen = new Set();
  for (const sid of inst.sessions) {
    const files = dirs.map((d) => path.join(d, `${sid}.jsonl`)).filter((p) => fs.existsSync(p));
    if (!files.length) return { partial: P("transcript-absent", `会话 ${sid.slice(0, 8)} 的转录不在(官方缺省 30 天清理),核不了收尾都落在哪个检出`) };
    for (const file of files) {
      let text; try { text = fs.readFileSync(file, "utf8"); } catch { bad++; continue; }
      for (const l of text.split("\n")) {
        if (!l.includes("stop_hook_summary")) continue;
        let o; try { o = JSON.parse(l); } catch { bad++; continue; }
        if (!o || o.subtype !== "stop_hook_summary") continue;
        total++;
        const t = ms(o.timestamp);
        if (!Number.isFinite(t)) { bad++; continue; }
        if (classify(inst, sid, t, W) !== "in") continue;
        if (typeof o.cwd !== "string" || !Array.isArray(o.hookInfos)) { bad++; continue; }
        if (!o.hookInfos.some((h) => h && /hook-stop-closure/.test(String(h.command || "")))) continue;
        const id = o.uuid || `${sid}|${o.timestamp}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const where = treeOf(o.cwd, W);
        if (!where) { bad++; continue; }
        if (!where.readable) elsewhere.set(where.label, (elsewhere.get(where.label) || 0) + 1);
        if (arr(o.hookErrors).some((e) => /收尾闸阻断/.test(String(e)))) blocked++;
      }
    }
  }
  if (bad) return { partial: P("transcript-unparsed", `会话转录里有 ${bad} 处收尾汇总读不懂,核不了收尾都落在哪个检出`) };
  if (!total) return { partial: P("transcript-unparsed", "会话转录里一条收尾汇总都没有(内部格式变了?),核不了收尾都落在哪个检出") };
  if (elsewhere.size) {
    const n = [...elsewhere.values()].reduce((x, y) => x + y, 0);
    return { partial: P("stops-elsewhere", `有 ${n} 次收尾的工作目录在 ${[...elsewhere].map(([k, v]) => `${k}(${v} 次)`).join("、")},已不在,那几次的报警和申诉读不到`), blocked };
  }
  return { partial: null, blocked };
}

// ── 一行 ─────────────────────────────────────────────────────────────────────────────
function count(rows, action) { return rows.filter((o) => o && o.action === action).length; }
function computeRow(inst, W, now) {
  const empty = {};
  const { a, c } = inst.win;
  const cl = inst.clear, arm0 = inst.arms[0] || null, src = cl || arm0 || {};
  const identity = {
    batch: inst.batch, where: inst.co.label, armedAt: iso(a), endedAt: iso(c), outcome: cl ? "closed" : inst.run ? String(inst.run.status) : null,
    durationMs: Number.isFinite(a) && Number.isFinite(c) ? c - a : null, baseCommit: (cl && cl.baseCommit) || (arm0 && arm0.baseCommit) || null,
    rearms: inst.arms.length ? inst.arms.length - 1 : null, forcedArms: inst.arms.length ? inst.arms.filter((x) => x.forced === true).length : null,
    sessions: inst.sessions.size, batchRun: !!inst.batchRun,
  };
  if (!inst.arms.length) { empty["identity.rearms"] = E("field-later", "台账里没有这一批的武装行(早于链首,或镜像只写进了结清)"); empty["identity.forcedArms"] = empty["identity.rearms"]; }
  if (!identity.baseCommit) empty["identity.baseCommit"] = E("field-later", "arm / clear 行里没有 baseCommit");
  const ins = src.instruction && typeof src.instruction === "object" ? src.instruction : null;
  const instruction = {
    text: ins && typeof ins.text === "string" ? cut(ins.text, 300) : null, located: ins ? ins.located ?? null : null, match: ins ? ins.match ?? null : null,
    ruler: null,
  };
  if (!ins) empty["instruction.text"] = E("not-recorded", "开批时没记引出这批的那句话(--instruction)");
  if (!cl) empty["instruction.ruler"] = E("not-closed", "批没结清,主尺只在关账时算");
  else if (!cl.ruler || typeof cl.ruler !== "object") empty["instruction.ruler"] = E("field-later", "结清行里没有 ruler(0.11.0 之前的版本)");
  else if (cl.ruler.ok !== true) empty["instruction.ruler"] = E("unmeasured", cut(cl.ruler.why || "量不出,原因没记", 200));
  else instruction.ruler = { count: cl.ruler.count ?? null, byKind: cl.ruler.byKind || {} };
  const conds = arr(src.conditions), checks = arr(src.checks);
  const conditions = { n: Array.isArray(src.conditions) ? conds.length : null, checks: Array.isArray(src.checks) ? checks.filter((k) => k && typeof k.cmd === "string").length : null,
    verdicts: null, decisions: null, outcomes: null, withdrawn: null, forcedOverChecks: null, forceOverObligations: null };
  if (conditions.n === null) empty["conditions.n"] = E("field-later", "arm / clear 行里没有 conditions");
  if (conditions.checks === null) empty["conditions.checks"] = E("field-later", "arm / clear 行里没有 checks");
  if (cl && Array.isArray(cl.verdicts)) { const v = { "达成": 0, "未达成": 0, "不适用": 0 }; for (const x of cl.verdicts) if (x && x.verdict in v) v[x.verdict]++; conditions.verdicts = v; }
  else empty["conditions.verdicts"] = E(cl ? "not-recorded" : "not-closed", cl ? "关账时没用 --verdict 登记逐条裁决(裁决只在会话正文里,台账没有)" : "批没结清");
  const ownJournal = inst.journalKind === "own";
  for (const k of ["decisions", "outcomes", "withdrawn"]) {
    if (cl && Array.isArray(cl[k])) conditions[k] = cl[k].length;
    else if (!cl && ownJournal) conditions[k] = k === "decisions" ? count(inst.events, "decision") : k === "outcomes" ? count(inst.events, "outcome") : count(inst.events, "withdraw");
    else empty[`conditions.${k}`] = cl ? E("field-later", `结清行里没有 ${k}`) : E("ledger-absent", "批没结清,工作树自己的台账也读不到");
  }
  if (ownJournal) {
    conditions.forcedOverChecks = count(inst.events, "force-over-checks");
    conditions.forceOverObligations = count(inst.events, "force-over-obligations") + count(inst.events, "force-carry-obligations");
  } else {
    const why = E("ledger-absent", "工作树已删,它自己的批台账里的这类行没有镜像到主检出");
    empty["conditions.forcedOverChecks"] = why; empty["conditions.forceOverObligations"] = why;
  }
  const gate = { alerts: gateAlerts(inst, W, empty), fp: gateFp(inst, W, empty) };
  // 交互批:核对本批的收尾是不是都落在读得到的检出(第一次生成行时读转录,之后沿用,见 mergeWithPrev)。
  //   发车脚本的批不核:执行会话的目录就是本批工作树,清理前拍了快照
  const partial = {};
  if (!inst.batchRun && inst.sessions.size && (!inst.prevRow || !inst.prevRow.partial)) {
    let sc;
    try { sc = stopCheck(inst, W); } catch (e) { sc = { partial: { code: "transcript-unparsed", why: `读会话转录时出错(${String((e && e.message) || e).slice(0, 80)}),核不了收尾都落在哪个检出` } }; }
    let p = sc.partial;
    if (!p && gate.alerts && sc.blocked > gate.alerts.blockedFirings) p = { code: "blocked-mismatch", why: `转录里本批算进来的收尾有 ${sc.blocked} 次「收尾闸阻断」,台账里只读到 ${gate.alerts.blockedFirings} 次` };
    if (p) { partial["gate.alerts"] = p; partial["gate.fp"] = p; }
  }
  const review = { p: null, arrivals: reviewArrivals(inst, W, empty), codex: reviewCodex(inst, W, empty, now) };
  if (!cl) empty["review.p"] = E("not-closed", "批没结清,规则 P 的结论只在关账时记");
  else if (!cl.review || typeof cl.review !== "object") empty["review.p"] = E("field-later", "结清行里没有 review(0.17.0 之前的版本)");
  else review.p = { status: cl.review.status ?? null, fp: cl.review.fp ?? null, cross: cl.review.cross ?? null, missing: cl.review.missing ?? null, waived: !!cl.review.waivedBy };
  let launch = null, judge = null;
  if (inst.run) {
    launch = launchSection(inst.run, runsRowOf(W, inst.run), empty);
    judge = judgeFromState(inst.run, empty);
  } else {
    empty.launch = E("not-batch-run", "交互会话里开的批:没有发车脚本的运行记录");
    judge = inst.prevRow ? null : judgeFromTranscripts(inst, W, empty);
  }
  empty.relax = E("no-source", "放宽了哪道检查、依据什么,现在没有任何台账记;只在会话正文里");
  return { identity, instruction, conditions, gate, review, launch, judge, relax: null, empty, partial: inst.batchRun || !inst.sessions.size || (inst.prevRow && inst.prevRow.partial) ? (inst.prevRow && inst.prevRow.partial) || {} : partial };
}

// ── 版本:沿用与摘要 ─────────────────────────────────────────────────────────────────
const getP = (o, p) => p.split(".").reduce((x, k) => (x && typeof x === "object" ? x[k] : undefined), o);
const setP = (o, p, v) => { const ks = p.split("."); const last = ks.pop(); let x = o; for (const k of ks) { if (!x[k] || typeof x[k] !== "object") x[k] = {}; x = x[k]; } x[last] = v; };
/** 来源消失时沿用之前观测到的值的几节。 */
const STICKY = ["gate.alerts", "gate.fp", "review.arrivals", "review.codex.attributed", "review.codex.windowOnly", "launch", "judge"];
const BODY_KEYS = ["identity", "instruction", "conditions", "gate", "review", "launch", "judge", "relax", "empty", "partial"];
/** 摘要只取空值 / 下界的原因码,不取原因原文(原文里嵌着会变的时刻,临时目录每清一次就会白出一版)。 */
const codesOf = (m) => Object.fromEntries(Object.entries(m || {}).map(([p, e]) => [p, e && e.code]));
const digestOf = (row) => sha(JSON.stringify(BODY_KEYS.map((k) => [k, k === "empty" || k === "partial" ? codesOf(row[k]) : row[k] ?? null]))).slice(0, 16);
function mergeWithPrev(fresh, prev) {
  const carried = { ...(prev && prev.carried && typeof prev.carried === "object" ? prev.carried : {}) };
  for (const k of Object.keys(carried)) if (getP(fresh, k) !== null && getP(fresh, k) !== undefined) delete carried[k];
  if (!prev) return { ...fresh, carried };
  // 方向复核(交互批):只在第一次生成行时读转录;之后一律沿用第一次的结果(连同它的空值原因)
  if (!fresh.launch && fresh.judge === null && !("judge" in fresh.empty)) {
    fresh.judge = prev.judge ?? null;
    if (prev.empty && prev.empty.judge) fresh.empty.judge = prev.empty.judge;
  }
  for (const p of STICKY) {
    const now = getP(fresh, p), was = getP(prev, p);
    // 读到的检出比上一版少(用过的工作树删了)⇒ 数只会变小、不是变准:沿用上一版
    const shrank = now && was && Array.isArray(now.sources) && Array.isArray(was.sources) && was.sources.some((x) => !now.sources.includes(x));
    if (((now === null || now === undefined) || shrank) && was !== null && was !== undefined) {
      setP(fresh, p, was);
      for (const k of Object.keys(fresh.empty)) if (k === p || k.startsWith(p + ".")) delete fresh.empty[k];
      for (const k of Object.keys(prev.empty || {})) if (k.startsWith(p + ".")) fresh.empty[k] = prev.empty[k];
      carried[p] = carried[p] || (prev.carried && prev.carried[p]) || prev.version;
    }
  }
  return { ...fresh, carried };
}

// ── 读整个仓 ─────────────────────────────────────────────────────────────────────────
function loadJobs(dir) {
  const J = { exists: false, error: null, jobs: [], badMtimes: [], oldestT: null };
  let names;
  try { names = fs.readdirSync(dir); J.exists = true; } catch (e) { if (e && e.code !== "ENOENT") { J.exists = true; J.error = String(e.code || e).slice(0, 60); } return J; }
  for (const n of names.filter((x) => /^[A-Za-z0-9_-]{1,64}\.json$/.test(x))) {
    const f = path.join(dir, n);
    let j = null;
    try { j = JSON.parse(fs.readFileSync(f, "utf8")); } catch { j = null; }
    if (!j || typeof j !== "object") { let m = NaN; try { m = fs.statSync(f).mtimeMs; } catch { m = NaN; } if (Number.isFinite(m)) J.badMtimes.push(m); continue; }
    if (!j.id) j.id = n.slice(0, -5);
    J.jobs.push(j);
    const t = ms(j.startedAt);
    if (Number.isFinite(t) && (J.oldestT === null || t < J.oldestT)) J.oldestT = t;
  }
  return J;
}
function readRows(file) {
  const r = readText(file);
  const rows = []; let bad = 0;
  if (typeof r.text === "string") for (const l of r.text.split("\n")) {
    if (!l.trim()) continue;
    let o; try { o = JSON.parse(l); } catch { bad++; continue; }
    if (o && o.kind === "batch-row" && typeof o.key === "string") rows.push(o); else if (!o || !o.genesis) bad++;
  }
  return { rows, bad, error: r.error };
}
function loadWorld({ main, snapshots, jobsDir, home }) {
  const cos = listCheckouts(main, snapshots);
  const W = { main, cos, alertL: new Map(), fpL: new Map(), cleans: new Map(), firings: [], arms: [], instances: [] };
  for (const co of cos.values()) {
    const al = fileOf(co, "alerts");
    W.alertL.set(co.key, al.exists || al.error ? parseLedger(al, (o) => ms(o.ts)) : null);
    const fp = fileOf(co, "fp");
    W.fpL.set(co.key, fp.exists || fp.error ? parseLedger(fp, (o) => ms(o.ts)) : null);
    const hb = fileOf(co, "heartbeat");
    const list = cleansOf(hb);
    const firstLine = typeof hb.text === "string" ? hb.text.split("\n").map((l) => ms(l.split(" ")[0])).find(Number.isFinite) ?? null : null;
    W.cleans.set(co.key, { list, first: firstLine });
    const L = W.alertL.get(co.key);
    if (L) W.firings.push(...firingsOf(L, co.label));
  }
  W.firings.sort((x, y) => x.t - y.t);
  W.reviewL = (() => { const r = readText(path.join(main, ".claude", ".review-ledger.jsonl")); return r.exists || r.error ? parseLedger(r, (o) => ms(o.at)) : null; })();
  W.jobs = loadJobs(jobsDir);
  let tdirs;
  W.transcriptDirs = () => {
    if (tdirs !== undefined) return tdirs;
    const g = (args) => spawnSync("git", args, { cwd: main, encoding: "utf8", windowsHide: true, timeout: 20000 });
    try { tdirs = transcriptDirs(main, g, home); } catch { tdirs = null; }
    return tdirs;
  };
  // 批台账:主检出自己的一份;工作树的,能读到工作树自己的就用它,读不到用主检出里的镜像
  const journals = [];
  const own = parseLedger(fileOf(cos.get(normPath(main)), "journal"), (o) => ms(o.at));
  journals.push({ co: cos.get(normPath(main)), rows: own.rows, kind: "own", L: own });
  const mir = parseLedger(readText(path.join(main, ".claude", ".batch-goal.worktrees.jsonl")), (o) => ms(o.at));
  const byCo = new Map();
  for (const r of mir.rows) { const k = normPath(r.o.checkout); if (!k) continue; if (!byCo.has(k)) byCo.set(k, []); byCo.get(k).push(r); }
  for (const co of cos.values()) {
    if (co.home) continue;
    const t = fileOf(co, "journal");
    if (typeof t.text === "string") { const L = parseLedger(t, (o) => ms(o.at)); journals.push({ co, rows: L.rows, kind: "own", L }); byCo.delete(co.key); }
  }
  for (const [k, rows] of byCo) {
    const root = rows.find((r) => r.o.checkout)?.o.checkout || k;
    journals.push({ co: { root: fwd(root), key: k, label: `worktree:${path.basename(fwd(root))}`, home: false, files: null }, rows, kind: "mirror", L: mir });
  }
  for (const j of journals) {
    for (const { o, t } of j.rows) if (o.action === "arm" && typeof o.armedBy === "string" && Number.isFinite(t)) W.arms.push({ sid: o.armedBy, t });
    for (const inst of buildInstances(j.rows, j.co)) { inst.journalKind = j.kind; inst.journalL = j.L; W.instances.push(inst); }
  }
  for (const inst of W.instances) {
    inst.sessions = sessionsOf(inst);
    inst.run = runStateOf(W, inst);
    inst.batchRun = !!inst.run;
    const a = ms(armedAtOf(inst));
    const c = inst.clear ? ms(inst.clear.at) : inst.run && ["stopped", "error", "closed"].includes(inst.run.status) ? ms(inst.run.updatedAt) : null;
    inst.win = { a, c };
    inst.rowable = Number.isFinite(a) && Number.isFinite(c) && (!!inst.clear || !!inst.run);
  }
  for (const inst of W.instances) inst.iv = inst.rowable ? intervalsOf(inst, W) : null;
  return W;
}

/** 补齐并返回每批最新的一行。返回 { file, rows, appended, bad, errors }。 */
export function recordRows({ dir = process.cwd(), snapshots = [], write = true, jobsDir = JOB_ROOT, home = os.homedir(), now = Date.now(), by = "batch-rows" } = {}) {
  const info = repoInfo(dir);
  if (!info) throw new Error(`${dir} 不是 git 仓,或 git 跑不起来`);
  const main = fwd(info.main);
  const file = path.join(main, ROWS_REL);
  const existing = readRows(file);
  const latest = new Map();
  for (const r of existing.rows) { const p = latest.get(r.key); if (!p || (r.version || 0) > (p.version || 0)) latest.set(r.key, r); }
  const W = loadWorld({ main, snapshots, jobsDir, home });
  const out = [], appended = [], errors = [];
  const seen = new Set();
  for (const inst of W.instances) {
    if (!inst.rowable) continue;
    const key = keyOf(inst);
    if (seen.has(key)) continue;
    seen.add(key);
    const prev = latest.get(key) || null;
    inst.prevRow = prev;
    let row;
    try {
      const fresh = computeRow(inst, W, now);
      const merged = mergeWithPrev(fresh, prev);
      const digest = digestOf(merged);
      if (prev && prev.digest === digest) { out.push(prev); continue; }
      row = { v: ROW_V, kind: "batch-row", key, version: prev ? (prev.version || 1) + 1 : 1, supersedes: prev ? { version: prev.version || 1, digest: prev.digest || null } : null,
        digest, at: new Date(now).toISOString(), by, ...Object.fromEntries(BODY_KEYS.map((k) => [k, merged[k] ?? null])), carried: merged.carried || {} };
    } catch (e) { errors.push(`批 ${inst.batch}:算不出来(${String((e && e.message) || e).slice(0, 160)})`); if (prev) out.push(prev); continue; }
    if (write) {
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); ledgerAppend(file, row); appended.push(row); }
      catch (e) { errors.push(`批 ${inst.batch}:写不进 ${fwd(file)}(${String((e && e.code) || e).slice(0, 80)})`); }
    } else appended.push(row);
    out.push(row);
  }
  out.sort((x, y) => String(x.identity?.armedAt).localeCompare(String(y.identity?.armedAt)));
  return { file: fwd(file), rows: out, appended, bad: existing.bad, errors };
}

// ── 打印 ─────────────────────────────────────────────────────────────────────────────
const D = "—";
const v = (x) => (x === null || x === undefined ? D : String(x));
const dur = (t) => (Number.isFinite(t) ? (t >= 3600_000 ? `${(t / 3600_000).toFixed(1)}h` : `${Math.round(t / 60_000)}m`) : D);
/** 这一格只是下界 ⇒ 打表时前面带 ≥。 */
const lb = (r, p) => (r.partial && r.partial[p] ? "≥" : "");
export function rowLine(r) {
  const c = r.conditions || {}, g = r.gate || {}, rv = r.review || {}, l = r.launch, j = r.judge;
  const vd = c.verdicts ? `${c.verdicts["达成"]}/${c.verdicts["未达成"]}/${c.verdicts["不适用"]}` : D;
  const arv = rv.arrivals ? `${rv.arrivals.bypass.n}/${rv.arrivals.falseblock.n}/${rv.arrivals.crossSub.n}` : D;
  const cx = rv.codex?.attributed ? String(rv.codex.attributed.n) : rv.codex?.windowOnly ? `(${rv.codex.windowOnly.n})` : D;
  const run = l ? `${l.status}·拉起${l.launches}·回修${l.repairs}${l.costUsd !== null ? `·$${l.costUsd}` : ""}` : "交互";
  const jd = j ? String(j.dispatched) : D;
  return [r.identity?.batch, v(r.identity?.outcome), String(r.identity?.endedAt || "").slice(5, 16).replace("T", " "), dur(r.identity?.durationMs), v(r.identity?.rearms),
    v(r.instruction?.ruler?.count), `${v(c.n)}/${v(c.checks)}`, vd, g.alerts ? `${lb(r, "gate.alerts")}${g.alerts.firings}/${g.alerts.blockedFirings}` : D, g.fp ? `${lb(r, "gate.fp")}${g.fp.claims}` : D,
    v(rv.p?.status), arv, cx, run, jd].join(" | ");
}
const HEAD = "批 | 结局 | 结束(UTC) | 历时 | 重武装 | 人说 | 条件/检查 | 裁决 达/未/不适 | 报警/阻断 | 申诉 | P | 到场 红/误/替 | codex | 发车 | 复核";
const LEGEND = "「—」是空值、「≥」是只读到一部分的下界,原因都看 --explain <批号>";
function explain(r) {
  const L = [`批 ${r.identity?.batch}(${r.key};第 ${r.version} 版${r.supersedes ? `,取代第 ${r.supersedes.version} 版` : ""};生成于 ${r.at},由 ${r.by})`];
  for (const [sec, srcTxt] of Object.entries(FIELD_SOURCES)) {
    L.push("", `## ${sec}`, `来源:${srcTxt}`);
    const val = getP(r, sec);
    L.push(`值:${val === null || val === undefined ? "空" : JSON.stringify(val)}`);
    for (const [k, e] of Object.entries(r.empty || {})) if (k === sec || k.startsWith(sec + ".")) L.push(`空 ${k}:[${e.code}] ${e.why}`);
    for (const [k, e] of Object.entries(r.partial || {})) if (k === sec || k.startsWith(sec + ".")) L.push(`只是下界 ${k}:[${e.code}] ${e.why}`);
    if (r.carried && r.carried[sec]) L.push(`沿用:来源后来读不到了,这一节沿用第 ${r.carried[sec]} 版观测到的值`);
    const u = val && typeof val === "object" ? val.uncertain : null;
    if (u) L.push(`拿不准、没算进本批:${Object.entries(u).map(([k, n]) => `${{ otherSession: "窗口内别的会话", sharedTurn: "两批共用的一轮", noAlert: "没指向任何报警" }[k] || k} ${n} 条`).join(",")}`);
    if (sec === "review.codex" && val && val.windowOnly) L.push(`拿不准、没算进本批:窗口内的 codex 作业候选 ${val.windowOnly.n} 个(作业记录没有会话号)`);
  }
  for (const [k, e] of Object.entries(r.empty || {})) if (!Object.keys(FIELD_SOURCES).some((s) => k === s || k.startsWith(s + "."))) L.push(`空 ${k}:[${e.code}] ${e.why}`);
  return L.join("\n");
}

// ── 自测 ─────────────────────────────────────────────────────────────────────────────
async function selfTest() {
  let pass = 0, fail = 0;
  const t = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (ok) pass++; else fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      得到 ${JSON.stringify(got)}\n      想要 ${JSON.stringify(want)}`}`); };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "batch-rows-st-"));
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: tmp };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  const g = (cwd, ...a) => spawnSync("git", a, { cwd, encoding: "utf8", env, windowsHide: true, timeout: 30000 });
  const J = path.join;
  const mkRepo = (name) => { const d = J(tmp, name); fs.mkdirSync(J(d, ".claude"), { recursive: true }); g(d, "init", "-q"); return d; };
  const jl = (rows) => rows.map((o) => (typeof o === "string" ? o : JSON.stringify(o))).join("\n") + "\n";
  const W2 = (d, f, rows) => { fs.mkdirSync(path.dirname(J(d, f)), { recursive: true }); fs.writeFileSync(J(d, f), Array.isArray(rows) ? jl(rows) : rows); };
  const S1 = "sess-aaaa-0001", S2 = "sess-bbbb-0002";
  const T = (h, m = 0, s = 0) => new Date(Date.UTC(2031, 0, 5, h, m, s)).toISOString();
  const jobsDir = J(tmp, "jobs"); fs.mkdirSync(jobsDir);
  const home = J(tmp, "home");
  const now = Date.UTC(2031, 0, 5, 23, 0, 0);
  const run = (d, extra = {}) => recordRows({ dir: d, jobsDir, home, now, ...extra });
  const rowsOf = (d) => readRows(J(d, ROWS_REL)).rows;
  const byBatch = (res, b) => res.rows.find((r) => r.identity.batch === b);
  try {
    // ① 齐全的交互批(A1)+ 下一批同一轮开(A2,共用那一轮)+ 别的会话
    const A = mkRepo("full");
    const arm = (b, at, armedAt, extra = {}) => ({ at, action: "arm", batch: b, conditions: ["甲", "乙"], checks: [{ i: 0, cmd: "true" }], baseCommit: "c0ffee", armedAt, armedBy: S1, instruction: { text: `做 ${b}`, sid: S1, located: "transcript" }, ...extra });
    const clear = (b, at, armedAt, extra = {}) => ({ at, action: "clear", batch: b, conditions: ["甲", "乙"], checks: [{ i: 0, cmd: "true" }], armedAt, baseCommit: "c0ffee",
      instruction: { text: `做 ${b}`, sid: S1 }, ruler: { ok: true, count: 3, byKind: { typed: 2, queued: 1 } }, decisions: [{ id: `${b}-D1` }], outcomes: [], withdrawn: [],
      verdicts: [{ n: 1, verdict: "达成" }, { n: 2, verdict: "不适用", why: "x" }], review: { status: "ok", fp: "0123456789abcdef", cross: "codex" }, ...extra });
    W2(A, ".claude/.batch-goal.jsonl", [{ genesis: "v1", enabled: "2031-01-05" },
      arm("A1", T(1), T(1)), arm("A1", T(1, 5), T(1)), { at: T(1, 30), action: "force-over-checks", batch: "A1", failing: 1, total: 1, newBatch: "A1" }, arm("A1", T(1, 30, 1), T(1), { forced: true }),
      { at: T(1, 40), action: "decision", batch: "A1", id: "A1-D1", text: "x" }, clear("A1", T(3), T(1)),
      arm("A2", T(3, 1), T(3, 1)), clear("A2", T(4), T(3, 1), { verdicts: undefined, review: undefined })]);
    W2(A, ".claude/.gate-alerts.jsonl", [{ genesis: "v1", enabled: "2031-01-05" },
      { ts: T(0, 30), ids: ["G"], blocked: [], sid: S1, at: 5 },                                   // 武装之前:不算
      { ts: T(2), ids: ["MF"], logged: ["MF"], blocked: [], sid: S1, at: 10 }, { ts: T(2, 0, 1), ids: ["K0", "W"], blocked: ["K0"], sid: S1, at: 10 },   // 一次收尾(两行)
      { ts: T(2, 30), ids: ["ND"], blocked: [], sid: S2, at: 3 },                                  // 别的会话
      { ts: T(2, 40), ids: ["G"], blocked: [], observed: ["G"], observe: true, channel: "SubagentStop", sid: S1, streak: 0 },
      { ts: T(3, 2), ids: ["K"], blocked: ["K"], sid: S1, at: 40, h: "hh-shared" },                // A1 结清、A2 武装在同一轮:两批都不算
      { ts: T(4, 0, 5), ids: ["K0"], blocked: ["K0"], sid: S1, at: 60, h: "hh-close" }]);          // A2 关账那一轮
    W2(A, ".claude/.gate-heartbeat.log", `${T(0, 10)} CLEAN dur=1ms\n${T(2, 50)} CLEAN dur=1ms\n${T(5)} CLEAN dur=1ms\n`);
    W2(A, ".claude/.gate-fp-ledger.jsonl", [{ genesis: "v1", enabled: "2031-01-05" },
      { ts: T(0, 1), kind: "claimed_fp", id: "W", by: "assistant", alert: { h: "nohit", sid: S1, ts: T(0, 0, 30) }, h: "c-early" },
      { ts: T(4, 1), kind: "claimed_fp", id: "K0", by: "assistant", alert: { h: "hh-close", sid: S1, ts: T(4, 0, 5) }, h: "c-close" },
      { ts: T(4, 2), kind: "claimed_fp", id: "K", by: "assistant", alert: { h: "hh-shared", sid: S1, ts: T(3, 2) }, h: "c-shared" }]);
    W2(A, ".claude/.review-ledger.jsonl", [
      { v: 1, kind: "baseline", fp: "0123456789abcdef", at: T(0, 1), batch: "Z", checkout: "x", via: "ok" },
      { v: 1, kind: "review", cell: "bypass", fp: "0123456789abcdef", at: T(2, 10), origin: { sid: S1 } },
      { v: 1, kind: "review", cell: "bypass", fp: "fedcba9876543210", at: T(2, 20), origin: { sid: S1 } },
      { v: 1, kind: "review", cell: "falseblock", fp: "0123456789abcdef", at: T(2, 11), origin: { sid: S2 } }]);
    // 转录:A1 窗口里派过一次方向复核(v1 格式)
    const pd = J(home, ".claude", "projects", String(path.resolve(repoInfo(A).main)).replace(/[^A-Za-z0-9]/g, "-"));
    W2(pd, `${S1}.jsonl`, [{ type: "user", timestamp: T(0, 59) }]);
    W2(pd, `${S1}/subagents/agent-x1.meta.json`, JSON.stringify({ agentType: "_direction-judge", finished: true }));
    W2(pd, `${S1}/subagents/agent-x1.jsonl`, [{ type: "user", timestamp: T(2, 5), message: { content: "裁" } },
      { type: "assistant", timestamp: T(2, 6), message: { content: [{ type: "text", text: "DIRECTION-JUDGE v1\n读数:报 6 · 修 2 · 不修 3(仍成立 3 / 未覆盖 0 / 说不清 0)· 已不适用 1\n方向:在路上" }] } }]);
    W2(pd, `${S1}/subagents/agent-x3.meta.json`, JSON.stringify({ agentType: "_direction-judge", finished: true }));
    W2(pd, `${S1}/subagents/agent-x3.jsonl`, [{ type: "user", timestamp: T(2, 8), message: { content: "裁" } },
      { type: "assistant", timestamp: T(2, 9), message: { content: [{ type: "tool_use", name: "SubagentHandback", input: { message: "DIRECTION-JUDGE v1\n读数:报 1 · 修 0 · 不修 1(仍成立 1 / 未覆盖 0 / 说不清 0)· 已不适用 0\n方向:该停·已够" } }] } },
      { type: "user", timestamp: T(2, 9, 1), message: { content: [{ type: "tool_result", content: "ok" }] } }]);
    W2(pd, `${S1}/subagents/agent-x2.meta.json`, JSON.stringify({ agentType: "general-purpose", finished: true }));
    W2(pd, `${S1}/subagents/agent-x2.jsonl`, [{ type: "user", timestamp: T(2, 7) }]);
    // codex 作业:A1 窗口里一个(交互批只当候选)
    W2(A, "clipboard/codex/r1.md", "正文\n可以用,不用再审\n");
    fs.writeFileSync(J(jobsDir, "job1.json"), JSON.stringify({ id: "job1", state: "done", startedAt: T(2, 15), cwd: A, result: J(A, "clipboard/codex/r1.md"), modelUsed: "model-x" }));
    fs.writeFileSync(J(jobsDir, "job0.json"), JSON.stringify({ id: "job0", state: "done", startedAt: T(0, 0), cwd: J(tmp, "elsewhere") }));
    const r1 = run(A);
    const a1 = byBatch(r1, "A1"), a2 = byBatch(r1, "A2");
    t("齐全:身份(结局、历时、重武装 2 次、强武装 1 次、基点)", [a1.identity.outcome, a1.identity.durationMs, a1.identity.rearms, a1.identity.forcedArms, a1.identity.baseCommit], ["closed", 2 * 3600_000, 2, 1, "c0ffee"]);
    t("齐全:指令与主尺", [a1.instruction.text, a1.instruction.ruler], ["做 A1", { count: 3, byKind: { typed: 2, queued: 1 } }]);
    t("齐全:完成条件(条件 2、检查 1、裁决分布、决定 1、强过检查 1)", [a1.conditions.n, a1.conditions.checks, a1.conditions.verdicts, a1.conditions.decisions, a1.conditions.forcedOverChecks], [2, 1, { "达成": 1, "未达成": 0, "不适用": 1 }, 1, 1]);
    t("齐全:闸报警——窗口内本会话 1 次收尾(两行并一次)、阻断 1 次、按规则分;只记账另记;交互批的子代理收尾不给数;别的会话与共用那一轮不算",
      [a1.gate.alerts.firings, a1.gate.alerts.blockedFirings, a1.gate.alerts.byRule, a1.gate.alerts.logged, a1.gate.alerts.subagentFirings, a1.gate.alerts.uncertain],
      [1, 1, { K0: { hits: 1, blocked: 1, observed: 0 }, W: { hits: 1, blocked: 0, observed: 0 } }, { MF: 1 }, null, { otherSession: 1, sharedTurn: 1 }]);
    t("齐全:A2 关账那一轮(结清之后、下一个全过之前)算 A2;开批那一轮与 A1 共用、不算", [a2.gate.alerts.firings, a2.gate.alerts.closingTurn, a2.gate.alerts.uncertain.sharedTurn, a2.gate.alerts.byRule], [1, 1, 1, { K0: { hits: 1, blocked: 1, observed: 0 } }]);
    t("齐全:申诉按它指向的报警归属——A2 的关账那一轮 1 笔、未审;共用那一轮的不算", [a2.gate.fp.claims, a2.gate.fp.audit, a2.gate.fp.uncertain.sharedTurn, a1.gate.fp.claims, a1.gate.fp.uncertain.sharedTurn], [1, { "未审": 1 }, 1, 0, 1]);
    t("齐全:审查到场(红队 2 次、2 个指纹;别的会话那条不算)与 P 结论", [a1.review.arrivals.bypass, a1.review.arrivals.falseblock, a1.review.arrivals.uncertain.otherSession, a1.review.p.status], [{ n: 2, fps: 2 }, { n: 0, fps: 0 }, 1, "ok"]);
    t("齐全:codex 作业(交互批)⇒ 不算进本批、空值原因 no-attribution,窗口内候选 1 个带结论", [a1.review.codex.attributed, a1.empty["review.codex.attributed"]?.code, a1.review.codex.windowOnly?.n, a1.review.codex.windowOnly?.jobs[0]?.verdict, a1.review.codex.windowOnly?.jobs[0]?.model], [null, "no-attribution", 1, "pass", "model-x"]);
    t("齐全:方向复核从转录读(派 2 次:正文形 6/2/3/1 在路上;交回工具形 1/0/1/0 该停·已够);发车一节空、原因 not-batch-run",
      [a1.judge.dispatched, a1.judge.entries.map((e) => [e.reported, e.fix, e.noFix, e.notApplicable, e.direction]), a1.launch, a1.empty.launch.code], [2, [[6, 2, 3, 1, "在路上"], [1, 0, 1, 0, "该停·已够"]], null, "not-batch-run"]);
    t("齐全:A2 没用 --verdict、结清行没 review ⇒ 空并写原因,不是 0", [a2.conditions.verdicts, a2.empty["conditions.verdicts"].code, a2.review.p, a2.empty["review.p"].code], [null, "not-recorded", null, "field-later"]);
    t("放宽记录:恒空,原因 no-source", [a1.relax, a1.empty.relax.code], [null, "no-source"]);
    // 幂等
    const n1 = rowsOf(A).length;
    const r2 = run(A);
    t("重跑幂等:来源没变 ⇒ 不追加", [n1, rowsOf(A).length, r2.appended.length], [2, 2, 0]);
    // 来源变化 ⇒ 新版本
    fs.appendFileSync(J(A, ".claude/.gate-fp-ledger.jsonl"), JSON.stringify({ ts: T(6), kind: "fp_audit", ref: "c-close", id: "K0", verdict: "拦对了", by: "codex" }) + "\n");
    const r3 = run(A);
    const all = rowsOf(A), a2v = all.filter((r) => r.identity.batch === "A2");
    t("来源变化 ⇒ 追加新版本、标明取代第 1 版;旧行不动;另一批不出新版本", [r3.appended.length, a2v.map((r) => r.version), a2v[1]?.supersedes?.version, a2v[0].gate.fp.audit, a2v[1]?.gate.fp.audit], [1, [1, 2], 1, { "未审": 1 }, { "拦对了": 1 }]);
    // 来源消失 ⇒ 沿用,不出新版本
    fs.rmSync(J(jobsDir, "job1.json")); fs.rmSync(J(jobsDir, "job0.json"));
    fs.rmSync(J(pd, S1, "subagents"), { recursive: true });
    const r4 = run(A, { now: now + 3 * DAY });
    const a1last = byBatch(r4, "A1");
    t("来源消失(作业被清、转录被删)⇒ 沿用之前观测到的,不出新版本", [r4.appended.length, a1last.review.codex.windowOnly?.n, a1last.judge?.dispatched], [0, 1, 2]);

    // ② 缺一本台账 + 台账最早一条晚于武装
    const B = mkRepo("missing");
    W2(B, ".claude/.batch-goal.jsonl", [arm("B1", T(1), T(1)), clear("B1", T(2), T(1))]);
    W2(B, ".claude/.gate-alerts.jsonl", [{ ts: T(1, 30), ids: ["G"], blocked: [], sid: S1, at: 3 }]);
    const rb = byBatch(run(B), "B1");
    t("缺误报账 ⇒ 申诉一节空、原因 ledger-absent(不是 0)", [rb.gate.fp, rb.empty["gate.fp"].code], [null, "ledger-absent"]);
    t("报警台账最早一条晚于武装 ⇒ 空、原因 ledger-later", [rb.gate.alerts, rb.empty["gate.alerts"].code], [null, "ledger-later"]);
    t("到场记录不在 ⇒ 空、原因 ledger-absent;转录不在 ⇒ 方向复核空", [rb.review.arrivals, rb.empty["review.arrivals"].code, rb.judge, rb.empty.judge.code], [null, "ledger-absent", null, "transcript-absent"]);

    // ③ 坏行:窗口内 ⇒ 空;窗口外 ⇒ 不影响
    const C = mkRepo("badlines");
    W2(C, ".claude/.batch-goal.jsonl", [arm("C1", T(1), T(1)), clear("C1", T(2), T(1)), arm("C2", T(5), T(5)), clear("C2", T(6), T(5)), arm("C3", T(8), T(8))]);
    W2(C, ".claude/.gate-heartbeat.log", `${T(0, 5)} CLEAN dur=1ms
${T(3)} CLEAN dur=1ms
${T(6, 30)} CLEAN dur=1ms
`);
    W2(C, ".claude/.gate-alerts.jsonl", [{ ts: T(0, 30), ids: ["G"], blocked: [], sid: S1, at: 1 }, { ts: T(1, 10), ids: ["G"], blocked: [], sid: S1, at: 2 }, "{\"ts\":\"半截", { ts: T(1, 50), ids: ["G"], blocked: [], sid: S1, at: 4 },
      { ts: T(5, 10), ids: ["K"], blocked: ["K"], sid: S1, at: 9 }]);
    const rc = run(C);
    t("坏行在窗口内 ⇒ 报警一节空、原因 bad-lines;另一批不受影响", [byBatch(rc, "C1").gate.alerts, byBatch(rc, "C1").empty["gate.alerts"].code, byBatch(rc, "C2").gate.alerts?.firings], [null, "bad-lines", 1]);
    t("还开着(没结清、也不是发车脚本停下)的批不出行", [rc.rows.map((r) => r.identity.batch)], [["C1", "C2"]]);

    // ③b 轮次边界只认「全过」:有命中的收尾会让同一轮接着跑;结清之后隔很久的收尾不算关账那一轮;申诉指针可能指错会话
    const K = mkRepo("turns");
    W2(K, ".claude/.batch-goal.jsonl", [arm("X", T(1), T(1)), clear("X", T(2), T(1)), arm("Y", T(2, 2), T(2, 2)), clear("Y", T(3), T(2, 2)), arm("Z", T(5), T(5)), clear("Z", T(6), T(5))]);
    W2(K, ".claude/.gate-heartbeat.log", `${T(0, 5)} CLEAN dur=1ms
${T(1, 30)} CLEAN dur=1ms
${T(2, 30)} CLEAN dur=1ms
${T(4)} CLEAN dur=1ms
${T(5, 30)} CLEAN dur=1ms
`);
    W2(K, ".claude/.gate-alerts.jsonl", [{ ts: T(0, 30), ids: ["G"], blocked: [], sid: S1, at: 1 },
      { ts: T(2, 1), ids: ["K"], blocked: ["K"], sid: S1, at: 2 }, { ts: T(2, 3), ids: ["K"], blocked: ["K"], sid: S1, at: 3 },   // X 结清 → 阻断 → 开 Y → 又阻断:同一轮
      { ts: T(2, 40), ids: ["P"], blocked: [], sid: S1, at: 4 },
      { ts: T(5, 40), ids: ["W"], blocked: [], sid: S2, at: 1 }, { ts: T(5, 45), ids: ["W"], blocked: ["W"], sid: S1, at: 5 },
      { ts: T(13), ids: ["K0"], blocked: ["K0"], sid: S1, at: 9 }]);                                                       // Z 结清 7 小时后,中间没有「全过」
    W2(K, ".claude/.gate-fp-ledger.jsonl", [{ ts: T(0, 1), kind: "fp_audit", ref: "zz", verdict: "判不出" }, { ts: T(5, 50), kind: "claimed_fp", id: "W", by: "assistant", alert: { h: "nohit", sid: S1, ts: T(5, 45) }, h: "c-w" }]);
    const kp = J(home, ".claude", "projects", String(path.resolve(repoInfo(K).main)).replace(/[^A-Za-z0-9]/g, "-"));
    W2(kp, `${S1}.jsonl`, [{ type: "user", timestamp: T(0, 59) }]);
    W2(kp, `${S1}/subagents/agent-y1.meta.json`, "{坏的");
    const rk = run(K);
    const kx = byBatch(rk, "X"), ky = byBatch(rk, "Y"), kz = byBatch(rk, "Z");
    t("阻断不是轮次边界:结清 X 之后被拦、同一轮开 Y 又被拦 ⇒ 两次都算两批共用,X、Y 都不算", [kx.gate.alerts.firings, kx.gate.alerts.uncertain.sharedTurn, ky.gate.alerts.firings, ky.gate.alerts.uncertain.sharedTurn], [0, 2, 1, 1]);
    t("结清 7 小时后才有下一次收尾、中间没有「全过」⇒ 不算关账那一轮", [kz.gate.alerts.closingTurn, kz.gate.alerts.byRule.K0 ?? null], [0, null]);
    t("申诉指向本会话的报警,但同一段时间别的会话也报过同一条规则 ⇒ 不算,记进 uncertain", [kz.gate.fp.claims, kz.gate.fp.uncertain.otherSession], [0, 1]);
    t("转录里有读不懂的子代理记录 ⇒ 方向复核整格空(不写成派了 0 次)", [kx.judge, kx.empty.judge?.code], [null, "transcript-absent"]);

    // ③c 收尾落在读不到的检出:转录里的收尾汇总带 cwd
    const EV = mkRepo("elsewhere");
    const S3 = "sess-cccc-0006";
    W2(EV, ".claude/.batch-goal.jsonl", [arm("E1", T(1), T(1)), clear("E1", T(1, 50), T(1)), arm("E2", T(3), T(3)), clear("E2", T(4), T(3)),
      arm("E3", T(5), T(5)), clear("E3", T(6), T(5)), arm("E4", T(7), T(7), { armedBy: S3 }), clear("E4", T(8), T(7))]);
    W2(EV, ".claude/.gate-heartbeat.log", [T(0, 5), T(2), T(4, 30), T(6, 30), T(8, 30)].map((x) => `${x} CLEAN dur=1ms`).join("\n") + "\n");
    W2(EV, ".claude/.gate-alerts.jsonl", [{ ts: T(0, 30), ids: ["G"], blocked: [], sid: S1, at: 1 },
      { ts: T(1, 20), ids: ["K"], blocked: ["K"], sid: S1, at: 2 }, { ts: T(3, 20), ids: ["P"], blocked: [], sid: S1, at: 3 }, { ts: T(5, 10), ids: ["P"], blocked: [], sid: S1, at: 4 },
      { ts: T(7, 10), ids: ["P"], blocked: [], sid: S3, at: 1 }]);
    W2(EV, ".claude/.gate-fp-ledger.jsonl", [{ ts: T(0, 1), kind: "fp_audit", ref: "zz", verdict: "判不出" }]);
    const ep = J(home, ".claude", "projects", String(path.resolve(repoInfo(EV).main)).replace(/[^A-Za-z0-9]/g, "-"));
    const sum = (ts, cwd, blk, extra = {}) => ({ type: "system", subtype: "stop_hook_summary", timestamp: ts, cwd, uuid: `u-${ts}`, hookInfos: [{ command: "node --no-warnings scripts/hook-stop-closure.mjs" }], hookErrors: blk ? ["收尾闸阻断 1 项: [K]"] : [], ...extra });
    W2(ep, `${S1}.jsonl`, [{ type: "user", timestamp: T(0, 59) }, sum(T(1, 20), EV, true), sum(T(3, 20), EV, false), sum(T(3, 40), J(EV, ".claude", "worktrees", "gone"), true), sum(T(5, 10), EV, true)]);
    W2(ep, `${S3}.jsonl`, [sum(T(7, 10), EV, false, { cwd: undefined }), "{\"subtype\":\"stop_hook_summary\",半截"]);
    const re = run(EV);
    const e1 = byBatch(re, "E1"), e2 = byBatch(re, "E2"), e3 = byBatch(re, "E3"), e4 = byBatch(re, "E4");
    t("收尾全在读得到的检出、转录对得上 ⇒ 照旧给精确数(没有下界标记)", [e1.gate.alerts.firings, e1.gate.alerts.blockedFirings, e1.partial, rowLine(e1).includes("≥")], [1, 0 + 1, {}, false]);
    t("转录里有一次收尾的工作目录在不在场的工作树 ⇒ 报警与申诉标成下界、写明在哪棵树,打表带 ≥", [e2.gate.alerts.firings, e2.partial["gate.alerts"]?.code, e2.partial["gate.fp"]?.code, /worktree:gone/.test(e2.partial["gate.alerts"]?.why || ""), rowLine(e2).includes("≥1/0")], [1, "stops-elsewhere", "stops-elsewhere", true, true]);
    t("转录里「收尾闸阻断」比台账读到的多 ⇒ 下界(blocked-mismatch)", [e3.gate.alerts.blockedFirings, e3.partial["gate.alerts"]?.code], [0, "blocked-mismatch"]);
    t("转录读不懂(收尾汇总缺 cwd、半截行)⇒ 不崩、下界(transcript-unparsed),不退回成光秃秃的数", [e4.gate.alerts.firings, e4.partial["gate.alerts"]?.code, rowLine(e4).includes("≥")], [1, "transcript-unparsed", true]);
    t("转录不在 ⇒ 下界(transcript-absent)", [byBatch(rc, "C2").partial["gate.alerts"]?.code, rowLine(byBatch(rc, "C2")).includes("≥1/1")], ["transcript-absent", true]);
    t("下界的判定只在第一次生成行时做:转录删了再跑 ⇒ 沿用、不出新版本", (() => { fs.rmSync(ep, { recursive: true }); const r2 = run(EV); return [r2.appended.length, byBatch(r2, "E1").partial]; })(), [0, {}]);

    // ④ 发车脚本发的批(工作树已删:镜像 + 快照 + 运行状态)
    const R = mkRepo("runner");
    const wt = J(R, ".claude", "worktrees", "batch-R1");
    const EX = "sess-exec-0003";
    W2(R, ".claude/.batch-goal.worktrees.jsonl", [
      { at: T(1), action: "arm", batch: "R1", conditions: ["甲"], checks: [{ i: 0, cmd: "true" }], armedAt: T(1), armedBy: EX, baseCommit: "beef", instruction: { text: "一句话", sid: "sess-launch-0004" }, checkout: wt, worktree: "batch-R1" },
      { at: T(2), action: "clear", batch: "R1", conditions: ["甲"], checks: [{ i: 0, cmd: "true" }], armedAt: T(1), baseCommit: "beef", ruler: { ok: false, why: "量不出:临时仓" }, decisions: [], outcomes: [{ n: 1 }], withdrawn: [], verdicts: [{ n: 1, verdict: "达成" }], review: { status: "unchanged" }, checkout: wt, worktree: "batch-R1" }]);
    W2(R, ".claude/.batch-run/R1.json", JSON.stringify({ batch: "R1", status: "closed", stage: "done", reasonCode: "closed", sessionId: EX, worktree: fwd(wt), model: "m-small", judgeModel: "m-big", settingSources: "project,local",
      triage: { route: "direct", source: "model", votes: null, costUsd: 0.002 }, acceptRounds: 2, costUsd: 0.05, updatedAt: T(2, 0, 30),
      rounds: [{ k: 1, kind: "exec", cls: "done", turns: 3, costUsd: 0.02, denied: { count: 2, tools: { Bash: 2 }, hookRewrite: 1 }, native: { total_cost_usd: 0.02, num_turns: 3, duration_ms: 9000, duration_api_ms: 7000, modelUsage: { "m-small": {} }, permissionDenials: 2 } },
        { k: 2, kind: "repair", cls: "done", turns: 2, costUsd: 0.01, denied: { count: 0, tools: {}, hookRewrite: 0 }, native: { total_cost_usd: 0.03, num_turns: 2, duration_ms: 4000, duration_api_ms: 3000, modelUsage: { "m-small": {} }, permissionDenials: 0 } }],
      judge: { verdict: "在路上", costUsd: 0.01, text: "DIRECTION-JUDGE v1\n读数:报 2 · 修 1 · 不修 1(仍成立 1 / 未覆盖 0 / 说不清 0)· 已不适用 0\n方向:在路上" } }));
    W2(R, ".claude/.batch-run/runs.jsonl", [{ batch: "R1", sessionId: EX, status: "closed", totalMs: 61000 }]);
    fs.writeFileSync(J(jobsDir, "job2.json"), JSON.stringify({ id: "job2", state: "done", startedAt: T(1, 30), cwd: J(wt, "sub"), result: J(tmp, "nope.md"), model: null, modelUsed: "model-y" }));
    const snap = { root: wt, files: { journal: { text: jl([{ at: T(1), action: "arm", batch: "R1", armedAt: T(1), armedBy: EX, conditions: ["甲"], checks: [] }, { at: T(1, 50), action: "outcome", batch: "R1", n: 1 },
      { at: T(2), action: "clear", batch: "R1", armedAt: T(1), conditions: ["甲"], checks: [{ i: 0, cmd: "true" }], decisions: [], outcomes: [{ n: 1 }], withdrawn: [], verdicts: [{ n: 1, verdict: "达成" }], ruler: { ok: false, why: "量不出:临时仓" } }]), exists: true },
      alerts: { text: jl([{ ts: T(1, 20), ids: ["I"], blocked: [], sid: EX, at: 7, h: "hR" }]), exists: true },
      fp: { text: jl([{ ts: T(1, 25), kind: "claimed_fp", id: "I", by: "assistant", alert: { h: "hR", sid: EX, ts: T(1, 20) }, h: "cR" }]), exists: true }, heartbeat: { text: null, exists: false } } };
    const rr = byBatch(run(R, { snapshots: [snap] }), "R1");
    t("发车脚本的批:发车一节取运行状态(拉起 2、回修 1、被拒 2/钩子 1、花费 0.05、执行会话累计 0.03、轮数逐次、模型、墙钟)",
      [rr.identity.batchRun, rr.launch.launches, rr.launch.repairs, rr.launch.denied, rr.launch.costUsd, rr.launch.sessionCostUsd, rr.launch.turns, rr.launch.modelsUsed, rr.launch.wallMs, rr.launch.triage.route],
      [true, 2, 1, { count: 2, hookRewrite: 1, byTool: { Bash: 2 } }, 0.05, 0.03, [3, 2], ["m-small"], 61000, "direct"]);
    t("发车脚本的批:方向复核取运行状态;codex 作业按工作树归属(1 个,结论文件不在 ⇒ 结论空)", [rr.judge.dispatched, rr.judge.entries[0].fix, rr.review.codex.attributed?.n, rr.review.codex.attributed?.jobs[0]?.conclusion, rr.review.codex.attributed?.jobs[0]?.model], [1, 1, 1, null, "model-y"]);
    t("发车脚本的批:工作树快照里的报警按执行会话归属;主尺量不出 ⇒ 空、原因 unmeasured;成果数取快照里的台账", [rr.gate.alerts?.firings, rr.instruction.ruler, rr.empty["instruction.ruler"]?.code, rr.conditions.outcomes, rr.conditions.forcedOverChecks], [1, null, "unmeasured", 1, 0]);

    t("发车脚本的批:新建工作树的台账不要求早于武装;申诉记在快照里 ⇒ 盲审结论空、原因 ledger-absent(不写成「未审」)", [rr.gate.fp?.claims, rr.gate.fp?.audit, rr.empty["gate.fp.audit"]?.code, rr.judge.scope ? true : false], [1, null, "ledger-absent", true]);
    t("发车脚本的批不核会话转录(执行会话的目录就是本批工作树,走快照):没有下界标记", [rr.partial], [{}]);
    // ⑤ 发车脚本停下的批(工作树还在,没有结清行)
    const wt2 = J(R, ".claude", "worktrees", "batch-R2");
    W2(R, ".claude/.batch-goal.worktrees.jsonl", fs.readFileSync(J(R, ".claude/.batch-goal.worktrees.jsonl"), "utf8") + jl([{ at: T(7), action: "arm", batch: "R2", conditions: ["甲"], checks: [], armedAt: T(7), armedBy: "sess-exec-0005", checkout: wt2, worktree: "batch-R2" }]));
    W2(R, ".claude/.batch-run/R2.json", JSON.stringify({ batch: "R2", status: "stopped", reasonCode: "judge-stop", stage: "judge", sessionId: "sess-exec-0005", worktree: fwd(wt2), costUsd: 0.2, updatedAt: T(7, 30),
      rounds: [{ k: 1, kind: "exec", cls: "done", turns: 3, costUsd: 0.1 }], judge: { verdict: "该停", costUsd: 0.1, text: "方向判定:该停" } }));
    const r5 = run(R, { snapshots: [snap] });
    const s2 = byBatch(r5, "R2");
    t("发车脚本停下的批:有一行(结局 stopped、停因 judge-stop、主尺与 P 空并写 not-closed、原生字段空并写 field-later)",
      [s2?.identity.outcome, s2?.launch.reasonCode, s2?.empty["instruction.ruler"]?.code, s2?.empty["review.p"]?.code, s2?.empty["launch.turns"]?.code, s2?.judge.entries[0]?.direction], ["stopped", "judge-stop", "not-closed", "not-closed", "field-later", "该停"]);
    t("工作树已删又没有快照 ⇒ 报警与申诉空、原因 ledger-absent(不拿主检出的台账顶成 0)", [s2?.gate.alerts, s2?.empty["gate.alerts"]?.code, s2?.gate.fp, s2?.empty["gate.fp"]?.code], [null, "ledger-absent", null, "ledger-absent"]);
    // ⑥ 判词解析
    t("方向复核回件解析:v1 读数行与方向行;旧式「方向判定」;读不懂 ⇒ 各项空", [parseJudgeText("DIRECTION-JUDGE v1\n读数:报 3 · 修 1 · 不修 2(仍成立 2 / 未覆盖 0 / 说不清 0)· 已不适用 0\n方向:该停·不收敛"), parseJudgeText("x\n方向判定:偏了").direction, parseJudgeText("随便").reported],
      [{ v1: true, reported: 3, fix: 1, noFix: 2, notApplicable: 0, direction: "该停·不收敛" }, "偏了", null]);
    // ⑦ 命令行:--explain 写来源与空值原因;用法错退出 2
    const cli = (...a) => spawnSync(process.execPath, ["--no-warnings", fileURLToPath(import.meta.url), ...a], { cwd: B, encoding: "utf8", env: { ...env, BATCH_ROWS_JOB_ROOT: jobsDir, BATCH_ROWS_HOME: home }, windowsHide: true, timeout: 60000 });
    const ex = cli("--explain", "B1");
    t("--explain:写来源、空值原因码与说明", [ex.status, /## gate\.fp/.test(ex.stdout), /\[ledger-absent\]/.test(ex.stdout), /\[no-source\]/.test(ex.stdout)], [0, true, true, true]);
    const js = cli("--json", "--no-write");
    t("--json:每批一行可解析", [js.status, js.stdout.trim().split("\n").map((l) => JSON.parse(l).identity.batch)], [0, ["B1"]]);
    t("用法错 ⇒ 退出 2", [cli("--bogus").status, cli("--explain").status], [2, 2]);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清不掉不判 */ }
  }
  console.log(`\nbatch-rows 自测:${pass} 过 / ${fail} 不过`);
  return fail ? 1 : 0;
}

// ── 命令行 ───────────────────────────────────────────────────────────────────────────
const SELF = fileURLToPath(import.meta.url);
if (path.resolve(process.argv[1] || "") === path.resolve(SELF)) {
  const argv = process.argv.slice(2);
  const usage = () => { console.error("用法:node --no-warnings scripts/batch-rows.mjs [--batch <批号> | --json | --explain <批号>] [--dir <检出>] [--no-write] | --self-test"); process.exit(2); };
  if (argv.includes("--self-test")) process.exit(await selfTest());
  const known = new Set(["--batch", "--json", "--explain", "--dir", "--no-write"]);
  const val = (k) => { const i = argv.indexOf(k); if (i < 0) return undefined; const x = argv[i + 1]; if (x === undefined || x.startsWith("--")) usage(); return x; };
  for (let i = 0; i < argv.length; i++) { if (!known.has(argv[i])) usage(); if (["--batch", "--explain", "--dir"].includes(argv[i])) i++; }
  const only = val("--batch"), exp = val("--explain"), dir = val("--dir") || process.cwd();
  let res;
  try { res = recordRows({ dir, write: !argv.includes("--no-write"), jobsDir: process.env.BATCH_ROWS_JOB_ROOT || JOB_ROOT, home: process.env.BATCH_ROWS_HOME || os.homedir() }); }
  catch (e) { console.error(String((e && e.message) || e)); process.exit(/不是 git 仓/.test(String(e && e.message)) ? 2 : 1); }
  for (const e of res.errors) console.error(`⚠ ${e}`);
  if (res.bad) console.error(`⚠ ${res.file} 里有 ${res.bad} 行读不懂,已跳过`);
  const pick = (b) => res.rows.filter((r) => r.identity?.batch === b);
  if (exp !== undefined) {
    const rs = pick(exp);
    if (!rs.length) { console.error(`台账里没有批 ${exp} 可记的行(没结清,也不是发车脚本停下的)`); process.exit(2); }
    for (const r of rs) console.log(explain(r) + "\n");
  } else if (argv.includes("--json")) {
    for (const r of only ? pick(only) : res.rows) console.log(JSON.stringify(r));
  } else {
    const rs = only ? pick(only) : res.rows;
    console.log(HEAD);
    for (const r of rs) console.log(rowLine(r));
    console.error(`${rs.length} 行;本次新写 ${res.appended.length} 行 → ${res.file}(${argv.includes("--no-write") ? "--no-write,没落盘" : "已落盘"})。${LEGEND}`);
  }
  process.exit(0);
}
