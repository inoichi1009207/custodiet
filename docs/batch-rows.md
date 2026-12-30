# 每批一行 `scripts/batch-rows.mjs`

## 做什么

开批、关账、报警、申诉、审查到场、外审作业、发车各有各的台账,但没有「一批一行」的汇总。这个脚本对台账里每个**已结清**的批(以及发车脚本**停下**的批)给出一行,把散在各处、属于这一批的数汇到一起,落在主检出的 `.claude/.batch-rows.jsonl`(工作树里跑也写主检出那一份)。

这张表以后用来回答「闸拦得准不准」「审查报的有多少是真的」「一批花了多少」。所以它的规矩是:**宁可空一格,不给一个看着精确的错数。**

## 命令行

```
node --no-warnings scripts/batch-rows.mjs                  补齐,打印一张表(缺省)
node --no-warnings scripts/batch-rows.mjs --batch <批号>    补齐,只打印这一批
node --no-warnings scripts/batch-rows.mjs --json            补齐,每批最新一行按 JSON 一行一条打印
node --no-warnings scripts/batch-rows.mjs --explain <批号>  补齐,逐节写来源、空值原因、拿不准没算进去的条数
附加:--dir <检出>(缺省当前目录)  --no-write(只算不落盘)
node --no-warnings scripts/batch-rows.mjs --self-test       (npm run selftest:batch-rows)
```

每次运行都先补齐:台账里已结清、还没有行的批补一行;已有行而来源变了的,追加新版本。表里的「—」是空值,原因看 `--explain`。退出码:0 正常;2 用法错或不在 git 仓里;1 内部错误。

**接在哪**:

- 发车脚本 `batch-run` 在每批关账或停下之后调它(先写完运行状态和 `runs.jsonl`),把这一批的那一行打到 stderr。关账那条路会删工作树,所以发车脚本在清理之前先把工作树里的运行时台账读下来交给它。记不成只出一行提示,不改发车脚本的退出码和结果行。
- 交互会话里关的批没有这个钩子(`batch-goal` 是闸引擎文件,不为它改)。它们在下一次有人跑这个脚本、或下一次发车时被补上。

## 一行里有什么

一行是一个 JSON 对象。批的身份是「批号 + 武装时刻」(`key`),同一个批号重开过也分得开。

| 节 | 字段 | 来源 |
|---|---|---|
| `identity` 身份与时间 | `batch`、`where`(`main` 或 `worktree:<名>`)、`armedAt`、`endedAt`、`outcome`(`closed` / `stopped` / `error`)、`durationMs`、`baseCommit`、`rearms`(同批重武装几次)、`forcedArms`、`sessions`(武装会话几个)、`batchRun` | 批台账 `.claude/.batch-goal.jsonl` 的 arm / clear 行。工作树里开的批读工作树自己的台账;工作树已删时读主检出的 `.batch-goal.worktrees.jsonl` 镜像(那里只有 arm / clear 两种行)。发车脚本停下的批没有结清行,结束时刻取运行状态的 `updatedAt` |
| `instruction` 指令与主尺 | `text`(引出这批的那句话,截 300 字)、`located`、`match`、`ruler`(`count` 人亲口说了几条,`byKind` 按类型分项) | clear 行的 `instruction` 与 `ruler`(主尺关账时算好存下,这里不读转录) |
| `conditions` 完成条件 | `n`、`checks`(带命令的检查几条)、`verdicts`(达成 / 未达成 / 不适用各几条)、`decisions`、`outcomes`、`withdrawn`、`forcedOverChecks`(强过检查几次)、`forceOverObligations` | clear 行;强过检查数批台账里本批窗口内的 `force-over-checks` 行 |
| `gate.alerts` 闸 | `firings`(收尾闸有命中的收尾次数)、`blockedFirings`(其中阻断的)、`byRule`(每条规则命中几次、阻断几次)、`logged`(只记账档)、`subagentFirings`、`closingTurn`(关账那一轮算没算进来)、`sources`、`uncertain` | 各检出的 `.claude/.gate-alerts.jsonl`。一次收尾可能写两行(只记账档一行、主落账一行),按会话号 + 转录条目数并成一次 |
| `gate.fp` 申诉与盲审 | `claims`(申诉几笔)、`byRule`、`byWho`、`audit`(盲审结论各几笔,没审的记「未审」)、`retracted`、`uncertain` | 各检出的 `.claude/.gate-fp-ledger.jsonl`:`claimed_fp` 按它指向的那次报警归属;结论取 `fp_audit`,撤回取 `retraction` |
| `review.p` | 规则 P 的结论(`status`、`fp`、`cross`、`missing`、`waived`) | clear 行的 `review`(0.17.0 起) |
| `review.arrivals` | 红队 / 误拦猎手 / 跨模型替补三格各到场几次、几个不同指纹(可当「审了几轮」的下界)、`uncertain` | 主检出的 `.claude/.review-ledger.jsonl` |
| `review.codex` | `attributed`(算进本批的 codex 作业)与 `windowOnly`(只对得上时间窗口的候选):每个作业的终态、结论行、用的模型 | codex-run 的作业目录(系统临时目录下 `codex-run-jobs`,会被清) |
| `launch` 发车 | 分流判词与票、拉起几次、回修几轮、验收几次、看守停没停、停因、权限检查拒了几次(其中钩子改入参几次)、发车脚本记的整批花费、执行会话累计花费、逐次的轮数 / 时长 / API 时长 / 被拒条数、用到的模型、墙钟 | 主检出 `.claude/.batch-run/<批号>.json` 与 `runs.jsonl`。花费、轮数、时长、模型取无头运行 `result` 里的原生字段(0.18.0 起发车脚本把它们原样存进每次拉起记录的 `native`):续接同一会话时 `total_cost_usd` 是整个会话的累计值,所以执行会话花费只取最后一次拉起的读数,几次拉起不相加 |
| `judge` 方向复核 | `dispatched`(派了几次)、每次的 `reported` / `fix` / `noFix` / `notApplicable`(回件「读数」行)与 `direction`、`source` | 发车脚本的批:运行状态里的 `judge`。交互会话的批:会话转录目录下 `<会话号>/subagents/` 里 agentType 为 `_direction-judge` 的子代理转录 |
| `relax` 放宽记录 | 恒为空 | 没有结构化来源 |

另有三个键:`empty`(每个空值的原因,见下一节)、`carried`(哪几节沿用了之前版本的值,见「版本」)、`uncertain`(在各节里面:拿不准、没算进本批的条数)。

## 空值:取不到就是空,并写原因

`null` 从不代表 0。每个空值在 `empty["<字段路径>"]` 里有原因码和一句具体的话:

| 原因码 | 什么情况 |
|---|---|
| `ledger-absent` | 台账文件不在(或本批所在的工作树已删、又没有清理前的快照) |
| `ledger-unreadable` | 台账读不了 |
| `ledger-later` | 本批所在检出的那本台账,最早一条记录晚于本批武装:武装之后、那条之前的没观测到 |
| `bad-lines` | 本批窗口内夹着读不懂的行(用前后好行的时刻判它落没落在窗口里),数会少 |
| `field-later` | 这一版之前的记录没有这个字段 |
| `not-recorded` | 这一批没登记这一项(比如关账时没用 `--verdict`,逐条裁决只在会话正文里) |
| `unmeasured` | 关账时量不出(主尺) |
| `not-closed` | 批没结清(发车脚本停下的批:主尺、P 的结论只在关账时有) |
| `not-batch-run` | 交互会话里开的批,没有发车脚本的运行记录 |
| `no-sessions` | 武装行没记武装者会话号,归不了属 |
| `transcript-absent` | 会话转录不在(官方缺省 30 天清理) |
| `no-attribution` | 记录只对得上时间窗口,没有会话号也没有批号,不算进本批 |
| `jobs-cleaned` | codex 作业目录里早于本批的记录可能已被清掉 |
| `no-source` | 没有结构化来源 |

「0 次」只在来源读到了、覆盖了本批整个窗口、窗口里确实没有时才写。

## 归属:一条记录算不算这一批

窗口是「武装时刻 → 结清时刻」。光落在窗口里不够,还得有时间之外的联系:

- **会话号**:报警、申诉、到场记录都带会话号。只有武装本批的会话(arm 行的 `armedBy`)的记录算进本批。窗口里别的会话留下的,记进 `uncertain.otherSession`,不算。
- **工作树**:发车脚本的批在自己的工作树里跑,作业目录落在那棵工作树里的 codex 作业算本批的(发车脚本验收时也这么认)。
- **codex 作业记录没有会话号也没有批号**。交互会话的批只能按时间窗口对,所以 `review.codex.attributed` 恒空(`no-attribution`),窗口内、目录在本仓各检出里的作业列在 `windowOnly` 里当候选。
- **关账那一轮**:结清落盘以后,那一轮收尾时闸才记报警。结清之后同一会话的第一次收尾,只要早于心跳 `.gate-heartbeat.log` 里下一个「全过」、早于这个会话武装下一批,就算本批的(`closingTurn` = 1)。只在本批恰好一个武装会话、又不是发车脚本的批时这样认。
- **两批共用的一轮**:同一轮里既结清上一批又武装下一批,那一轮收尾时的报警两批都不算,记进 `uncertain.sharedTurn`。心跳不覆盖那一段、认不出边界时,同样当作共用。
- **子代理的收尾**记在子代理所在检出的台账里(常是用完就删的工作树)。交互会话的批读不全,`subagentFirings` 不给数;发车脚本的批读的是本批工作树(或清理前的快照),给数。

`--explain <批号>` 会逐节写出 `uncertain` 里各有几条。

## 版本

- 同一批已有行,而算出来的内容摘要(`digest`)没变 ⇒ 不追加。
- 变了(比如后来补上了盲审结论、补上了发车记录)⇒ 追加一行新版本:`version` 加一,`supersedes` 写明取代的是第几版、它的摘要。旧行不改不删。读的时候取同一个 `key` 版本号最大的那一行。
- 来源后来消失(系统临时目录被清、台账被删、转录过期)导致某一节变空的,不出新版本:沿用之前观测到的值,`carried["<节>"]` 记从第几版沿用。
- 方向复核要读转录。转录是内部格式、默认 30 天清理,所以交互会话的批只在**第一次生成行时**读一次,之后的版本原样沿用第一次的结果(连同它的空值原因),不回头翻转录补。读不懂某一份子代理转录时安静跳过,不算派过。
- 写入走 `lib/ledger-chain` 的追加(按文件加锁、带链式 `h`),发车脚本和手动运行同时写不会断行。

## 举例

编的例子,不是真数:

```
批 | 结局 | 结束(UTC) | 历时 | 重武装 | 人说 | 条件/检查 | 裁决 达/未/不适 | 报警/阻断 | 申诉 | P | 到场 红/误/替 | codex | 发车 | 复核
41 | closed | 03-02 10:15 | 1.2h | 0 | 2 | 5/3 | 4/0/1 | 6/1 | 1 | ok | 2/2/0 | (2) | 交互 | 1
42 | stopped | 03-02 13:40 | 25m | 0 | — | 1/1 | — | 0/0 | 0 | — | — | 0 | stopped·拉起2·回修1·$0.21 | 1
```

批 41 是交互会话里关的:codex 一列的 `(2)` 是窗口内的候选,不算进本批。批 42 是发车脚本停下的:主尺、裁决、P 都空(`not-closed`)。

## 已知限制

- 交互会话里关的批要等下一次运行才有行;那时要是转录已过期,方向复核一节就空着。
- 报警台账、误报账、审查到场记录都是追加文件,但没有按批号记。归属靠会话号与时刻;一个批由一个会话武装、又在另一个会话里干完并关账时,另一个会话的记录不算进来(少算,不会多算)。
- 心跳的「全过」行没有会话号。同一检出里同时开着两个会话时,别的会话的「全过」会被当成本批关账那一轮的边界,于是关账那一轮的报警可能被漏掉(少算方向)。
- 主检出里交互批的报警只看主检出和现存工作树里的台账;子代理在用完就删的工作树里触发的收尾读不到(所以交互批不给 `subagentFirings`)。
- codex 作业目录在系统临时目录下,会被清。本批武装距今超过一天、而目录里最早的作业晚于武装时,`review.codex` 空(`jobs-cleaned`)。一天之内的按没被清算。
- 方向复核的回件格式(`DIRECTION-JUDGE v1` 与「读数」行)来自用户级的 agent 定义,不在本仓;格式不同的回件记成派过一次、读数为空。发车脚本拉的方向复核另认它自己的「方向判定:」一行。
- 放宽了哪道检查、依据什么,现在没有任何台账记,`relax` 恒空。
- `--explain` 与 `--json` 都只给最新一版;旧版本要直接读 `.batch-rows.jsonl`。

## 自测

`npm run selftest:batch-rows`(也在 `selftest:workflow` 里,`npm run gate:accept` 跑得到)。夹具全在临时目录:齐全的交互批(报警两行并一次收尾、只记账档、子代理、别的会话、关账那一轮、两批共用的一轮、申诉按报警归属、到场记录、codex 候选、转录里的两种方向复核回件);缺一本台账;台账最早一条晚于武装;窗口内外的坏行;发车脚本关账的批(工作树已删,镜像 + 快照 + 运行状态)与停下的批;同批重武装与强过检查;重跑幂等;来源变化出新版本、旧行不动;来源消失沿用、不出新版本;还开着的批不出行;命令行的 `--explain` / `--json` / 用法错。发车脚本的自测另钉了关账与停下两种情形都记下一行。
