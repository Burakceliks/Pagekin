# 情节大纲分批、叙事线索排期与规划恢复稿的共享规则

2026-11-26，注释清理（#852）第 3 个 PR（src/shared）。

## 背景

`plot-outline-contract.ts`、`plot-outline-checkpoint.ts`、`planning-recovery.ts`、`narrative-thread.ts` 等纯函数同时被主进程与渲染端使用，注释里写着分批续写、覆盖说明、恢复稿去留与线索排期的判定规则。

## 决定

情节大纲按章标题分批生成，正式大纲决定下一批从哪里续、会替换哪几章；检查点只用来认出被打断或正在生成的一批，不用它的覆盖章号判断进度。大纲被手动编辑后续批必须 fail-closed 并引导重新生成。规划恢复稿是否还要给作者，由一条共用判定回答。叙事线索的任务在开写时冻结，恢复与审稿读冻结值。下面按文件列出各条口径。

## 共享层口径（注释清理 #852 第 3 个 PR，src/shared）

### `src/shared/architecture-recovery-navigation.ts`

- `architectureRecoveryHandle`：架构恢复检查点只存导航，实际运行与来源由主进程校验（原文：This checkpoint stores navigation only; main validates the actual run and sources.）

### `src/shared/generation-owner-contract.ts`

- `PlanningDraftStanding`：一份情节大纲或章节蓝图恢复稿还算不算可恢复：superseded 是它还缺的章后来都有了正式内容（开跑之后写的）， dismissed 是作者放弃了它。生成还在进行的那份总是 open。

### `src/shared/ipc-channels.ts`

- `narrativeThreadDormantChapterThreshold`：项目级章数阈值：活跃叙事线索多少章后标为休眠（原文：Project-scoped chapter count before an active narrative thread is marked dormant.）

### `src/shared/narrative-thread-generation-pure.ts`

- 只用于证明已存的图谱效果与其原始过滤下标（原文：Only for proving already stored graph effects with their original filtered indices.）
- 只用于证明已存的图谱效果与其原始过滤下标（原文：Only for proving already stored graph effects with their original filtered indices.）

### `src/shared/narrative-thread.ts`

- `NarrativeThreadAssignment`：resolve：写前延后到第 N 章的历史，延后时回收章已直接改成 N，排期不读它。advance：作者指定第 N 章推进，不动回收章。
- `NarrativeThreadSchedule`：线索相对某一章的排期。注入正文时按正在写的章算，线索页按最大定稿章算。 区间数据不可用（导入或手改写坏）时返回 null，调用方只跳过这一条。
- `ChapterThreadTask`：写第 N 章时到期、逾期或作者指定的线索，开写时冻结进章节信息，作为本章硬任务。 恢复和审稿都读冻结值，开写后作者改计划不影响本轮。
- `chapterThreadPanel`：movedHere 是写这一章时本次会话里延后过的线索（线索 id → 延到哪章）。延后前的回收章只有会话知道， 所以只有它们能撤销；作者在别处改过回收章的不再算。
- `parseChapterThreadTasks`：读回冻结的任务，键序与开写时一致，恢复时逐字比对才能对上。格式不对返回 null。
- `writtenChapterThreadTasks`：写稿运行绑定（RunBinding 的 JSON）在作者输入「draft:chapter-info」里冻结的线索任务。没有记录是空列表，记录写坏返回 null。

### `src/shared/planning-recovery.ts`

- `planningRecoverable`：运行侧页、蓝图页横幅与架构页的大纲提示共用的一条判定：这份规划恢复稿还要不要给作者。 续写已完成、本批已原样在正式大纲里、还缺的章后来都有了正式内容、作者放弃了，都不再给。

### `src/shared/plot-outline-checkpoint.ts`

- `SynopsisCheckpoint`：partial_arch.json 里情节大纲的分批检查点字段。
- `synopsis_result`：情节大纲：已确认覆盖至 synopsis_covered_to 的纯正文（不含批次进度行）。
- `synopsis_incomplete`：上一次生成在本批范围内被中断；synopsis_result 为已完成部分。
- `synopsis_covered_to`：最近一次成功批次的结束章（== totalChapters 时全书大纲完成）。
- `synopsis_range`：当前/上次生成批次的范围；断点续写恢复时沿用。
- `synopsis_db_hash`：上次写入 DB 的大纲全文指纹；用于检测大纲是否被手动编辑（防续批覆盖用户修改）。
- `synopsis_body_hash`：与 synopsis_result 精确绑定；旧检查点缺失时由 DB 逐字等价校验兼容。
- `MIN_SYNOPSIS_PARTIAL_PERSIST_CHARS`：少于该字符数视为无保存价值的零碎输出，不落盘、不提供续写。
- `SYNOPSIS_INCOMPLETE_MARKER_ZH`：落库时追加在未完成大纲末尾的可见标记（帮助用户识别与编辑器提示）。
- `synopsisFactsFingerprint`：轻量确定性指纹：绑定大纲赖以生成的源事实，防止旧检查点被续到新上下文。
- `assertCheckpointDbMirrorCurrent`：续批/恢复前校验 DB 中的大纲是否仍是上次生成写入的内容。用户可能直接在 编辑器手动修改大纲（保存只更新 DB）：此时若按检查点前缀拼接会覆盖用户的 修改，必须 fail-closed 并引导显式重新生成。
- `OutlineProgress`：情节大纲写到了哪里：流程脊、架构页的徽标、页头计数与主按钮、生成对话框的默认勾选共用这一个判定。 写到第几章按主进程开跑时的同一判定（plotOutlineNextChapter 内部即 plotOutlineConfirmedPrefix）：正式大纲能紧接第 k 章续写才算只写到第 k 章。 不用检查点的 synopsis_covered_to：重写中间几章后它记的是本批终章，与正式大纲对不上。检查点只用来认出被打断或正在生成的一批。
- `kind: 'interrupted'`：有一批被打断或正在生成；正式大纲还是开跑前的样子。
- `kind: 'partial'`：正式大纲写到第 coveredTo 章，全书 total 章。
- `kind: 'unresumable'`：正文末尾还带着分批说明，却不能从它接着写：检查点没了，或说明与正文对不上（比如末尾多了换行、手动改过）。
- 只有第 0 章序章：正文再长也还没开始生成。

### `src/shared/plot-outline-contract.ts`

- `rejectedReply`：停下那一章最后一次的回复（自动生成没写成的那份），不在正文里，只在「原始候选」里给作者看和复制；没有回复时为 null。
- `inFormalOutline`：本批生成完的整段内容现在原样在正式大纲里。来源变了以后，正常保存过的一批与正式保存被拒的一批在游标和写回状态上一模一样， 只有看正式大纲才知道作者要不要从本批起始章重新生成；只比章号不够，重写已有的章时旧大纲早就写到了那里。
- `kind: 'stopped'`：source-invalid：开跑时冻结的大纲按现行规则无效（升级前开跑、章节乱序或重复），只能读出与复制，不能续写或写回。
- `confirmedPrefix`：冻结大纲按现行规则无效（cursor 为 stopped/source-invalid）时为 null：没有可续写的前缀。
- `plotOutlineCoverageNote`：分批生成没写满全书时，应用写在大纲末尾的覆盖说明。写入、续批校验与清理旧说明都从这一句出发。
- `COVERAGE_NOTE_LINE`：任意章数的一行覆盖说明，由 COVERAGE_NOTE 生成：改措辞时清理与识别随之更新。
- `PlotOutlineRangeSource`：正式大纲里决定一批范围能否开跑、会替换哪几章的三项事实；主进程 begin 时取自 project_core。
- `PlotOutlineOrderIssue`：章节条目要按章号严格递增：同一章出现两次，或作者调乱了顺序，按位置截取的前缀与尾部会丢章或重复。
- `entry`：第 0 章（序章）也是合法章号
- `plotOutlineSourceInvalidText`：开跑时冻结的大纲来源无效、任务不能续写时给作者的说明；恢复稿入口与「断点续写」共用同一份措辞。
- `next`：开头的第 0 章（序章）是合法前缀；chapterOrderIssue 已保证它只出现一次且在最前。
- `PlotOutlineRangeEffect`：这一批交给主进程会怎样：invalid 为 begin 时 plotOutlineConfirmedPrefix 会拒绝；overwrite 为替换已有的第 from–to 章 （没有按章标题时 whole 为整份替换），其余章节由 renderPlotOutlineRange 原样保留，prologue 为开头有第 0 章序章（同样保留）； continue 为紧接已有章节往后写，after 为 0 即接在序章之后。
- `plotOutlineLastChapter`：已有大纲按章标题写到的最后一章；没有按章标题时为 null。只有第 0 章序章时为 0。
- `plotOutlineNextChapter`：下一批的默认起始章：已有大纲能紧接着往后写时取最后一章的下一章，否则从第 1 章起。
- `stripStaleCoverageNotes`：去掉末尾应用写的覆盖说明（章数不限：大纲改过章数或删过章节后留下的旧说明），可连续多条，说明不会是第一行。 逐行从末尾往前看，不用跨行正则：大量空行时正则回溯按平方增长。
- `withPlotOutlineCoverageNote`：去掉末尾所有应用写的覆盖说明，换成写到第 to 章的那一条；全书已写完时不写。
- `stripStandardTitle`：去掉第一个章节标题之前的那一行标准标题（可能写在作者前言之后、可能是 CRLF 换行）；其余前置文字原样保留。
- `renderPlotOutlineRange`：只替换显式提交的章节范围，保留周围来源文本（原文：Replace only the explicitly committed chapter range; keep the surrounding source text.）
- 已有章节都在第 1 章之前，只能是第 0 章序章：作者原文逐字留在前面、新章接在后面，按续批要求的形式重建标准标题与覆盖说明。 自定义顶层标题与其他前置文字一样算作者原文保留；原有的标准标题行和应用写的旧覆盖说明不再带入。
- `mergedEntryCutAt`：旧大纲里被第 chapter 章从中间切开的合并条目（如「第4–5章」）。
- `plotOutlineRecoveryDraft`：恢复稿正文只放连续写好的章节；停下那章的回复不进正文，见 rejectedReply。
- 来源无效时拼不回正式大纲，只留已生成的章节供复制。
- `plotOutlinePrologue`：开头的第 0 章序章条目（到下一章标题或末尾的覆盖说明为止）；没有序章时为空串。
- `accepted`：从第 1 章起的一批没有已确认前缀，但序章原样保留在最前（renderPlotOutlineRange），模型写第 1 章时要看到它。

### `src/shared/recovery-actions.ts`

- `editorCanContinue`：主进程决定列不列、运行侧页决定按钮能不能点，都按这里判断，两边不会对不上。

## 渲染端其余口径（注释清理 #852 第 4 个 PR，src 其余）

### `src/services/__tests__/architecture-service-status.test.ts`

- executeChapterOutline 提交后 saveNavigation(outline, true) 写下的检查点。

### `src/services/architecture-service.ts`

- `readArchCheckpointWithOutline`：读架构生成的分批检查点 partial_arch.json；没有、读不到或读失败都按没有检查点（undefined）。 大纲恢复稿已不再给作者时，去掉检查点里 synopsis_ 开头的部分，免得各处仍把它当成被打断的一批。 把判定用的那次读取一并交回（未读或读失败为 null），调用方不要再读一次，否则两次读到的判定可能不同。
- `archOutlineSource`：作品核心里情节大纲的范围来源：章数与写作语言以作品核心为准，作品核心读不到时用作品设置。
- 长度 > 50 才算真正已生成，前端可以直接用长度判断
- `checkArchConfirmed`：流程脊的架构四节是否已确认：与架构页徽标同一判定（judgeArchCore），角色名单要结构化名单就绪。

### `src/services/architecture-step-selection.ts`

- `archSectionHasContent`：一节有没有内容：去掉空白后不为空，作者写的短内容也算（要显示出来，生成时会被覆盖）。
- `judgeArchCore`：前提、世界观、情节大纲三节「有内容」与「已确认」的唯一判定，架构页、架构文档页的生成对话框与流程脊共用；角色名单由调用方按名单是否就绪补上。 有内容见 archSectionHasContent。 已确认：有内容，且前提、世界观超过 50 字，情节大纲按分批进度写满全书。
- `ARCH_STEP_NAMES`：架构四节的名字（中、英）。架构页、生成对话框、提交提示与单节文档标签共用这一张；名单页的图形视图叫「关系图谱」，不与名单混名。

## 界面组件口径（注释清理 #852 第 5 个 PR，src/components）

### `src/components/run/__tests__/outline-recovery-guide.test.ts`

- `cells`：已保存 × 写状态 × 续写状态 中主进程真会给出的组合；各格写明作者该做什么。
- 提示叫作者点「继续生成」时它就是主按钮；说不能继续时没有主按钮。

### `src/components/run/run-recovery.ts`

- `OutlineRecoveryGuide`：大纲恢复稿在（已保存 × 写状态 × 续写状态）表里的哪一格，以及这一格给作者的说明和主操作。
- `planningRemainingText`：恢复稿编辑器顶部的待完成范围；只剩一章时与标题一样写「第 6 章」。
- `outlineSourceInvalidNote`：升级前以现行规则判无效的大纲开跑、不能继续的大纲恢复稿：说明是重复章号、乱序还是章号与范围对不上；不是来源无效时为 null，由调用方用通用说明。
- `outlineSourceChangedBlocked`：大纲恢复稿因来源（模型设置、作品设定、提示词模板或写作 Skill）已变而被封锁写回。
- `outlineSourceChangedNote`：来源已变的大纲恢复稿：只能查看或复制；正式大纲还没有这一批时（含最后一章生成完、正式保存被来源检查拒绝） 要从本批起始章重新生成。其余情况为 null。

### `src/components/stage/PlanningRecoveryFrame.tsx`

- `PlanningRecoveryFrame`：大纲与蓝图恢复稿共用的骨架；样式沿用蓝图页的 `.stage-bp*`。

### `src/components/stage/architecture/ArchitectureSection.tsx`

- `CandidateNotice`：候选与续写的提示条：世界观或大纲生成到一半停下时，未完成的候选不写入正式内容，作者可以看、复制或接着写。
- `restart`：来源已变的恢复稿不能写回：主动作是从本批起始章重新生成，打开恢复稿只作查看。
- `OutlineNotice`：大纲的状态提示：被打断、分批生成还有没写到的章，或正文带分批标记而检查点已对不上。

## 主进程口径（注释清理 #852 第 6 个 PR，electron）

### `electron/controllers/db-controller.ts`

- `blueprints`：============================================================ 2. blueprints — 章节蓝图 ============================================================ 失败时已有的蓝图都还在：upsert、delete 各是一条语句，批量写、按范围提交、清空各在一个事务里。

### `electron/repositories/blueprint-repository.ts`

- BlueprintRepository — 章节蓝图 (blueprints 表) 取代旧的 chapter-repository.ts，管理章节的规划元数据。
- `newCharacterCandidates`：候选角色指本蓝图首次引入、之后还将反复出现的重要角色。（原文：Important recurring characters first introduced by this blueprint.）
- `relationshipHints`：新生成的关系不入可编辑蓝图表，范围提交须将它保存到不可变回执以重放角色同步。（原文：Relationship payload from the just-generated blueprint. It is not part of the editable blueprints table; an atomic range commit retains it in the immutable operation receipt so character sync can be replayed.）
- `retainedByFillEmpty`：只出现在回执里：fill-empty 没有改动这一章，提示要往前找真正写入它的回执。
- `characterSyncInput`：重放角色候选同步使用提交时已冻结的生成事实。（原文：Frozen generation facts required to replay character-candidate sync.）
- `characterSyncOperation`：提交后的角色同步工作项须能跨渲染层或应用重启继续执行。（原文：Durable post-commit work item; it survives renderer/app restarts.）
- `committedOperationReceipt`：提交之后作者可以改、可以删这些章的蓝图，所以快照取当前还在的行，不要求范围完整。
- `planningContent`：这两列由定稿写入，不是规划内容。
- 返回判定函数：这一章现在的规划内容是否就是 afterMs 之后某次正式提交写进去的那份。committed_at 只到秒，同一秒不算。
- 被检查的内容和回执不同的章不返回：提示不再代表作者的安排。比的是传入的内容，写章前它可能是未保存的表单。 按 rowid 而不是 committed_at 排序：后者只到秒，且排在回执正文之后的列，排序要读穿整份回执。
- 回读已提交范围只查询操作账本和当前绑定的范围、同步证据，不产生新效果。（原文：Pure read-back of the operation ledger and its currently bound range/sync evidence.）
- 完整逻辑范围只提交一次，并在同一事务内回读验证后返回收据。 fill-empty 在提交事务里重读：此刻已有蓝图的章保持原样，只写还没有蓝图的章。
- 已确认操作重放只读，新增效果必须在写事务内复验冻结来源。（原文：An acknowledged operation is read-only on replay. New effects must revalidate frozen sources inside this same write transaction.）
- 只补当前没有蓝图的章，已有的章不动。补的是提交时记下的那份，角色同步的证据才对得上。
- 待办的角色同步工作须持久化，以便应用重启后续办。（原文：Lists durable post-commit work that can be resumed after an app restart.）

### `electron/repositories/blueprint-suggestion-repository.ts`

- `BlueprintSuggestionRepository`：建议表没有运行号列：suggestion_id 取「运行号:章号」，同一次检查重放时只补缺的行，作者处理过的行不会被改回。

### `electron/repositories/narrative-thread-repository.ts`

- `moveTargetEnd`：延后和撤销改回收章都走这里。onlyFrom 不为 null 时，回收章已不是它（作者改过）就不动。
- 撤销延后时还原 restoreEndChapter；回收章已被作者改成别的章就只删记录。
- 写第 N 章参考的线索：逾期、到期、区间内的必选，区间未到的只在名字命中时选；逾期最久的排最前。状态和事件只算第 N 章之前定稿的章。

### `electron/services/__tests__/main-generation-model-change.test.ts`

- 已接受的第 1 章仍在恢复稿里，不会因为拒绝而丢失。

### `electron/services/__tests__/main-generation-owner.test.ts`

- `saved`：旧版本照当时的规则存下了作者对第 3 章的编辑：回执与正式大纲一起落库，渲染端的快照还停在待确认。

### `electron/services/main-generation-owner.ts`

- `planningSuperseded`：拿不准就列出：多列的一份作者能自己放弃，误藏的一份作者根本不知道还在。 导入原稿的 fill-empty 提交会把原有行原样记账，所以还要求这一章开跑以后确实变过。 大纲只认这次运行的正式写入；升级前写入的没有这一笔，退而看这一批原文是否还在正式大纲里。
- `writeState`：source-invalid 只出现在情节大纲任务上
- `findBlueprintRecovery`：蓝图页挂载时要的那份：最新一个还没写完的章节蓝图恢复稿；只读章节蓝图运行，读不出的跳过，不挡更早的恢复稿。 判定同 planningRecoverable，不可恢复的跳过，找更早的。
