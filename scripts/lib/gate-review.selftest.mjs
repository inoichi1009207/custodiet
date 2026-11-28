// gate-review.mjs 的自测(批 313)。防的失败:指纹随换行设置 / 提交与否漂移(同内容不同值 ⇒ 审过的照样被拒,误拦);
//   改了闸文件指纹不变(漏放);非闸文件改动让指纹变(误拦);到场记录坏一行就整本作废或抛错把关账弄崩。
//   全在临时目录里起真 git 仓;不碰本仓的台账与作业目录。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// R = gate-review 的导出(由 gate-review.mjs --self-test 注入:这里再 import 它会与那边的顶层 await 成环,进程以 13 静默退出)
export function selfTest(R) {
  let pass = 0, fail = 0;
  const t = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (ok) pass++; else { fail++; console.log(`FAIL  ${name}\n      got =${JSON.stringify(got)}\n      want=${JSON.stringify(want)}`); }
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-review-"));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CEILING_DIRECTORIES: tmp };
  const g = (cwd, ...a) => spawnSync("git", a, { cwd, encoding: "utf8", env, windowsHide: true, timeout: 20000 });
  const w = (root, rel, s) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), s); };
  const commit = (cwd, m) => { g(cwd, "add", "-A"); return g(cwd, "commit", "-q", "-m", m); };
  const ENG = "scripts/lib/gate-rules.mjs", ENG2 = "scripts/hook-stop-closure.mjs";
  try {
    // ── 指纹 ──
    const A = path.join(tmp, "a");
    fs.mkdirSync(A); g(A, "init", "-q"); g(A, "config", "core.autocrlf", "false");
    w(A, ".gitignore", ".claude/\n"); w(A, ENG, "export const x = 1;\nexport const y = 2;\n"); w(A, ENG2, "// hook\n"); w(A, "src/app.txt", "biz\n"); commit(A, "init");
    const headA = R.gateFingerprint({ dir: A, rev: "HEAD" }), wtA = R.gateFingerprint({ dir: A });
    t("指纹:干净工作树与 HEAD 同值;只收闸文件", [headA.fp === wtA.fp, Object.keys(headA.files).sort()], [true, [ENG2, ENG]]);
    t("指纹:形状是 16 位十六进制", /^[0-9a-f]{16}$/.test(headA.fp), true);
    // 同内容不同换行设置:克隆到 autocrlf=true 的检出(工作树里是 CRLF)⇒ 工作树指纹 == 源仓 HEAD 指纹
    const B = path.join(tmp, "b");
    g(tmp, "-c", "core.autocrlf=true", "clone", "-q", A, B);
    g(B, "config", "core.autocrlf", "true");
    const crlf = fs.readFileSync(path.join(B, ENG), "utf8").includes("\r\n");
    t("指纹:换行设置不同的检出(CRLF 工作树)⇒ 同值", [crlf, R.gateFingerprint({ dir: B }).fp === headA.fp, R.gateFingerprint({ dir: B, rev: "HEAD" }).fp === headA.fp], [true, true, true]);
    // 未提交 ⇒ 提交后 HEAD 同值
    w(A, ENG, "export const x = 1;\nexport const y = 3;\n");
    const dirty = R.gateFingerprint({ dir: A }).fp;
    t("指纹:改一个字 ⇒ 变", dirty !== headA.fp, true);
    commit(A, "gate");
    t("指纹:工作树现状(未提交)与提交后的 HEAD ⇒ 同值", R.gateFingerprint({ dir: A, rev: "HEAD" }).fp, dirty);
    w(A, "src/app.txt", "biz2\n"); w(A, "scripts/report-gate.mjs", "// 不是闸引擎\n"); w(A, "scripts/lib/gate-rules.selftest.mjs", "// 自测文件不是闸引擎\n");
    t("指纹:非闸文件改动(业务文件 / 非引擎脚本 / 闸的自测文件)⇒ 不变", R.gateFingerprint({ dir: A }).fp, dirty);
    commit(A, "biz");
    w(A, "scripts/lib/gate-new.mjs", "// 新闸件\n");
    t("指纹:新加一个(未跟踪的)闸文件 ⇒ 变;删掉 ⇒ 回到原值", (() => { const a = R.gateFingerprint({ dir: A }).fp; fs.rmSync(path.join(A, "scripts/lib/gate-new.mjs")); return [a !== dirty, R.gateFingerprint({ dir: A }).fp === dirty]; })(), [true, true]);
    fs.rmSync(path.join(A, ENG2));
    t("指纹:文件不在场就不进清单(删了 ⇒ 变,清单里没有它)", (() => { const r = R.gateFingerprint({ dir: A }); return [r.fp !== dirty, Object.keys(r.files)]; })(), [true, [ENG]]);
    g(A, "checkout", "-q", "--", ENG2);
    t("指纹:子目录里取 ⇒ 按整棵树算,同值", R.gateFingerprint({ dir: path.join(A, "scripts") }).fp, dirty);
    const ceil = process.env.GIT_CEILING_DIRECTORIES; process.env.GIT_CEILING_DIRECTORIES = path.dirname(tmp);   // 临时目录可能落在别的仓里(用户目录本身是仓)
    const notRepo = R.gateFingerprint({ dir: tmp });
    t("指纹:不是 git 仓 / 提交不存在 ⇒ null", [notRepo, R.gateFingerprint({ dir: A, rev: "deadbeef" }), R.gateFingerprint({ dir: A, rev: "--all" })], [null, null, null]);
    t("指纹:主检出 = git 公共目录的上一级(工作树里取也指向主检出)", (() => {
      const W = path.join(tmp, "wt");
      g(A, "worktree", "add", "-q", W);
      const a = R.repoInfo(W), b = R.repoInfo(A);
      return [a.main === b.main, a.top !== b.top, R.ledgerFile(a) === R.ledgerFile(b), R.gateFingerprint({ dir: W }).fp === dirty];
    })(), [true, true, true, true]);
    // 审查回件 A(批 313 r1):索引里本来是 CRLF 的闸文件 + autocrlf=true ⇒ hash-object 会归一成 LF,而 git add 照 CRLF 入库 ⇒ 两种取法恒不等
    {
      const D = path.join(tmp, "d");
      fs.mkdirSync(D); g(D, "init", "-q"); g(D, "config", "core.autocrlf", "false");
      w(D, ".gitignore", ".claude/\n"); w(D, "scripts/lib/gate-x.mjs", "export const a = 1;\r\nexport const b = 2;\r\n"); commit(D, "crlf in index");
      g(D, "config", "core.autocrlf", "true");
      const clean = g(D, "status", "--porcelain").stdout.trim();
      t("313 r1 A:索引里是 CRLF + autocrlf=true + 工作树干净 ⇒ 工作树取法 == HEAD 取法", [clean, R.gateFingerprint({ dir: D }).fp === R.gateFingerprint({ dir: D, rev: "HEAD" }).fp], ["", true]);
      w(D, "scripts/lib/gate-x.mjs", "export const a = 1;\r\nexport const b = 3;\r\n");
      w(D, "scripts/lib/gate-y.mjs", "export const c = 1;\r\n");
      const before = R.gateFingerprint({ dir: D }).fp;
      const idxBefore = g(D, "ls-files", "-s").stdout;
      commit(D, "edit");
      t("313 r1 A:同配置下改一行、新加一个(都没提交)⇒ 与提交后的 HEAD 同值;真实索引不被动", [before === R.gateFingerprint({ dir: D, rev: "HEAD" }).fp, !idxBefore.includes("gate-y")], [true, true]);
      w(D, "scripts/lib/gate-x.mjs", "export const a = 9;\r\n"); g(D, "add", "scripts/lib/gate-x.mjs");
      const staged = R.gateFingerprint({ dir: D }).fp;
      commit(D, "staged");
      t("313 r1 A:已暂存未提交 ⇒ 与提交后的 HEAD 同值", staged, R.gateFingerprint({ dir: D, rev: "HEAD" }).fp);
    }
    t("changedFiles:列出新旧两头", R.changedFiles({ a: "1", b: "2" }, { b: "3", c: "4" }), [{ path: "a", was: "1", now: null }, { path: "b", was: "2", now: "3" }, { path: "c", was: null, now: "4" }]);

    // ── 到场记录 ──
    const L = path.join(tmp, "l", ".claude", ".review-ledger.jsonl");
    t("记录:文件不在 ⇒ 空、不算错", R.readLedger(L), { rows: [], bad: 0, error: null });
    t("记录:追加两行再读回", (() => { R.appendLedger(L, [{ kind: "review", cell: "bypass", fp: "0123456789abcdef" }, { kind: "baseline", fp: "fedcba9876543210" }]); return R.readLedger(L).rows.map((r) => r.kind); })(), ["review", "baseline"]);
    fs.appendFileSync(L, '{"kind":"review","cell":"falseblock","fp":"0123'.concat("\n", "[1,2]\n", "null\n", '{"kind":"review","fp":"not-an-fp"}\n', '{"kind":"review","cell":"falseblock","fp":"0123456789abcdef"}\n'));
    t("记录:坏行(半行 / 不是对象 / 指纹不像)跳过并计数,好行照读", (() => { const r = R.readLedger(L); return [r.rows.length, r.bad, r.error]; })(), [3, 4, null]);
    t("记录:路径是目录(读不了)⇒ 空 + error,不抛", (() => { const r = R.readLedger(path.join(tmp, "l")); return [r.rows.length, typeof r.error === "string"]; })(), [0, true]);
    t("记录:写不了 ⇒ ok=false,不抛", R.appendLedger(path.join(tmp, "l", ".claude", ".review-ledger.jsonl", "x"), [{ fp: "0123456789abcdef" }]).ok, false);

    // ── 原样装入 ──
    const files = { [ENG]: "x", [ENG2]: "y" };
    const man = (o) => JSON.stringify({ sourceClean: true, files: { [ENG]: R.contentDigest("A\n"), [ENG2]: R.contentDigest("B\n") }, ...o });
    const rd = (m, a = "A\r\n", b = "B\n") => (rel) => (rel === R.CUSTODIET_MANIFEST ? m : rel === ENG ? a : rel === ENG2 ? b : null);
    t("原样装入:每个闸文件都在清单里且摘要相等(CRLF 归一)⇒ 真", R.vendoredTree(files, rd(man())), true);
    t("原样装入反例:改过一个 / 清单缺一条 / 源树不干净 / 清单坏 / 空清单 ⇒ 假",
      [R.vendoredTree(files, rd(man(), "A2\n")), R.vendoredTree({ ...files, "scripts/lib/gate-x.mjs": "z" }, rd(man())), R.vendoredTree(files, rd(man({ sourceClean: false }))),
        R.vendoredTree(files, rd("{")), R.vendoredTree({}, rd(man()))], [false, false, false, false, false]);
    // 审查回件 B(批 313 r1):原样装入只核「相对参照变了的那些闸文件」;参照里有、现在没了 ⇒ 不算;参照取不到 ⇒ 退回整树核法
    {
      const OWN = "scripts/lib/gate-own.mjs";   // 安装方自己的同名件:不在清单里,本批没动它
      const cur = { [ENG]: "x2", [ENG2]: "y", [OWN]: "o" }, ref = { [ENG]: "x1", [ENG2]: "y", [OWN]: "o" };
      const rd2 = (m, a = "A\r\n") => (rel) => (rel === R.CUSTODIET_MANIFEST ? m : rel === ENG ? a : rel === ENG2 ? "B\n" : rel === OWN ? "mine\n" : null);
      const cases = {
        own: [cur, ref, rd2(man())],                                   // 只变了清单里的那一个、安装方自己的件没动 ⇒ 真
        del: [{ [ENG]: "x2", [OWN]: "o" }, ref, rd2(man())],           // 删掉一个装进来的闸文件、剩下的一致 ⇒ 假
        edit: [cur, ref, rd2(man(), "A2\n")],                          // 变了的那个与清单不一致 ⇒ 假
        newOwn: [{ ...cur, "scripts/lib/gate-new.mjs": "n" }, ref, rd2(man())],   // 新加一个不在清单里的闸文件 ⇒ 假
        dirty: [cur, ref, rd2(man({ sourceClean: false }))],
        noRef: [cur, null, rd2(man())],                                // 参照取不到 ⇒ 整树核(OWN 不在清单)⇒ 假
      };
      const run = (fn) => Object.fromEntries(Object.entries(cases).map(([k, a]) => [k, fn(...a)]));
      const want = { own: true, del: false, edit: false, newOwn: false, dirty: false, noRef: false };
      t("313 r1 B:原样装入按「相对参照变了的闸文件」核(安装方自己的同名件不拦升级;删掉一个装进来的不算;参照取不到退回整树)", run(R.vendoredChange), want);
      // 变异对照:退回改前两种错法,各自至少被上面一条用例逮住
      const mutants = {
        "整树核(安装方同名件让豁免整个失效)": (c, r, rt) => R.vendoredTree(c, rt),
        "不看删除(删掉一个装进来的闸文件仍算原样装入)": (c, r, rt) => R.vendoredChange(c, r ? Object.fromEntries(Object.entries(r).filter(([p]) => p in c)) : r, rt),
      };
      t("313 r1 B 变异:两种错法各被至少一条用例逮住", Object.entries(mutants).map(([n, fn]) => [n, JSON.stringify(run(fn)) !== JSON.stringify(want)]),
        Object.keys(mutants).map((n) => [n, true]));
    }

    // ── 作业记录 ──
    const J = path.join(tmp, "jobs"); fs.mkdirSync(J);
    const job = (id, o) => fs.writeFileSync(path.join(J, `${id}.json`), JSON.stringify({ id, state: "done", exitCode: 0, threadId: "th", startedAt: "2026-11-28T01:00:00Z", resultAt: "2026-11-28T01:05:00Z", cwd: A, ...o }));
    job("J1", { gateFp: "0123456789abcdef" }); job("J2", { gateFp: "ffffffffffffffff", startedAt: "2026-11-28T03:00:00Z" }); job("J3", {}); job("J4", { startedAt: "2026-11-28T00:00:00Z" });
    fs.writeFileSync(path.join(J, "bad.json"), "{");
    const got = R.readJobRecords("0123456789abcdef", Date.parse("2026-11-28T00:30:00Z"), J).map((j) => j.id).sort();
    t("作业记录:带本指纹的 + 发起不早于 since 的;更早的、坏的跳过", got, ["J1", "J2", "J3"]);
    t("作业记录:top 从 cwd 往上找 .git;时刻转毫秒", (() => { const j = R.readJobRecords("0123456789abcdef", null, J)[0]; return [path.resolve(j.top) === path.resolve(fs.realpathSync.native(A)), j.resultAt === Date.parse("2026-11-28T01:05:00Z")]; })(), [true, true]);
    t("作业记录:目录不在 ⇒ []", R.readJobRecords("0123456789abcdef", null, path.join(tmp, "nope")), []);

    // ── 取数(gatherReviewFacts)──
    const C = path.join(tmp, "c");
    fs.mkdirSync(C); g(C, "init", "-q"); g(C, "config", "core.autocrlf", "false");
    w(C, ".gitignore", ".claude/\n"); w(C, ENG, "v1\n"); commit(C, "init");
    const base = g(C, "rev-parse", "HEAD").stdout.trim();
    const f0 = R.gatherReviewFacts({ dir: C, batch: { baseCommit: base }, jobsDir: J });
    t("取数:没有基线行、现值 == 基点 ⇒ 到此为止(不核清单、不读作业)", [f0.accepted.length, f0.base && f0.base.fp === f0.current.fp, "vendored" in f0, "jobs" in f0], [0, true, false, false]);
    t("取数:没有基线行也没有基点 ⇒ noBase", R.gatherReviewFacts({ dir: C, jobsDir: J }).noBase, true);
    w(C, ENG, "v2\n"); commit(C, "gate");
    const f1 = R.gatherReviewFacts({ dir: C, batch: { baseCommit: base, armedAt: "2026-11-28T00:30:00Z" }, jobsDir: J });
    t("取数:改了闸 ⇒ 带基点清单、读作业记录(since = 批武装时刻)", [f1.base.fp !== f1.current.fp, f1.vendored, Array.isArray(f1.jobs.list), f1.since], [true, false, true, Date.parse("2026-11-28T00:30:00Z")]);
    R.appendLedger(R.ledgerFile(R.repoInfo(C)), [{ kind: "baseline", fp: f1.current.fp, files: f1.current.files, at: "2026-11-28T02:00:00Z", checkout: R.repoInfo(C).top }]);
    const f2 = R.gatherReviewFacts({ dir: C, batch: { baseCommit: base }, jobsDir: J });
    t("取数:现值在基线里 ⇒ 到此为止(零开销)", [f2.accepted.includes(f2.current.fp), "base" in f2, "jobs" in f2], [true, false, false]);
    t("取数:工作树模式看得见没提交的改动", (() => { w(C, ENG, "v3\n"); const f = R.gatherReviewFacts({ dir: C, mode: "worktree", jobsDir: J }); return [f.current.fp !== f2.current.fp, f.lastBaseline.fp === f2.current.fp]; })(), [true, true]);
    t("取数:不是 git 仓 ⇒ { error }", typeof R.gatherReviewFacts({ dir: tmp }).error, "string");
    if (ceil === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = ceil;
  } catch (e) { fail++; console.log(`FAIL  自测自己抛错:${e && e.stack || e}`); }
  finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清不掉不判 */ } }
  console.log(`gate-review 自测:${pass} 过,${fail} 败`);
  return fail ? 1 : 0;
}
