# 审修证明只冻结保存要读的字段

2026-11-20，#702 PR 2。

## 背景

审稿、修稿开跑时，主进程把这次要用的全部材料冻结进运行的 `binding_json.sourceManifest`（审修证明）：项目配置、世界观、角色状态、前文全部定稿原文、蓝图、本章目标、预检命中，同一份 JSON 还原样存进作者输入 `review-revision-context`。

前文越长，证明越大，长篇撞上两道上限：

- 作者输入单项 8 MiB（`GENERATION_AUTHOR_INPUT_TOO_LARGE`）：前文 1000 章、每章 3000 汉字时开跑即失败。
- 材料裁决最多 1024 条来源（`MATERIAL_DECISION_MAX_SOURCES`，`GENERATION_MATERIAL_DECISION_INVALID`）：前文 1100 章时开跑即失败。

## 决定

1. **新写入的证明是 v2，只留保存与续跑要读的字段。**
   - 字段：`version: 2`、`operation`、`source`、`sourceHash`、`writingLanguage`、`uiLocale`、`authorInputs`、`frozenGoals`、`preflightFindings`、`wordsPerChapter`、`confirmation?`、`recheck?`、`inputHash`。
   - `inputHash` 是主进程捕获的整份材料（原 v1 去掉 `version` 的全部字段）的 SHA-256。前文原文、配置、蓝图等不再进证明。
   - 体积不随前文章数增长，只随本章正文、确认清单和预检命中条数增长。
2. **材料每次用时都从数据库重新捕获，冻结成 v2 再与证明比对。**
   - 捕获返回 `{ frozen, materials }`。渲染端拼提示词读 `materials`，作者输入里放 `frozen`。
   - 开跑准入、绑定构建（含重开作品后的重建）和续跑都重新捕获，冻结成 v2 后与证明逐字段相等才继续，否则报 `GENERATION_REVIEW_CONTEXT_CHANGED`。`inputHash` 覆盖不在证明里的材料。
   - 续跑时主进程把重新捕获的材料随恢复信息交给渲染端；已保存的运行只打开收据，不给材料。
3. **v1 继续读，不再写（#870 改，2026-12-02）。** `readReviewProof`、M03 证明、主进程 `context()`、导出白名单认 v1 和 v2。导出白名单按版本分表：v1 才有的字段出现在 v2 里同样拒绝。
   - 已保存的 v1 运行照常打开收据。按它确认、修稿、复核都开新运行，写 v2。
   - 升级前开跑、升级时还没保存的 v1 运行，升级后只能复制。重新捕获得到 v2，与 v1 证明不等，恢复信息给 `canResume: false`、来源标为已变化。已生成的文字仍列在运行侧页的可恢复区，可以复制，不能续跑或保存，也不写库。
   - 触发条件是从 1.5.0 或更早直接升上来，且升级时正好有一份开跑了、没保存的审稿或修稿。
4. **库版本升到 12，不改表。** 版本号只为让 11 及更早的书童拒开含 v2 证明的书：旧版只认 v1，会把 v2 循环当作不可证，整本导不出。便携包的 `PORTABLE_SOURCE_SCHEMA_VERSION` 跟着升到 12，读端仍收 7 到 11；存档 `formatVersion` 不变。M11 的校验与 M10 相同（同一结构指纹）。
5. **去掉 1024 条来源上限。** 审修的每条来源都必须对上主进程捕获的唯一身份，条数受前文章数约束。写稿只取最近 12 章定稿、作者选的候选和参考，不会接近 1024；编辑器选区不走材料裁决。去掉后写稿路径也不再有这道硬上限，靠它自己的选材约束。
6. **脚本读证明也走 `readReviewProof`**（`scripts/review-proof-read.mjs`），守卫测试把解构读取也算作直接读。
7. **导出时封存已保存的 v1 证明（#702 PR 3）。** 只改存档里的副本，源库由决定 8 整理。
   - 对象：审修循环下、收据里记了 `reviewRevisionEffect` 的运行，证明是 v1 全文且自洽。没保存的运行、验不过的证明照原样处理。
   - 封存形是 v2 的字段加 `rewrittenFrom: 1`。`inputHash` 取原 v1 上下文的哈希，也就是收据里的 `contextHash`，收据不改写。清单里的 `reviewRevisionContextHash` 和作者输入副本按封存后的 JSON 重写。
   - `readReviewProof` 给它单独一态 `sealed`。M03、导出和主进程读已保存收据都认它：封存形自身的哈希照常重算，原哈希只和收据比。来源稿、确认稿、复核、审稿正文的核对与 v1 相同。
   - 少掉的是「当时审稿看到的前文和设定的逐字副本」，存档里不能再重算老证明的原哈希。恢复后老章节原来的审修循环本就不可重放（ADR-0018 C17），封存没有拿走能做的事。
   - 存档 `formatVersion`、库版本都不变：已发布的读端最高只收库版本 10 的存档，读到 12 就拒绝。
8. **打开作品时就地封存源库里的同一批证明（#702 PR 4）。**
   - 时机：打开作品的 worker 校验完、主进程拿句柄之前。这时没有别人持着这本书，改写和 VACUUM 不和主进程抢锁。导出时主进程持着可写句柄，不在导出里做。不进迁移：迁移失败会挡住打开，整理失败只记一条警告，照常打开。
   - 对象与决定 7 相同，另要求收据里的 `contextHash` 等于证明重算的哈希：源库没有导出前的从严 M03 兜底。64 KB 以下的不动，导出时照样封存。只换清单里的证明三项，模型收据、来源、`$` 记账原样。
   - 封存前后 M03 里随版本不同的那几项核对（`versionedProofFieldsOk`：v1 的配置、设定、前文、蓝图，v2 的每章字数、`inputHash`）都要过；其余字段封存前后要一样，`reviewRevisionContextV2` 会丢掉假值的 `confirmation`、`recheck`，v1 里有这两项而封存后没有的不封。所以整理不改变任何循环验不验得过，导出排除的循环也不变。坏了的 v1 原样留着。
   - 先用只读连接看有没有要封的、空闲页是否过半，都没有就不开可写连接：可写连接关闭时会把上次没正常关留下的 WAL 并回主文件，改掉 worker 已经算好的内容身份。开过可写连接就重算。
   - 按 `run_id` 写回，不按 rowid：rowid 可能超出 JS 的安全整数。
   - 一个事务封存完；空闲页过半才 VACUUM，看的是库的现状，封存提交后、缩文件前被打断，下次打开照样缩。整理改过库就按新字节重算内容身份。
   - 源库里进行到一半的 v1 审修循环在封存的父运行上接着走：续跑读的确认稿、修订稿、收据都还在。

## 后果

- 证明体积（112 章夹具截取前文，待审章 3000 字，无预检命中）：

  | 前文章数 | v1 字节 | v2 字节 |
  |---|---|---|
  | 3 | 42,964 | 9,454 |
  | 48 | 524,543 | 9,457 |
  | 112 | 1,208,331 | 9,460 |

  v2 只随本章正文、确认清单和预检命中条数增长。前文 1100 章短正文、1000 章每章 3000 汉字都能开跑、裁决、保存。
- 改动任一前文定稿、配置或蓝图后续跑，和 v1 一样报 `GENERATION_REVIEW_CONTEXT_CHANGED`。区别是 v1 能从证明里看到当时的全文，v2 只能看到哈希。
- 每次准入、构建和续跑都重新读一遍前文。改造前 v1 也是这样重新捕获后比对，读库次数不变。
- 每位作者升级到这一版后第一次打开大书要付一次升级。1.5.0 的书是库版本 10，走 10→12。112 章夹具的升级耗时见 PR 描述。
- 老书的存档不再带前文副本，存档大小不随章数平方增长。112 章手写夹具的存档库从 145.9 MB 降到 10.8 MB，导出耗时见 #702 PR 3 的描述。
- 打开时整理后，112 章手写夹具（升到 12 后）的源库从 186.3 MB 降到 48.9 MB。第一次打开在 worker 里多花约 1.8 秒，之后每次打开的校验从约 0.9 秒降到约 0.3 秒，导出清洗从约 4.6 秒降到约 1.1 秒。副作用：任何一本书，打开时空闲页过半都会顺带 VACUUM，不只是有旧证明的书。

## 测试口径

`test/helpers/review-cycle-fixture.ts`（注释清理 M30 第 2 个 PR 迁入）：

- `SeedOptions.history`：冻结进 v1 证明的前文，审稿与修稿两条运行都带。
- `attachStatementLedger`：计 prepare 出的语句每次 `run`、`get`、`all`、`iterate`，每次 `exec`（整段算一条），每次 `pragma`。不计 `db.transaction` 自己发的 BEGIN、COMMIT、SAVEPOINT，它们不经过实例方法。只看得到挂上之后 prepare 的语句。「升级后读库次数不变」这类断言就靠它。
- `StatementLedger.counts`：键是 SQL 原文（pragma 记为 `PRAGMA ...`），值是执行次数。
- `breakReviewProof`：造一种仓库入口自己的检查看不到、只有 M03 证明才发现的损坏：审稿尝试回执指向别的审稿内容。

## 共享层口径（注释清理 #852 第 3 个 PR，src/shared）

### `src/shared/cloud-backup.ts`

- `omittedReviewCycles`：验不过、没放进这次备份的审修循环所在的章。

### `src/shared/damaged-review-cycle.ts`

- `DamagedReviewCycle`：循环自己的证据指不准章节时 chapterNumber 为 null。

### `src/shared/human-confirmed-review.ts`

- `HUMAN_CONFIRMED_REVIEW_KIND`：经用户确认的不可变审稿快照，持久化在既有 reviews.content，来源 AI 审稿保持独立记录（原文：Immutable, user-confirmed review snapshot persisted in the existing `reviews.content` JSON field. The source AI review remains a separate, unchanged review record; `sourceReviewId` points back to it.）
- `cycleId`：仅 v2 快照出现：其 AI 条目绑定到审修循环的发现（原文：Present only for v2 snapshots whose AI items are bound to review-cycle findings.）
- `sourceReviewId`：不可变的原始 AI 审稿行，从不是确认行本身（原文：The immutable original AI-review row; never the confirmation row itself.）
- `sourceDraft`：AI 审稿生成来源；仅旧确认缺失，缺失者必须 fail-closed（原文：AI review generation source. Missing only on legacy confirmations, which must fail closed.）
- `validateHumanConfirmedReviewSnapshot`：校验内存候选并返回冻结的规范快照，无效或历史值返回 null 不抛（原文：Validates an in-memory candidate and returns a canonical frozen snapshot. Invalid or historical review values return null instead of throwing.）
- `parseHumanConfirmedReviewSnapshot`：原始 AI 报告、畸形 JSON 与不支持的 schema 返回 null（原文：Returns null for raw AI reports, malformed JSON, and unsupported schemas.）
- `confirmationSourceReviewId`：确认后的清单另存为一份审稿，复验周期挂在它指向的原始审稿上；原始 AI 审稿就挂在自己身上。
- `createHumanConfirmedReviewSnapshot`：构造可持久化的规范快照而不改动来源 AI 审稿（原文：Constructs a canonical snapshot that can be persisted without mutating its source AI review.）
- `hasIncludedReviewWork`：作者指导也是明确确认的工作，即使没选任何 AI 条目（原文：Author guidance is also explicit confirmed work, even when no AI item is selected.）
- `renderHumanConfirmedReviewBrief`：传给修稿器的唯一审稿材料：选中条目与作者指导，有意省略忽略项、原始 AI 报告与 AI 概述（原文：The only review material passed to the refiner: selected items and explicit author guidance. It intentionally omits ignored items, the raw AI report, and the AI-produced summary.）

### `src/shared/ipc-channels.ts`

- `omittedReviewCycles`：验不过、没放进存档的审修循环所在的章。

### `src/shared/review-cycle.ts`

- `restoredHistory`：循环是作品从备份恢复前做的，只能看（ADR-0018 C17）。
- `problem`：来自原保存审稿的不可变人类可读问题陈述（原文：Immutable human-readable problem statement from the original saved review.）
- `expected`：合并稿必须真正满足的可选原目标语义（原文：Optional original goal semantics that the merged draft must actually satisfy.）
- `mustShow`：作者应用的显式目标，没有旧稿引文，原行保持未验证（原文：Author-applied explicit goal with no old-draft quote; the original row remains unverified.）
- `version`：v1 在引文锚定后信任模型的肯定语义判断，v2 让它保持待作者核实（原文：v1 trusted a model's positive semantic judgment after quote anchoring; v2 keeps it pending author verification.）
- `sourceContent`：仅用于未展示的 mustShow 目标，拒绝原稿里已有的证据（原文：Present only for unshown mustShow goals, to reject evidence already in the original draft.）
- `unshownMustShowRecheckFindings`：来自原保存目标与作者确认的窄投影，绝不伪造旧引文（原文：A narrow projection from the original saved goal and author confirmation, never a fabricated old quote.）
- `classifyFindingEvidenceChange`：只做确定性准入：未改动或有歧义的证据绝不花模型请求（原文：Deterministic admission only: unchanged or ambiguous evidence never spends a model request.）
- `recheckCommitPolicy`：新提交的复核一律按第 2 版语义判定，冻结在旧任务里的第 1 版也不例外：模型判为已解决的仍待作者核实。 保存路径与恢复卡摘要共用这一口径，摘要才不会比保存结果更乐观。
- `buildReviewCycleRecheckReport`：按 reportVersion 保存解析，context.version 独立决定语义解决（原文：Preserves saved parsing by reportVersion; context.version independently governs semantic resolution.）

### `src/shared/review-generation-report.ts`

- V1 只为对照原始字节证明已保存的报告而保留（原文：V1 is retained only to prove already-saved reports against their original bytes.）
- `parseReviewGenerationResult`：接受一份完整可见报告，可带正文或围栏，保留模型形状门（原文：Accept one complete visible report with optional prose/fences; retain the model shape gate.）
- `buildReviewGenerationReport`：只用调用方的冻结来源与预检证据拼装保存的报告（原文：Assemble the saved report using only the caller's frozen source and preflight evidence.）

### `src/shared/review-proof.ts`

- `SealedReviewRevisionContext`：封存的 v1 证明：只留 v2 字段，inputHash 取原 v1 上下文的哈希，也就是收据里的 contextHash（ADR-0031）。
- `sealReviewContext`：调用方须已验过全文和收据：收据里的原哈希放进 inputHash，前文等材料丢弃。
- `reviewProofFields`：清单里的证明三项：上下文、它的哈希、作者输入里的同一份全文，三者必须一起写。
- `ReviewProofRead`：contextHash 是收据里应记的哈希。sealed 的这个哈希只能和收据比，不能从证明重算。
- `readReviewProof`：只验证明自洽：全文、哈希、作者输入副本互相印证。字段是否齐全、来源是否当前由调用方判。

### `src/shared/review-revision-generation.ts`

- `PrepareReviewRevisionRequest`：断言作者选的版本，正文与所有存储事实由主进程加载（原文：Asserts the author's selected version; prose and all stored facts are loaded by main.）
- `ReviewMaterialIdentity`：一条材料的来源身份：主进程捕获的、S10A 选择契约所需的最小集合。 它是**只增不减**字段。渲染层只能消费主进程给出的身份，绝不自行编造来源； 缺少身份的材料不能进入上下文（必需项缺失时整体显式失败）。 `provenance` 用选择契约的词汇，未知来源不得被洗成 author。 **它必须与会话无关**：这里绝不保存 `epoch`（会话租约）。同一项目重开后租约必然改变， 把租约冻进来源清单会让比较与准入在重开后假失败（见 `generation-source-binding.ts` 跨会话比较时对 `SourceRef.epoch` 的剥离， 两者是同一条规则）。活跃租约由使用方在构造 `SourceRef` 时按当前会话补上。
- `contentHash`：材料来源未经改动的 UTF-8 字节的 SHA-256（原文：SHA-256 of the unmodified UTF-8 bytes of the material source.）
- `projection`：只有当前投影才能提供派生事实，其他行提供原始正文（原文：Only current projections may supply derived facts; other rows supply original prose.）
- `identity`：主进程捕获的来源身份；渲染层据此做准入，不据此编造事实。
- `ReviewRevisionMaterials`：主进程捕获的审修材料：渲染端据此拼提示词，绑定构建与续跑都重新捕获并比对。
- `predecessor`：由源稿绑定的精确已保存前驱，绝非推断的最新版本（原文：Exact saved predecessor bound by the source draft, never an inferred latest version.）
- `ReviewRevisionContextV1`：库版本 12 之前写入的审修证明：整份材料原样冻结。只读不写（决定 3）。
- `ReviewRevisionContextV2`：库版本 12 起写入的审修证明：只留保存与续跑要读的字段，其余材料由 inputHash 证明（ADR-0031）。
- `reviewRevisionContextV2`：v2 只留保存与续跑要读的字段；inputHash 由调用方给出。
- `reviewRevisionAiBrief`：任务批准不会把 AI 提议的替换变成作者事实（原文：Task approval does not turn an AI-proposed replacement into an author fact.）
- `reviewRevisionAuthorMaterial`：渲染层准入与主进程哈希校验共用的一个不可变作者材料块（原文：One immutable author-material block shared by renderer admission and main hash validation.）
- `sources`：保留各来源标签，相同文本或前缀只在最长来源处输出，冻结原件对恢复与来源校验保持不变（原文：Keep each source label, but emit an identical text/prefix only at its longest source. The frozen originals stay intact for recovery and source validation.）
- `parentRootActionId`：由主进程从已保存的原始 AI 审稿派生，绝不由渲染端当作权威提供（原文：Derived by main from the saved original AI review, never supplied as authority by renderer.）
- `materials`：只在可续跑（带 contextId）时给出。
- `canResume`：终态候选没通过确定性保存校验时为 false，只能复制（原文：False when a terminal candidate failed deterministic save validation and is copy-only.）

## 渲染端其余口径（注释清理 #852 第 4 个 PR，src 其余）

### `src/stores/editor-store.ts`

- `reviewId`：原始 AI 审稿报告的数据库标识；人工确认快照与审稿修稿均以此为来源。
