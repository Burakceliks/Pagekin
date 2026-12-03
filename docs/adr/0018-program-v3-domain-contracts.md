# Program v3 的共享契约与分阶段接入

阅读边界：本文的“尚未接入/尚未安装”及依赖 SHA 是 S01 决策时的实现快照，不是当前进度。领域边界继续有效；全部现行适用关系见[Spec 索引](../research/novel-quality-modernization/current-spec-index.md)。原 80 次实验硬帽已由 [ADR 0019](0019-remove-real-call-hard-cap.md)取消，计划分配和逐请求记账保留；下文末尾的历史预算声明不再拥有当前执行上限。

2026-09-24 部分取代：[ADR 0020](0020-legacy-project-copy-import.md) 将旧项目兼容改为新目录完整副本导入；下文 project-storage 的源侧 journal/原地隔离要求不再用于该路径，其余领域与 C17 边界保留。

状态：S01领域类型与纯拒绝检查；尚未接入生产运行。依赖S00 `657ce4aa5f2e13dda4be222e256cd3faaecc9559`，S00测试入口集成 `b90b91961bd301e271f8198280c7494f6534186c`。本ADR扩充0017，不废除定稿/outbox、项目租约、Writing Skill与剧情树边界。新类型不创建数据库、IPC、网络、后台工作或第二事实源。

`generation-contract`只描述根作者动作、Run、物理attempt/reservation与可见Artifact。生产main创建根ID，项目/操作/nonce/冻结输入形成幂等键；子调用与恢复继承根。reserve、dispatch-marked必须分别先持久再执行；unknown不释放，不自动重发；用量缺失按预留，实耗超估如实保留且停止后续。产品token/时间根账由S05/S07在同一事务实现，纯检查函数自身没有并发或持久保证。provider reasoning included/separate/unknown明确列出，未能约束总开销不得自动链式重试。

`source-ref`的span为UTF-16 code unit，hash为未改写UTF-8字节。原稿不做Unicode/换行规范化。候选必须保存且为当前draft，只能作者选择或本批直接前驱；partial/recovery/conflict/stale/replaced不得自动供上下文。ContextSnapshot只引用现有事实，不建可写事实库。C02快照检查校验原文hash、epoch/attempt/root、CAS revision和前缀；异步hash检查仅作写前预检，S05仍须在实际提交事务内重查epoch/revision并以持久收据ack，不能把预检通过当已保存。

`character-identity`复用现有CharacterStateFieldProvenance、CharacterStateTextField与FinalizedSourceIdentity；稳定characterId新增为接入DTO，尚未替换生产name-only引用。scope精确别名候选只能得到resolved/ambiguous/unresolved，不用相似度或first-match。C16纯决策必须由S09B在现有同步事务内，重新读取字段revision/hash/provenance、项目epoch与权威定稿，并重新计算提交值hash后调用；传入自报hash不是授权。derived缺sourceOrder或顺序不可信必须source-conflict；旧章迟到、同章旧版本、并发作者编辑拒绝，空legacy字段可非冲突转derived，author/非空legacy保全并提议。拒绝去重只限角色/字段/源hash/值hash。函数不分配ID、不自动批准，不新增提取请求。

`review-cycle`区分生成、合并、resolved/unknown/unresolved/author-waived。finding锚点绑定sourceHash、合法UTF16 span、occurrence、excerptHash、类别、稳定目标；实际唯一定位与excerpt回读归S11。no-op或无关hunk维持unresolved；复核必须绑定合并稿和finding集合，最多一次。纯函数消费主进程已核验的证据，不能接受模型自行宣称uniqueAnchor/authorWaived为作者授权。

`project-storage`固定M00–M05业务ID，数字版本只由唯一migration registry拥有。journal留在项目 `.ai-novel-migration/journal.json`，不随`.vela`隔离移动。全局legacy source/canonical target/userData分离，main先完成全局迁移和skin读取发mainReady，F01再hydrate renderer appearance。renderer单writer只持久shellPreference、颜色/字体/缩放；main SkinService独占背景。发布默认不是作者偏好，也不虚构跨进程原子快照。路径证明必须由main进行真实realpath/能力/reparse验证；本类型没有文件授权能力。

C17只转移可读authority，不转移执行权限。B01新projectId/epoch，领域ID、作者原文、权威定稿及有来源的derived保留；TransferReadableAuthority须源当前唯一且恢复文本hash相符，derived不升author。旧候选、outbox/import运行、未知dispatch都是nonReplayable历史，启动不得重放或释放旧预算。新ContextSnapshot重建，显式采用另走新lineage/root。排除秘密/机器路径的旧收据只能带redactedProjection及其hash，不能夹带原秘密digest；这里没有通用序列化器或允许任意字段的生产归档器，B01消费签署allowlist。

迁移数值与安装状态、portable字段签署参见S01 migration owner交付。M00–M05尚未安装的业务迁移不可用占位函数前进版本。schema verified不等于已fence或开放业务；未知高版本、未知来源fingerprint/字段、未证明平台flush/rename时拒绝。Windows/macOS物理持久与旧版重开仍归S04/S14C实测。

接线请求与唯一owner见[模块登记](0018-module-ownership.md)。本片通过只证明类型可编译和合成拒绝路径，生产持久/真实模型/桌面/升级/完整项目恢复均未获资格；原80次实验帽及post-UI预留保持S00协议。

## 主进程口径（注释清理 #852 第 6 个 PR，electron）

### `electron/migrations/__tests__/runner.test.ts`

- `migrationRegistry`：夹具刻意使用空注册表，生产必须使用已安装的桌面迁移表。（原文：Deliberately empty fixture registry; production uses getDesktopMigrationRegistry().）
- 测试签名固定在历史 M00 结构，不能随当前桌面迁移版本变化。（原文：This signature is deliberately the frozen M00 domain, not the latest installed lane.）

### `electron/migrations/desktop-registry.ts`

- `getDesktopMigrationRegistry`：桌面迁移目录只从空内存库和受控 DDL 生成，未覆盖的历史结构须单独验证。（原文：Single installed desktop lane. Its source catalog is generated solely from the checked-in baseline DDL in an empty in-memory DB, never from author files. S04 recognizes the current baseline with/without the two legacy lazy tables. Historical binaries and other schema variants require their own qualification.）

### `electron/migrations/m00-baseline.ts`

- `createM00Migration`：M00 只占业务迁移位置，DDL 由中央数据库模块统一提供。（原文：Central database owner supplies the single baseline schema implementation. This slice owns only the M00 business slot, never a second copy of its DDL.）

### `electron/migrations/m01-generation-runs.ts`

- `M01_GENERATION_SQL`：M01 仅经桌面注册表安装，仓储不得执行建表语句。（原文：M01 is installed only by the desktop registry; repositories never execute DDL.）

### `electron/migrations/registry.ts`

- `MIGRATION_LANE`：桌面迁移版本 0 表示未编号的旧库，不能视为已知结构。（原文：The desktop-only schema lane. Version 0 is unversioned legacy, not a known schema.）
- `SchemaReader`：适配器只收已授权的独占暂存库，只读方法不得建文件、取租约、隔离会话或调用仓储。（原文：This adapter is supplied for an already authorized, exclusive staging DB by S04. Read methods must not create files, take leases, fence sessions or run repositories.）
- 迁移步骤的业务变更及 user_version 必须在同一事务提交或回滚。（原文：All changes, including PRAGMA user_version, commit together or roll back on throw.）
- `verify`：领域校验只读，失败须回滚该步改动和版本。（原文：Read-only domain invariants; failure rolls back this step and its version.）
- `fingerprint`：结构指纹不得包含用户数据、路径、密钥引用或凭据哈希。（原文：Safe structural digest only, never user data, paths, secretRef or credential hashes.）
- `createMigrationRegistry`：业务步骤和已验证结构只能由中央集成入口注册。（原文：Only the central integration owner installs the business functions and proven schemas.）
- 桌面生产步骤统一在 desktop-registry 安装，空测试表复用工厂且不能形成第二条运行路径。（原文：Installed business steps live exclusively in desktop-registry.ts. Tests can construct an empty registry with the same factory without a second runtime lane.）

### `electron/migrations/runner.ts`

- `probeSchema`：结构探测只读，已知版本号本身不能授权写入。（原文：Read-only probe. A familiar version number alone never authorizes writes.）
- 仅 runner 可推进 user_version，业务步骤不能跳过版本。（原文：The runner alone owns version advancement; business functions cannot skip the lane.）

### `electron/repositories/review-cycle-repository.ts`

- 恢复会换新 projectId，以此认出恢复前的循环（ADR-0018 C17）。

### `electron/services/portable-current-authority.ts`

- `readPortableCurrentAuthority`：转移凭据只证明可读回执身份，不转移源正文或原运行的执行权限。（原文：Returns only receipt identity; it never grants old execution authority or source prose.）

### `electron/services/portable-project-assets.ts`

- `createPortableProjectAssetProvider`：生产资产提供方按规范原件白名单及严格文本投影选择导出内容。（原文：Production provider for the canonical raw allowlist plus a strict canonical-text projection.）

### `electron/services/portable-project-format.ts`

- `getPortableFieldPolicy`：未知字段必须拒绝，调用方按登记的校验器和消费者处理，不能透传不透明 JSON。（原文：Unknown fields fail closed. Callers must obey the returned validator/consumer instead of copying opaque JSON.）

### `electron/services/portable-runtime-freeze.ts`

- `readPortableRuntimeFreeze`：项目边界读取便携冻结标记，缺少标记表示普通项目。（原文：Reads the portable history sidecar at the project trust boundary. No marker means a normal project.）

### `electron/services/project-archive-service.ts`

- `sanitizePortableDatabase`：Shared C17 copy-only history projection. Call only on an isolated target staging DB. omitReviewCycles：导出时验不过的审修循环。按根处理，与审修循环的校验同一单位：这些循环所在的根下的全部循环，投影前连同意见与合并快照从副本里删掉； 最后的校验仍从严，证明存档里没有坏循环。删掉以后根仍过不了投影，就带着这个根的定位报 MIGRATION_VERIFICATION_FAILED（指不出章节时定位不带章节）；其他失败原样抛出。 返回的 omittedReviewCycles 每个删掉的根一项，一根下有多条循环时不带章节。 verifiedSchema：调用方已对字节相同的库跑过 assertPortableExportSource 时传它的结果，这里不再重验。

### `electron/services/sqlite-project-migration.ts`

- `upgradeProjectSqlite`：规范库升级先验证清单并排除业务写者，探测不打开源库，迁移事务由唯一通道管理。（原文：Canonical-only upgrade seam. Caller validates its manifest and excludes business writers first. Probe never opens the source; the single lane owns the transaction.）

### `electron/vector-store.ts`

- `parsePortableKnowledgeSnapshot`：便携知识库只接受不可执行的文本投影，拒收路径、向量及嵌入身份。（原文：Strict non-executable projection: paths, vectors and embedding identities are not accepted.）
