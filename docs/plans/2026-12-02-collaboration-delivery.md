# Cabinet 协作交付实施计划（2026-12-02）

> 基线 [97ca256](https://github.com/hhongwen/cabinet/commit/97ca256b53b95ab014e5e919c7290505b8629f85)。2026-12-03 追加：1B-0～2B 已实现；P0/P1 修复、安装版 DMG 真实闭环、中途重启 unknown 后继续、手工 CLI 基线与固定自动送审均已记录（第 29～33 节）。固定自动送审的真实端到端复跑已通过；真实业务事务验收与 Paperclip 对照仍阻塞（第 26、28 节）。1A 已验收。
> 上游：[ROADMAP](../../ROADMAP.md)、[协作与审理架构](../architecture/collaboration-governance.md)、[Session 协作规划](../session-collaboration.md)。缺陷：[ISSUES](../../task-inbox/ISSUES.md#协作审理前置问题2026-12-02)。
> 实施原则：一次一条可验收纵向切片；先补安全/一致性缺口，再用真实协作证明价值。下文「已实现」均指工作区实现 + 本地/隔离测试，不等于真实业务验收或已发布。

## 1. 当前基线与目标

| 已有 | 证据 | 不代表 |
|---|---|---|
| 任务收件、关系、看板与表格 | core/storage/board | 真实业务验收已完成 |
| OpenCode Session / Turn、停止及重启核对 | agent/opencode-agent、1A 验收 | 真实模型全路径已在本轮复跑 |
| 需求查证、独立只读快照、v11 verifications | verification/readonly-*、11-30 验收 | 生产配置只读权限与全量脱敏已验收 |
| Electron、双平台安装冒烟、D1A、Playwright | 桌面规划与契约 | 所有退出/断电/通知、签名均验收 |

历史记录：11-30 报告 npm test 全绿、E2E 19/19、只读真实负向测试 59/59；v12 本轮已复跑（见第 13 节）。当前已有 OpenCode 与 Codex 两个持久执行 Adapter，真实接力见第 20、27 节；未做真实业务验收与 Paperclip 对照。

## 2. 依赖与优先级

```mermaid
flowchart TD
    A["1A 已验收"] --> B["1B-0 查证已有 PoC"]
    B --> B0["1B-0 补门禁：授权 / 版本 / 核验 / 生命周期"]
    B0 --> B1["1B-1 证据与版本化共识"]
    B1 --> B2["1B-2 角色协议 / 预览 / 协作动态"]
    B2 --> C1["1C-1 Codex 与双向交接"]
    C1 --> C2["1C-2 决策卡 / 原会话续办"]
    D["D1B：停止、持久化、恢复、去重"] --> B0
    D --> C1
    C2 --> V["真实闭环 + Paperclip 对照"]
    V --> E["2A 有限受控审理"]
    E --> F["2B 全局待决策与接管"]
    F -.-> X["3 远期自适应协作"]
    T["D2.0 回归基线"] -.-> B1
    T -.-> C2
```

D1B 是横向依赖，按产品切片联合验收，不是另起一条大重构。D2 仅按新增模块需要拆分，D3 正式分发后置。P0 门禁不意味着所有存量 UI 缺陷必须先清零。

## 3. 1B-0：查证门禁（本地已实现，实施记录见第 13 节）

| ID | 任务 | 主要落点 | 完成条件 |
|---|---|---|---|
| V0-1 | 显式授权、模型及目录范围 | projects/settings、verification、server、UI | 旧项目自动查证默认关闭；手动/自动均核权；撤销后不启动新运行；无权不回退通用模式 |
| V0-2 | 双版本与并发失效 | verification/core/storage/brief | 需求和快照指纹匹配才复用；V1 晚返回不污染 V2；dirty、附件替换、正式补充和授权变更可失效 |
| V0-3 | 引用与执行核验 | readonly-analysis/verification/evidence | 检查终态和真实引用；伪路径/错行/退出失败/截断不标成功；保留必要摘录与原始事件 |
| V0-4 | 停止、清理、恢复 | runtime/server/verification/readonly-analysis | 取消排队、停止在途、等待落盘后关 DB；重启待核对/安全重试，不出现孤儿进程或无出处结果 |
| V0-5 | 开工判断与问题展示 | core/brief/board | 区分初判和已确认目标；未决业务取舍标阻塞，不因模型随意改用户决定；人工跳过留依据 |

实现前复核 [ISSUES] 中 CG-01～05。测试以隔离仓库为先，不能将生产目录、密钥、生产数据作为测试输入。针对现有只读边界补内容风险与文件范围检查，不能承诺通用内容脱敏或 OS 沙箱。所有老库升级保留数据及原始 Brief。

## 4. 1B-1：共享共识与证据

- [x] E1：最小 Artifact 模型，支持原始事件、Diff、测试日志、查证引用（Verification 来源或 Turn 来源二选一）；保存哈希、来源、核验状态及必要内容。
- [x] E2：版本化 TaskContext，保存目标、已确认约束、当前进展、证据、冲突和未决项。新版本采用 CAS；建议与共识分开；老版 Brief 来源未知时不强制迁移为已确认。
- [x] E3：Turn 结束后自动整理摘要，保留原始结果，摘要失败可重试；保存真实 prompt/材料版本及来源，后续发送按最新有效 Context。
- [x] E4：备份、归档、删除和证据保留契约。数据库与必要证据文件可一致恢复；敏感资料最小化，备份不外传。

验收：同一个带测试的小变更可以从摘要追溯到指定 Diff、测试命令/退出码/日志及原 Turn。查证结果也可独立追溯。故意改变工作区或需求后，旧证据不冒充当前证据。摘要服务失败不丢结果。无证据不得显示已验证。

## 5. 1B-2：协作协议、材料预览与动态

- [x] C0：定义 v1 结构化协作意图，校验 outcome、引用和来源，未知/解析失败不触发执行。
- [x] C1：最小 Agent 能力登记与角色 Prompt 版本，区分 Model、Role、Capability、Permission。用户配置角色偏好，暂不做自动评分。
- [x] C2：需求审阅材料先用已有 OpenCode 手动会话验证；明确审阅权限，无法保证只读时不标只读。之后复用同一 builder 生成开发、变更审阅、测试材料。
- [x] C3：协作动态：当前处理者、阻塞、下一步；来源、摘要、证据和状态按时间展开。预览内容与实际发送哈希一致。
- [x] C4：用未参与的 Session 只读取当前 Context 与角色交接预览，复述目标、现状、验收、证据和待决问题，与人工 ground truth 核对。

阶段 1B 不自动跨会话发送。当前 UI/HTTP 手动发送入口复用材料生成规则，不另做通用聊天平台。

## 6. 1C-1：跨工具双向接力

- [x] H1：Codex 持久 Adapter：确认创建/绑定、原 thread resume、JSONL、退出状态、工作目录、中止和导出/核对能力；未知能力显式标注。CLI 参数以本机真实版本复验，不根据历史示例盲用。
- [x] H2：Handoff 固定材料、版本、接收 Session、幂等键、状态和回执。用户选接收方确认发送。实际送出必要材料，而非只传 Session ID。
- [x] H3：A（OpenCode）开发 → B（Codex）审阅 → 原 A 修订。原 A 外部 ID 不变。审阅针对指定变更版本并使用已验证的只读路径；测试执行和开发写入遵循授权。
- [x] H4：投递 crash windows：保存前、保存后未发送、发送后未落回执、回执后 Turn 未完成。unknown 不盲目重发；只有确认未送达或 Adapter 可安全去重才重试。
- [x] H5：D1B 联合验收：关窗再开、Runtime 异常退出、重启、外部 Session 不可用、目录变化、授权撤销、休眠/模拟断电按首条流程实际风险覆盖。

验收：真实小任务零人工复制粘贴；原会话 ID 保留；双方材料与状态可追溯；重复点击不会在本地重复创建同一意图，外部不确定时不宣称 exactly-once。

## 7. 1C-2：人工决策闭环

- [x] D1：任务内决策卡：问题、选项、影响、出处、建议、目标 Session、所依据的需求/证据/授权版本。
- [x] D2：确认/补证/暂缓/取消/过期生命周期；确认与 Context 更新原子或可恢复；旧卡不允许继续，已确认历史不改写。
- [x] D3：用户点击继续后生成 Handoff，回到等待决定的原 Session；独立展示已决定、待发送、已送达、执行状态。
- [x] D4：重复提交、刷新、重启、授权撤销、材料变化和失败场景均有测试；手动继续前重新核权。

验收：一件真实业务取舍由人做决定，Cabinet 传递并保留决定依据，用户不用复制原始对话。

## 8. 真实产品验收与竞争对照

候选案例：11-30 已查证的诺华凌晨通知频率优化。若该需求已完成或无法取得适当授权，则改选同等规模、带回归测试、需要两个 Agent 的本地任务；不为验收修改真实生产配置。明确生产配置/实际通知量未知，以下是验收路径而非已执行步骤。

```mermaid
flowchart LR
    V["查证现有扫描与投递"] --> D["人工确定静默窗口/例外"]
    D --> A["OpenCode 在授权隔离工作区实现"]
    A --> E["采集 Diff/测试"]
    E --> B["Codex 审阅"]
    B --> A2["原 OpenCode 修订"]
    A2 --> F["验收材料 / 剩余风险"]
```

| 指标 | 记录要求 |
|---|---|
| 人工复制/转发 | 目标 0；区分复制与点击批准 |
| 人工介入 | 次数、原因、必要性；不以减少必要审批为目标 |
| 原会话连续性 | 开发外部 ID 前后相同 |
| 证据追溯 | 需求、材料、Diff、测试、审阅、决定可逐级回查 |
| 配置与耗时 | 首次配置时间、处理总耗时、模型可观察成本；未知标未知 |
| 恢复 | 中断后的结果、是否重复、人工核对成本 |
| 质量 | 回归测试与审阅结论、返工及未覆盖项 |

使用同一事务与等价授权、相同 Agent/模型尽量对照 Paperclip；分别记录上述指标、用户操作和维护成本。数据不足不宣称优越。现成产品若已解决同一路径且成本相近，缩小自研范围。至少完成一条真实闭环并在日常重复出现后才进入阶段 2。

## 9. 2A：最小受控审理（本地已实现；真实场景验收待完成）

- [x] G1：确定性规则先拦截，后核对 AI 建议：授权、版本、证据、验收、时间/轮数/并发/成本上限、暂停。
- [x] G2：直接委派或固定 开发 → 只读审阅 → 最多一次自动退回 → 复审。不能通过时上报；不自动扩范围、不自动操作生产。
- [x] G3：结案记录：固定验收目标、证据、审理结果及授权依据。未授权自动结案则待人工验收。
- [x] G4：至少验收一条可自主结案、一条需人工决定的事务，覆盖权限撤销、失败和暂停/接管。不把超时或 Agent 自述当成功。

## 10. 2B：全局待决策（本地已实现并验收）

- [x] 全局聚合原任务 Decision，不复制另一套业务记录；仅必要事项提醒，去重并显示来源、依据和下一步。
- [x] 接管/暂停/恢复：用户决定后按授权继续，原 Session 及投递可核对。
- [x] 记录必要上报、误报、漏报、返工、结案质量和可观察成本，依据实际结果调整规则。

## 11. 阶段 3（研究，非排期）

动态能力匹配、并行协商、交叉验证、Agent 主动请求接口、经验和成本优化。先证实需求再设计数据结构，避免提前实现通用编排、企业多用户或项目知识库。

## 12. 开发与交付门禁

| 门禁 | 预期验证 |
|---|---|
| 迁移 | 空库与 v11 老库升级、失败回滚、数据和证据保留 |
| 权限 | 无授权/超范围/模型不允许/授权撤销均拒绝，隔离负向测试 |
| 版本 | 需求变更、dirty 变更、附件变化、旧回包、重复点击、失效卡 |
| 证据 | 假路径/错引、缺退出终态、测试失败、文件删除与恢复 |
| 协议 | 无效 JSON、未知版本、非法引用、跨任务/越权建议，不自动执行 |
| Runtime | 排队与在途关闭、DB/文件落盘、外部回执未知、原 ID 恢复 |
| UI | 协作动态/决策卡、实际材料预览、状态不误导、原回归基线 |
| 真实验收 | 人工 ground truth、真实 Adapter 和隔离工作区、无人工转发 |

每个切片先设计边界与失败测试，再实现，再运行 npm test、相关真实负向测试和 npm run test:e2e；对桌面运行路径补打包冒烟。不能用假 Adapter 的测试代替真实 CLI 验收。修改共享文件应串行协调；禁止同一阶段顺手重写前端。完成后在本计划、ROADMAP、ISSUES 和相关契约登记提交、测试命令、环境、证据及未覆盖场景。

## 13. 1B-0 门禁实现记录（2026-12-02，待评审）

本轮在工作区完成 1B-0 的 V0-1～V0-5，未提交、未发布；计划中的勾选状态不改，等 implementation-review 后再登记。

| 项 | 落点 | 已完成行为 |
|---|---|---|
| V0-1 | `storage` v12、`core`、`verification`、`server`、项目设置 UI | 旧项目 `verify_enabled=0`；开启后授权目录/模型/授权时间记入项目；目录必须是源目录子集；自动与手动都核授权；撤销后拒绝新运行；未授权手动返回 403；不再回退通用执行 |
| V0-2 | `verification`、`readonly-workspace`、`server` | 需求 hash 含附件内容；快照 manifest hash + `sourceVersionHash` 双版本；同需求/快照/授权才复用；dirty、附件替换、授权变更使旧结果失效；晚返回标 `superseded`；Brief 只消费当前有效结果，过期自动稿刷新、手改稿保留 |
| V0-3 | `readonly-analysis`、`verification` | 事实 path/行号/quote 逐条核验；假路径、越界、错行、错原文移入未核实；CLI 非零/缺终态/截断不标成功；原始事件、原文、执行摘要保留；快照清理前完成核验 |
| V0-4 | `verification`、`runtime` | 查证队列支持 stop/close；排队取消、在途 abort 后等落盘；`runtime.stop` 先关闭查证队列再关 Agent/DB；重启未完成收 failed，可安全重试；不出现孤儿运行记录 |
| V0-5 | `core`、`server`、`board` | `dev_ready_source/dev_ready_at` 区分初判与用户确认；未决业务取舍标 `verify_blocked`；只有用户 `proceed/blocked/skip` 决定改开工状态并留依据；查证区显示阻塞提示与决定按钮 |

验证（工作区）：

- `npm test`：SQLite 449/449、Agent 94/94、HTTP 59/59、解析 86/86、锁 15/15、事件 8/8、Runtime 11/11、auth 14/14、只读 49/49、查证 92/92，全绿；样式检查通过。
- `npm run test:e2e`：23/23，新增项目授权开关、未决取舍决定、未授权提示、项目编辑器 modal 修复回归。
- `CABINET_READONLY_LIVE=1 node task-inbox/test-readonly.mjs`：59/59；真实只读 Agent 仍拒绝密钥、写入、shell、外部路径，源仓库无新增文件。
- v12 真实样本（隔离数据目录）：诺华凌晨通知需求 `done`，execution `exit=0/stop`，6 条事实全部 path+line+quote 核验通过，0 条引用被拒；4 条建议、4 个待确认、7 项未核实。
- v11→v12 迁移在旧库副本上覆盖：项目授权、任务开工来源、查证版本/执行/决定列均补回，旧项目默认关闭。

未覆盖/待评审：

- 未做真实生产目录、生产配置、生产数据输入；真实样本使用隔离数据目录和只读快照。
- 未提交、未推送；未构建安装版。
- `verify_blocked` 目前是任务上的派生冗余值；需求再次变化时旧阻塞标记不会自动清除，需在 1B-1/评审中决定失效策略。
- V0-3 只核验引用存在与原文，不承诺业务正确；内容级密钥检测仍未实现，沿用路径黑名单边界。

## 14. 1B-1 E1/E2 实现记录（2026-12-02，待评审）

本轮继续完成 1B-1 的最小证据与共识，不提前做 E3 自动摘要和 E4 备份/归档契约。

| 项 | 落点 | 已完成行为 |
|---|---|---|
| E1 Artifact | `storage` v13、`core`、`server`、`board` | 新增 `artifacts`：来源二选一 Turn/Verification、kind、相对 dataDir 路径、sha256、bytes、media_type、check_state/note；Turn 结束自动登记原始事件，查证结束登记查证事件；路径越界拒绝；API 列表与按 id 读取 |
| E2 TaskContext | `storage` v13、`core`、`server`、`board` | 新增 `task_context`：版本只追加、旧版本不改写；`expectedVersion` CAS，冲突返回 409；保存目标/结构化字段/来源/需求 hash；抽屉显示当前共识、版本、来源并提供保存 |
| E3 摘要 | — | 未实现；Turn 结束尚无自动摘要服务 |
| E4 备份/归档契约 | — | 未实现；Artifact 文件随任务删除/备份的完整规则待补 |

验证：

- `npm test`：SQLite 463/463、Agent 94/94、HTTP 70/70、解析 86/86、锁 15/15、事件 8/8、Runtime 11/11、auth 14/14、只读 49/49、查证 92/92；样式检查通过。
- `npm run test:e2e`：24/24，新增证据列表/共识保存回归。
- 未提交、未推送；未构建安装版。

## 15. 1B-1 E3 实现记录（2026-12-02，待评审）

| 项 | 落点 | 已完成行为 |
|---|---|---|
| Turn 自动摘要 | `storage` v14、`core.setTurnSummary`、`summary.mjs`、`server.start` | Turn 终态事件触发摘要；四段：做了什么 / 验证了什么 / 风险与未决 / 下一步；只依据本轮结果与当前共识，Agent 自述不自动算验证；失败落 failed 并保留原始结果，`POST /api/turns/:id/summary` 可强制重试；同一轮并发只调用一次 |
| 摘要展示 | `board.html` | Agent 会话区显示最近一轮摘要；失败显示原因与「重试摘要」；运行中只显示整理中 |
| TaskContext 注入 | `storage` v14 `agent_sessions.context_version`、`agent.mjs`、`core.markContextSeeded` | 首轮带完整任务背景和当前共识；后续共识版本变化时只追加「当前共识更新 vN」；记录已发送版本，避免每轮重复灌入 |
| 恢复 | `core.recoverOpenTurns` | 重启时 running/pending 摘要标 failed，原始 Turn 保留，可重试 |

验证：

- `npm test`：SQLite 471/471、Agent 98/98、HTTP 74/74、解析 86/86、锁 15/15、事件 8/8、Runtime 13/13、auth 14/14、只读 49/49、查证 92/92、摘要 14/14；样式检查通过。
- `npm run test:e2e`：24/24。
- 真实摘要样本（隔离数据目录）：状态 `done`，模型 `group/auto-deepseek-v4-1-flash`；四段摘要正确指出「npm test 与 a.py 可能不匹配、没有 diff/日志，改动本身未验证」，没有把 Agent 自述写成已验证。
- 未提交、未推送；未构建安装版。
- E4 证据备份/归档/删除契约仍未实现。

## 16. 1B-1 E4 实现记录（2026-12-02，待评审）

| 项 | 落点 | 已完成行为 |
|---|---|---|
| 本地证据包 | `core.backupBundle`、`backup.mjs`、`cli.mjs` | `tasks.db + data/<artifact path> + manifest.json`；manifest 记录 schema、DB hash/大小、每个 evidence hash/大小，标记 `privacy: local-only`；目标目录非空拒绝；Artifact 缺失或 hash 与库不一致拒绝生成 |
| 一致恢复 | `backup.mjs restoreBundle` | 恢复前逐项校验 DB 和证据 hash/大小；路径越界拒绝；默认不覆盖已有 `tasks.db`，`force` 才覆盖；可恢复到新 dataDir 并重新打开验证任务/归档/证据 |
| 归档 | `core` | 归档只改 `archived_at`，不删除 Artifact 行或文件；备份包含归档任务及其证据 |
| 任务删除 | `core.remove` | 删除任务时清 Artifact 文件和空目录，避免库删了文件还留着；证据行随任务 CASCADE |
| 会话删除 | `core.deleteSession` | 删除会话时清该会话 Turn 的 Artifact 行与文件，避免悬空证据 |
| 敏感材料 | manifest / CLI | 只写本地目录，不发起网络；不承诺内容脱敏；证据包需要按敏感材料保管 |

验证：

- `npm test`：SQLite 471/471、Agent 98/98、HTTP 74/74、解析 86/86、锁 15/15、事件 8/8、Runtime 13/13、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 **20/20**；样式检查通过。
- `npm run test:e2e`：24/24。
- 备份测试覆盖：归档不删证据、manifest local-only、篡改证据拒绝恢复、完整恢复任务/归档/证据、删任务清文件、删会话清证据。
- CLI：`backup-bundle [目录]`、`restore-bundle <目录> [--force]`（恢复前要求退出服务并拿数据锁）。
- 未提交、未推送；未构建安装版。

## 17. 1B-2 C0/C2/C3 实现记录（2026-12-02，待评审）

本轮开始 1B-2，先完成协议、角色材料预览和协作动态；1B-2 仍不自动跨会话发送。

| 项 | 落点 | 已完成行为 |
|---|---|---|
| C0 v1 协议 | `collaboration.mjs`、`storage` v15、`server.start` | 解析 `protocol_version=1`、outcome、summary、artifact_refs、unresolved、next_action；未知版本→unknown，字段/角色/跨任务引用非法→invalid，无协议→absent；Turn 结束自动记录，仅保存不执行 |
| C2 材料预览 | `collaboration.buildMaterialPreview`、`core.material_previews`、server/board | 按 plan/dev/review/test 生成目标、当前共识、当前有效查证、最近 Turn、证据引用和角色职责；正文+refs 一起 hash；只预览、不入队发送 |
| C3 协作动态 | `buildCollaborationTimeline`、server/board | 聚合事务、查证、Context、Artifact、Turn、意图、材料预览，按时间倒序；抽屉显示「协作动态」 |
| C1 能力登记 | — | 已有角色 Prompt 文本，但没有完整 Adapter 能力登记/角色模板版本配置 |
| C4 陌生 Session 复述验收 | — | 未做；需要真实未参与 Session 与人工 ground truth |

验证：

- `npm test`：SQLite **478/478**、Agent 98/98、HTTP **82/82**、解析 86/86、锁 15/15、事件 8/8、Runtime **15/15**、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 **29/29**；样式检查通过。
- `npm run test:e2e`：24/24。
- v15 迁移覆盖协作意图、材料预览表；协议自动记录在 Runtime 测试中验证。
- 未提交、未推送；未构建安装版。

## 18. 1B-2 C1/C4 实现记录（2026-12-02，待评审）

| 项 | 落点 | 已完成行为 |
|---|---|---|
| C1 能力登记 | `storage` v16 `agent_capabilities`、`opencode-agent.capabilityInfo`、`agent.listCapabilities`、`server.start`、`/api/capabilities` | 启动与手动探测登记 adapter/version/available/actions/权限/隔离/成本可观测性；OpenCode 实测版本 `opencode v2.3.0`；不可用或未知能力显式保留 |
| C1 角色模板 | `storage` v16 `role_prompts`、`core`、`/api/roles`、设置 UI | 五个角色默认 v1；保存追加新版本，旧版本保留；材料预览使用最新版本并把 `role_prompt_version` 写进 refs/hash |
| C4 复述验收 | `recall.mjs`、`validate-recall.mjs` | 用未参与的只读 Session 读取固定材料，输出 goal/status/acceptance/evidence/unresolved；提供自动覆盖提示，不把精确串匹配冒充语义通过 |
| C4 真实运行 | 任务 `t_mx2mf9q95qynw`、角色 review | material hash `0d7174…`；独立会话 exit 0，正确复述目标、材料未说明进展、缺少正式验收和关键待决项；自动 exact-score 只作提示，人工对照通过 |

验证：

- `npm test`：SQLite **488/488**、Agent 98/98、HTTP **92/92**、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 **34/34**；样式检查通过。
- `npm run test:e2e`：**25/25**。
- 设置 E2E：角色 Prompt 保存 v2、能力登记显示、材料使用最新版本。
- 未提交、未推送；未构建安装版。

1B-2 的 C0/C1/C2/C3/C4 已具备代码与证据；下一步进入 1C（Codex 持久 Adapter、Handoff、原会话续办）。

## 19. 1C-1 H1/H2 实现记录（2026-12-02，待评审）

| 项 | 落点 | 已完成行为 |
|---|---|---|
| H1 Codex Adapter | `codex-agent.mjs`、`agent.mjs`、能力登记 | 本机实测 `codex-cli 0.171.0-alpha.13.2`；支持新 `codex exec --json`、`resume <thread_id>`、`-s read-only`、`-C`、stdin prompt、JSONL、中止；thread_id 从 `thread.started` 取得，首轮后绑定；无 export 能力显式 unknown |
| H1 权限 | `codex-agent.mjs` | review/read_only 默认 `-s read-only`；不传 `--dangerously-bypass-approvals-and-sandbox`；能力登记注明 Codex sandbox 不等于 Cabinet 的只读证明 |
| H2 Handoff | `storage` v17 `handoffs`、`core`、`server`、`board` | 固定 role/material hash/body/refs/target Session；`idempotency_key` 重复点击返回同一条；状态 created/sending/delivered/failed/unknown；保存 external_ref/receipt/turn 状态；材料使用实际发送正文，raw 发送不追加任务上下文 |
| H2 UI | `board.html` | 材料预览后显示审阅 Session 选择与「发送固定材料」；选中 Codex/OpenCode review Session 后手动确认发送 |
| H3/H4/H5 | — | 已完成，证据见第 20～22、27 节（真实闭环、崩溃窗口/不确定投递、D1B 联合验收） |

验证：

- `npm test`：SQLite **495/495**、Agent 98/98、HTTP **99/99**、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 34/34、Codex **13/13**；样式检查通过。
- `npm run test:e2e`：25/25。
- 真实 Codex CLI 探针：按 Adapter 实际参数用 stdin `-` 新建会话，返回 `thread.started` UUID；再用 `resume <uuid> -` 复用同一 thread，两次均 exit 0；适配器测试用假 CLI 验证新/resume、只读参数、stdin 和 JSONL。
- Handoff HTTP 测试：202、material hash、delivered、回执、重复点击同一条。
- v17 迁移与幂等键测试通过。
- 未提交、未推送；未构建安装版。

下一步：真实 OpenCode 开发 → Codex 审阅 → 原 OpenCode 续办（H3），再补 H4 crash windows。

## 20. 1C-1 H3 真实闭环记录（2026-12-02，待评审）

真实脚本：`node task-inbox/test-h3-real.mjs`（会调用本机 OpenCode 与 Codex，只在临时隔离 git 仓库/临时数据目录运行，不在 npm test 默认项）。

流程：

1. OpenCode dev Session 修复临时仓库 `calc.js` 的 `add`，`node test.js` 通过。
2. Cabinet 采集 Turn 原始事件 + Git Diff Artifact。
3. 生成 review 材料（含当前共识、证据和 Diff 摘录），通过 H2 Handoff 发给 Codex review Session；Codex 使用 `-s read-only`。
4. 审阅完成后通过 Handoff 把固定审阅材料发回**原 OpenCode dev Session**；原 Session 新建 Turn，没有换外部 ID。
5. 再次运行 `node test.js`，通过。

实测结果：

- `DEV_EXTERNAL_BEFORE = ses_mx5r5kgrwts2rp`
- `DEV_EXTERNAL_AFTER  = ses_mx5r5kgrwts2rp`，`EXTERNAL_UNCHANGED true`
- `REVIEW_HANDOFF status = delivered`，material hash `513ce266…`，receipt 指向 Codex Turn
- `BACK_HANDOFF status = delivered`，material hash `d126f1f6…`
- `DEV_TURN_2 status = completed`
- `TEST {"code":0,"output":"test passed"}`
- Artifacts 同时登记 dev/review/back Turn 的 `events` 与 `diff`
- `H3_OK true`

期间发现并修复：Codex `turn.completed` 对应 `finalReason=completed`，原先只认 OpenCode 的 `stop`，导致 review Turn 被误标 unknown；现在两者都算正常完成。

验证：

- 本轮 `npm test`：SQLite 495/495、Agent 98/98、HTTP 99/99、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 34/34、Codex 13/13；样式检查通过。
- `npm run test:e2e`：25/25。
- 未提交、未推送；未构建安装版。

剩余：H4 投递 crash windows / unknown 不盲目重发；H5 D1B 联合验收；1C-2 决策闭环；阶段 2。

## 21. 1C-1 H4 崩溃窗口与恢复记录（2026-12-02，待评审）

| 崩溃窗口 | 保存的状态 | 重启后处理 |
|---|---|---|
| 保存 Handoff 后、启动接收 Turn 前 | `created`，无 turn_id | 保持 `created`，人工/API 可安全重试；不会自动发送 |
| 已启动接收 Turn、未拿到回执 | `sending` + turn_id | 有完成 Turn → `delivered`；否则 `unknown`，不自动重发 |
| 回执已落但 Turn 未完成 | turn 状态 unknown/failed | Handoff 保持/收成 `unknown`，回执保留 Turn 状态 |
| 发送后 Turn 执行失败 | turn_id 已存在 | 材料已投递，状态按 `delivered` 记录，receipt 写失败 Turn；不因执行失败重发材料 |
| 启动接收 Turn 前抛错 | `failed`，无 turn_id | 保持 `failed`，可安全重试 |
| failed 但已有 turn_id | `failed` + turn_id | 恢复时转 `unknown`，拒绝自动重发 |

实现：

- schema v18：`handoffs.turn_id`，发送前先落 turn_id。
- `core.recoverHandoffs()`：重启核对 sending / failed+turn；只有 completed Turn 收成 delivered，其余 unknown。
- `POST /api/handoffs/:id/retry`：仅允许 `created` 或 `failed` 且无 turn_id；`sending`/`unknown`/带 turn_id 的 failed 返回 409。
- `server.start` 在 runner 收 Turn 后执行 `recoverHandoffs`；不自动重发。

验证：

- `npm test`：SQLite **500/500**、Agent 98/98、HTTP **104/104**、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 34/34、Codex 13/13、H4 **10/10**；样式检查通过。
- `npm run test:e2e`：25/25。
- H4 测试覆盖：created 保持可重试、sending→unknown、sending+completed→delivered、failed+turn→unknown、failed 无 turn 可重试、幂等键不重复。
- HTTP 重试测试：created 可重试并 delivered；unknown 409；带 Turn 的 failed 409。
- 未提交、未推送；未构建安装版。

剩余：H5 D1B 联合验收、1C-2 决策闭环、阶段 2。

## 22. 1C-1 H5 D1B 联合验收记录（2026-12-02，待评审）

脚本：`node task-inbox/test-h5-d1b.mjs`（隔离数据目录、假 Adapter；真实 CLI 的 H3 另有脚本）。

| 场景 | 结果 |
|---|---|
| 关窗 / 重开 | 重开后任务还在、锁可重新获取 |
| 外部 Session 不可用 | Turn failed，错误说清不可用，无运行中 Turn |
| 工作目录变化 | 首次发送后修改工作目录被拒 |
| 授权撤销 | 已排队查证在启动前被拒，状态 failed，原因可读 |
| 模拟断电（SIGKILL） | 锁文件残留；重启接管后任务在、open Turn 0、挂起 Turn 收 unknown |
| 不确定交接 | 发送中 Handoff 收 unknown，交接仍只有 1 条；再次恢复不重复处理 |

证据：

- `test:h5`：**17/17 通过**。
- 重启后 `countOpenTurns() = 0`，Turn `unknown`，Handoff `unknown`，`recoverHandoffs()` 再次返回 0。
- 无重复 Handoff 行、无自动重发。
- 断电子进程自身 `SIGKILL`，父进程验证 exit signal 为 `SIGKILL`；随后用同一数据目录启动新 Runtime 完成恢复。

本轮全量验证：

- `npm test`：SQLite 500/500、Agent 98/98、HTTP 104/104、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 34/34、Codex 13/13、H4 10/10；样式检查通过。
- `npm run test:e2e`：25/25。
- 未提交、未推送；未构建安装版。

1C-1 的 H1/H2/H3/H4/H5 均已有实现与测试/真实运行证据。剩余：1C-2 决策闭环与阶段 2 受控审理。

## 23. 1C-2 决策闭环实现记录（2026-12-02，待评审）

| 项 | 落点 | 已完成行为 |
|---|---|---|
| 决策卡 | schema v19 `decisions`、core、server、board | 问题、选项与影响、证据、建议、目标 Session、绑定共识版本/需求 hash；初始 pending |
| 生命周期 | `core.transitionDecision` | pending → needs_evidence / deferred / cancelled / superseded；needs_evidence/deferred 可 reopen；终态不可改写 |
| 依据失效 | `saveTaskContext` / `supersedeOpenDecisions` | 共识版本前进时，旧版本上的未决决策自动 superseded；确认前重新核对 context_version，不匹配返回 409 |
| 确认续办 | `resolveDecision`、`buildDecisionMaterial`、Handoff | 选择选项后写固定决策材料，生成 Handoff 回原目标 Session；确认同时追加共识 `决策 <id>`；重复确认返回原 Handoff，不重复发送 |
| H4 衔接 | decision resolve | Handoff sending/unknown 时不重发并返回 409；已 delivered 则直接把决策标 resolved |
| UI | `board.html` | 抽屉「待决策」区：选项、确认并继续、需要补证、暂缓、取消；查证问题可一键「建决策」 |

验证：

- `npm test`：SQLite **507/507**、Agent 98/98、HTTP **112/112**、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 34/34、Codex 13/13、H4 10/10、决策 **22/22**；样式检查通过。
- `npm run test:e2e`：**26/26**。
- 决策测试：选项校验、生命周期、共识变化 supersede、确认幂等、续办材料 hash。
- HTTP 测试：创建决策、确认 202、Handoff delivered、重复确认同一 Handoff。
- E2E：选择选项并确认续办。
- 未提交、未推送；未构建安装版。

1C-2 完成。剩余阶段 2 受控审理与全局待决定。

## 24. 阶段 2A 最小受控审理记录（2026-12-02，待评审）

实现：

- schema v20 `review_policies` / `review_cases`。
- 政策字段：`auto_close`、`max_rounds`、`max_minutes`、`max_cost`、`require_diff`、`require_test`、固定 `acceptance`、允许动作。
- `review.mjs` 先跑确定性检查：任务状态、授权/撤销、当前共识版本、固定验收、Diff/测试证据、轮数/时间预算。
- 全部通过且 `auto_close` → `closed/approved`；全部通过但未授权自动 → `waiting_decision`；缺证据/版本/验收 → `waiting_decision`；授权撤销 → `blocked`。
- 人工决定：approve / reject / needs_evidence / pause / resume / cancel；closed 案例不可再改。
- API：创建政策、撤销政策、启动审理、读取历史、人工决定。
- UI：抽屉「受控审理」区显示检查项、固定验收、状态；可创建授权、开始审理、人工通过/退回/暂停/驳回。

验证：

- `npm test`：SQLite **515/515**、Agent 98/98、HTTP **117/117**、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 34/34、Codex 13/13、H4 10/10、决策 22/22、审理 **18/18**；样式检查通过。
- `npm run test:e2e`：**27/27**。
- 审理测试覆盖：自主结案、人工确认、缺证据/缺验收、授权撤销、缺共识版本、轮数预算。
- HTTP 覆盖：两种政策、自主 closed、人工 waiting→closed、历史可查。
- E2E：人工通过后结案。
- 未提交、未推送；未构建安装版。

剩余：2B 全局待决定/接管/恢复，以及真实产品验收与 Paperclip 对照。

## 25. 阶段 2B 全局待决定与接管记录（2026-12-02，待评审）

| 项 | 落点 | 已完成行为 |
|---|---|---|
| 全局待决定 | `core.listOpenDecisions`、`buildDecisionInbox`、`GET /api/decisions/open` | 聚合原任务的 pending/needs_evidence/deferred Decision；带任务/项目/优先级/来源/下一步 |
| 去重 | `buildDecisionInbox` | 同任务 + 同问题 + 同共识版本只显示一条，保留 `source_ids` 和 `duplicate_count`，不复制业务记录 |
| 独立入口 | 侧栏「待决定」+ 弹窗 | 显示全局列表；点击回到原任务抽屉 |
| 暂停/接管/恢复 | tasks `runtime_state/runtime_note`、`POST /api/tasks/:id/runtime` | active / paused / taken_over；暂停或接管时 Agent 拒绝新消息，恢复后才继续 |
| 上报/成本字段 | review_cases `usage/reported/report_note`、`POST /api/reviews/:id/report` | 记录人工上报、备注和可观察 token 使用；金额未知不伪造 |
| UI | 抽屉「任务运行」 | 显示状态、备注、时间；暂停/人工接管/恢复按钮 |

验证：

- `npm test`：SQLite **522/522**、Agent 98/98、HTTP **126/126**、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 14/14、只读 49/49、查证 92/92、摘要 14/14、备份 20/20、协作 34/34、Codex 13/13、H4 10/10、决策 22/22、审理 18/18、2B **17/17**；样式检查通过。
- `npm run test:e2e`：**28/28**。
- 2B 测试：全局去重/来源/下一步、resolved 排除、needs_evidence 纳入、暂停/接管/恢复、Agent 暂停拒绝、上报/用量字段。
- E2E：全局待决定弹窗回原任务、暂停/恢复。
- v21 迁移覆盖 runtime/report/usage 字段。
- 未提交、未推送；未构建安装版。

## 26. 最终真实产品验收与 Paperclip 对照（未完成）

- H3 已在隔离仓库完成真实 OpenCode → Codex → 原 OpenCode 闭环，但那是**本地验收任务**，不是用户指定的真实业务事务。
- 最终验收仍需要用户提供：一条真实且获授权的业务事务（含回归测试、可观察验收）、足够的生产/运行配置只读权限，以及可用的 Paperclip 对照环境。
- 在缺少这些输入时，不能宣称真实业务闭环或 Paperclip 优越性；也不为验收修改真实生产配置。

## 27. 最终本地验收记录（2026-12-02，Paperclip 对照仍阻塞）

在真实 Cabinet 代码的隔离副本上执行 `npm run test:final-local`：

任务：在 `task-inbox/test-collaboration.mjs` 增加 `buildDecisionInbox` 去重回归测试（同任务/同问题/同共识版本 → 1 条、`duplicate_count=2`、保留两个 `source_ids`），只改测试，运行该测试。

真实流程：

1. 复制当前工作区（不含 `.git`/`node_modules`/data）到临时 repo，建立基线提交。
2. OpenCode dev 修改测试并运行 `node task-inbox/test-collaboration.mjs`。
3. Cabinet 采集 Diff/事件 Artifact。
4. Codex read-only 审阅固定材料（含 Diff 摘录）。
5. 通过 Handoff 回到原 OpenCode dev Session 修订。
6. 最终测试通过。

实测：

- `DEV_EXTERNAL_BEFORE = ses_mx5tfa2ksk418o`
- `DEV_EXTERNAL_AFTER = ses_mx5tfa2ksk418o`，`EXTERNAL_UNCHANGED true`
- review handoff `delivered`，hash `c18d1c73…`
- back handoff `delivered`，hash `2dff4b4c…`
- 最终测试 `37 通过, 0 失败`
- `FINAL_LOCAL_OK true`
- 新增回归测试真实覆盖去重、重复计数和来源 ID

这满足计划中的「同等规模、带回归测试、需要两个 Agent 的本地任务」验收路径；但仍不是用户指定的真实业务事务。

## 28. Paperclip 对照阻塞（2026-12-02）

- 本机 `which paperclip` 未找到，`/Applications` 与 npm 全局也没有 Paperclip。
- 没有可用的 Paperclip 环境、同条件授权或对照操作入口。
- 因此不能记录 Paperclip 的首次配置时间、人工介入、成本、恢复和结案质量，也不能宣称优越性。

需要用户提供：

1. 一条真实且已授权的业务事务，带回归测试与可观察验收；
2. 该事务所在仓库/环境的只读访问边界（不得修改生产）；
3. Paperclip 的可用环境与等价授权；
4. 最终人工 ground truth/验收结论。

## 29. 评审 P0/P1 修复记录（2026-12-02，本地回归通过）

本轮针对只读评审的 P0/P1 补齐门禁，不改生产配置、不新增外部服务：

| 问题 | 落点 | 修复行为 |
|---|---|---|
| 审理旧证据/失败日志误结案 | schema v23 `artifacts.meta`、`review.mjs`、`test-review.mjs` | Diff 必须 checked 且晚于当前共识；测试证据必须有 `command` 与 `exitCode=0`；人工 approve 前重算需求 hash、重跑确定性检查并确认引用证据仍在；撤权/版本变化/暂停/接管均拒绝 |
| Handoff 版本漂移与假 delivered | `server.mjs`、`core.claimHandoff/releaseHandoff`、`board.html` | 发送必须带用户实际看过的 `previewId`，与当前材料 hash 不一致返回 409；发送前抢占 created/failed 记录，避免并发重复投递；Agent 不可用/未拿到回执保持 failed 或 unknown，不再记 delivered；普通交接、决策续办和重试共用同一投递规则 |
| 决策确认半写/会话错绑 | `core.confirmDecision`、server resolve、`test-decision.mjs` | 决策 resolved、共识推进和待发送 Handoff 在同一事务落盘；只接受创建时保存的原目标 Session；重复确认幂等；启动目标 Session 失败保留待发送记录并可重试同一决策 |
| 查证撤权后在途结果仍生效 | `verification.mjs`、`server.mjs`、`core.setVerificationDecision`、`test-verification.mjs` | 收尾时重新读取项目授权和当前需求/来源 hash；撤权后回包标 superseded；决定接口只接受仍匹配当前授权/需求/来源的 done/partial 结果，旧结果不能改 `dev_ready` |
| 端口回退 Host/Origin 仍绑首选端口 | `server.mjs`、`test-auth.mjs` | 监听成功后把实际端口写回 handler；Host/Origin 按实际端口校验，回退后旧端口 Host 不再放行 |
| 锁竞争偶发多实例成功 | `server.mjs`、`test-lock.mjs` | 先写完整临时锁文件，再用 `link` 原子发布；连续 3 轮 × 6 进程抢锁均只有一个成功 |
| H3/最终本地脚本未纳入测试退出码 | `test-h3-real.mjs`、`test-final-local.mjs` | 成功条件增加 `testCode === 0`，测试失败即整体失败 |

回归命令与结果（首批时点；最新全量、桌面真实闭环和指标见第 30、32 节）：

- `npm test`：SQLite **526/526**、Agent 98/98、HTTP **142/142**、解析 86/86、锁 15/15、事件 8/8、Runtime 15/15、auth 17/17、只读 49/49、查证 **96/96**、摘要 14/14、备份 20/20、协作 34/34、Codex 13/13、H4 10/10、决策 **40/40**、审理 **32/32**、2B 17/17；`style-audit` 通过。
- `npm run test:e2e`：**28/28**。
- `node task-inbox/test-h5-d1b.mjs`：**17/17**。
- `npm run test:final-local`：**通过**（exit 0，`FINAL_LOCAL_OK true`）。隔离副本真实 OpenCode 开发 → Codex 只读审阅 → 原 OpenCode 修订；开发外部 Session ID 前后均为 `ses_mx5wui2j5xnkbh`；review handoff `delivered`（hash `554062b6…`），回头 handoff `delivered`（hash `0315b37a…`，`delivery: external_accepted`）；最终测试 `40 通过, 0 失败` 且 `testCode === 0`。
- 未重跑真实 H3 脚本和安装包；最终本地接力已覆盖同一 Adapter/Handoff 路径。

## 30. 交接、决策续办与真实测试证据收口（2026-12-02）

这一批把「复核反例」落成回归，目标是把一件事务交出去后，能等到结果或明确需要人决定。

| 项 | 落点 | 已完成行为与证据 |
|---|---|---|
| 统一交接入口 | `server.mjs`、`board.html`、`test-h3-real.mjs`、`test-final-local.mjs` | 普通 Handoff 必须携带已保存的 `previewId`；缺预览 400，预览 hash 与当前材料不一致 409；实际发送正文就是预览正文。桌面按钮和两个真实接力脚本都先生成预览再发送 |
| 决策续办展示 | `board.html`、`server.mjs`、`tests/e2e/decision.spec.mjs` | 决策卡分开显示「待决定/已确认」和续办状态（待发送、发送中、已送达、失败可重试、未知待核对）；刷新后仍可看到，`created/failed` 且无 Turn 时提供「重试续办」，回到创建时绑定的原 Session |
| 真实测试证据 | `core.recordTestEvidence`、`POST /api/tasks/:id/test-evidence`、`board.html`、`review.mjs` | 登记真实命令、退出码、日志；证据绑定当前已核验 Diff 的 id + sha256；新增更新 Diff 后旧测试失效；失败/缺失退出码/未绑定 Diff 都不能结案。桌面「登记测试结果」入口和 HTTP 接口共用同一契约 |
| 过期锁竞争 | `server.mjs`、`test-lock.mjs` | 临时文件写全量后 `link` 原子发布；新增「6 个进程同时回收同一把过期锁」回归，只有一个成功，其余 ELOCKED |
| 证据任务隔离 | `core.addArtifact`、`test-sqlite.mjs` | 修复同名证据路径跨任务返回旧 id 的问题；不同任务可以有同名路径且各自返回正确记录 |
| 桌面输入 | `board.html` | Electron 不支持 `window.prompt`；查证跳过依据、审理授权、测试结果、人工决定统一改为页面内异步 dialog，桌面端可用 |
| 全局审理入口 | `core.listOpenReviewCases`、`GET /api/reviews/open`、`board.html` | 「待决定」同时聚合待决决策和 `waiting_decision/blocked/paused` 审理；点击回到原任务 |
| 接管在途可见 | `runtimeSection` | 显示当前仍在执行的会话/Turn，并说明暂停/接管只拦新消息、不自动杀在途 Turn |
| 桌面真实闭环 | `test-desktop-real.mjs`、`npm run test:desktop-real` | Electron 窗口入口跑真实 OpenCode→Codex→原 OpenCode；界面完成预览/发送、测试证据登记、审理；再经人工决策并重启复验 |

验证：

- `npm test`：SQLite **532/532**、Agent 98/98、HTTP **162/162**、解析 86/86、锁 **18/18**、事件 8/8、Runtime 15/15、auth 17/17、只读 49/49、查证 96/96、摘要 14/14、备份 20/20、协作 34/34、Codex 13/13、H4 **13/13**、决策 40/40、审理 **34/34**、2B 17/17；`style-audit` 通过。
- `npm run test:e2e`：**31/31**。新增桌面登记真实测试后自主结案、决策续办失败后刷新重试。
- `node task-inbox/test-h5-d1b.mjs`：**17/17**。
- `npm run test:final-local`：**通过**（exit 0）。真实 OpenCode → Codex → 原 OpenCode；开发外部 Session 前后均为 `ses_mx5xvmfbbjkqcj`；review handoff `648b8ef6…` delivered，回头 handoff `944c1086…` delivered；最终测试 `38 通过, 0 失败`；登记测试证据绑定最新 Diff；自动审理 `closed/approved`；`FINAL_LOCAL_OK true`。
- `npm run test:desktop-real`：**通过**（exit 0，`DESKTOP_REAL_OK true`）。Electron 窗口入口，真实 OpenCode 开发 → Codex 只读审阅 → 原 OpenCode 修订；开发外部 Session `ses_mx5yqavvqbjd84` 前后不变；review `ho_mx5yqt19bbf8q`、回头 `ho_mx5ysqstg8rh5` 均 delivered；界面登记测试结果后，真实测试 `43 通过, 0 失败` 且退出码 0；审理 `closed/approved`；人工决策 `dec_mx5ytm2xn5ffq` 回到原 Session，handoff `ho_mx5ytmmzo759y` delivered；重启桌面后仍显示已确认/已送达。
- **安装包入口**：`npm run build:mac` 成功生成 `release/Cabinet-0.2.0-arm64.dmg`；从挂载的 DMG 内 `Cabinet.app` 用同一隔离事务重跑，`DESKTOP_ENTRY {"installed":true,"version":"0.2.0","stale":false}`，`DESKTOP_REAL_OK true`。开发外部 Session `ses_mx5z8q14wdrgrc` 前后不变；测试 41/0；审理 closed/approved；决策 delivered；中途 Turn 重启后 `unknown`（677 ms 检测），外部轮结束后新 Turn completed。
- 未重跑真实 H3 脚本、安装包签名/公证和 Paperclip；真实业务事务验收仍待用户输入。手工切换对照见[安装版闭环与手工切换对照](2026-12-02-installed-vs-manual.md)。

## 31. 首个真实业务候选：赛诺菲「校验结果添加待校验筛选」评估（2026-12-02）

Cabinet 中新任务：`t_mx5wnvng4nyj7`「添加待校验筛选到校验结果」，项目 `p_mx5wnioz385ka`「赛诺菲」，创建于 2026-12-02T09:10:19Z。

**结论：需求本身适合做真实业务验收，但当前形态不适合作为第一条桌面闭环。**

满足的部分：

- 是真实业务页面与真实仓库，不是造出来的演示任务。
- 有明确改动点：预警分析记录页的「校验结果」筛选。
- 有现成回归入口：后端 `pytest tests/test_warning_task_log_compare_status.py`，前端 `pnpm typecheck` / lint。

不满足的部分：

1. **没有项目查证授权**。`projects.verify_enabled=0`、`verify_dirs=[]`，Cabinet 不能据仓库事实查证；需要用户显式 opt-in。
2. **项目目录不是 Git 仓库**。项目 `dirs` 指向 `/Users/hanhongwen/Projects/work/sanofi`，该目录本身不是 Git 仓库；实际改动在 `sanofi_analyse_warn`（Python 后端）和 `analyse_warn_frontend`（Next.js 前端）两个子仓库。当前 Cabinet 一次 Task 绑定一个 Session 工作目录并采集一份 Diff，无法在一个任务里同时可靠取证两边的改动。
3. **改动跨两个仓库**。后端 `warning_task_log/views.py` 和 `crud.py` 目前只支持 ETL/同步状态筛选；`WarningTaskLogFilterParams` 也没有校验结果字段。「待校验」又来自分页后的 `_enrich_task_log_compare_reviews` / `resolve_task_compare_state`，所以不是纯前端加一个下拉框。
4. **验收语义未钉死**。「待校验」至少可能指 `comparison_status=default_pass`（无可比基线·待校验）或 `usable_unverified`（已回存，待校验）；需要业务确认是哪一种。
5. **工作树不干净**。前端仓库已有用户未提交的 `next.config.ts` 修改；直接在里面跑会混入无关变更，需要隔离副本或 worktree。
6. **任务卡没有验收标准和测试命令**。当前 brief 为空，`dev_ready=1` 只是分类器初判，不能当作可开工依据。

建议把它拆成两张可独立验收的任务，或先由用户明确两点后再作为后续真实业务验收：

- 后端：为 `warning_task_logs` 增加校验结果筛选参数和分页前 SQL/子查询，补 pytest；
- 前端：在「预警分析记录」搜索区增加「校验结果」选择器，补 typecheck/lint；
- 项目授权：开启查证并纳入两个子仓库的只读范围；
- 验收：指定「待校验」= `default_pass` 还是 `usable_unverified`。

在以上条件满足前，本任务不进入 OpenCode→Codex 真实接力；先用 Cabinet 自身的真实缺陷完成第一条桌面闭环，避免把「跨仓库 + 未授权 + 语义未定」的风险混进首个验收。

## 32. 桌面真实验收的指标与自动化边界（2026-12-02）

本次 `test:desktop-real` 是在隔离 Cabinet 副本上完成的真实事务，不是生产数据操作。按计划指标记录：

| 指标 | 本次结果 |
|---|---|
| 人工复制/转发 | 0；Cross-agent 材料全部由 Handoff 发送 |
| 必要业务决定 | 1 次：测试证据通过后，人工决定「保留新增回归测试」 |
| 意外人工介入 | 最终运行 0 次；前几次脚本失败用于修 UI 选择器和 Electron prompt 兼容，不进入验收 |
| Agent 轮次 | OpenCode 开发 → Codex 只读审阅 → 原 OpenCode 修订 → 原 OpenCode 处理决策，共 4 个真实 Turn |
| 原会话连续性 | 开发外部 Session `ses_mx5yqavvqbjd84` 前后不变 |
| 证据回查 | 测试证据绑定 Diff `art_mx5ytjnsjydd9` 的 sha；审理记录含 diff/test 证据 id；决策卡保留 handoff/target Session |
| 结案依据 | 真实测试 43/43、退出码 0；审理 `closed/approved`；规则检查逐项通过 |
| 恢复 | 完成态重启后决策仍显示「已确认/已送达」；运行中 Turn 中途退出后标 `unknown`（677 ms 检测），外部轮结束后新 Turn completed |
| 入口 | source Electron 与 DMG 内 `Cabinet.app` 都跑通；安装包版本 0.2.0、`stale:false` |
| 配置/耗时 | 安装版本轮约 207 秒（含决策/重启/25 秒恢复等待）；手工 CLI 墙钟约 135.8 秒，不含真人输入/切换；手工的 2 次转发/4 次切换是建模计数，不是真人埋点 |
| Paperclip | 环境仍不可用，未做等价对照 |

**这不等于 Paperclip 对照完成。** 当前可以确认的是：这条路径已能把同一件事交出去，遇到需要人决定时回来，拿到真实测试结果后按授权结案，运行中退出会明确标 unknown，重启后完成态和决策状态保持一致。手工切换已实际执行一次 CLI 基线（`npm run test:manual-baseline`）：CLI 墙钟约 135.8 秒；2 次转发/4 次切换/1 次确认/3 步证据是按操作顺序建模的固定计数，不是真人埋点；手工中断探针为退出检测 44 ms、重开恢复约 36.5 秒。Cabinet 安装版约 207 秒（含决策/重启/25 秒恢复等待）；起止点不同，不据此宣称更快，详细对照见[安装版闭环与手工切换对照](2026-12-02-installed-vs-manual.md)。下一批自动化应优先接管「有效开发结果固定送同一只读审阅角色」这类重复动作；自动退回、自动结案继续按真实使用条件逐项开放。看板扩展、更多 Agent 接入和通用编排暂缓。

## 33. 固定自动送审试行（2026-12-02）

试行范围：**有效开发结果自动送到固定的只读审阅会话**。人工退回、驳回、补证和结案仍保留。

| 项 | 落点 | 行为 |
|---|---|---|
| 配置 | schema v23 `tasks.auto_review_session_id`、`PATCH /api/tasks/:id` | 只能绑定本任务的 `review` Session；空值关闭；桌面「受控审理」区可选择/保存 |
| 触发条件 | `server.runAutoReview`、`start()` 的 Turn 监听 | dev Session、Turn `completed`、该 Turn 有 `diff` Artifact、任务 active、目标仍存在才送；review Turn 不会再次触发 |
| 去重 | 现有材料 hash + 幂等键 + `claimHandoff` | 同一材料只产生一条 review Handoff；重复触发不重发 |
| 保留人工 | Handoff 进入 review 后停止自动推进 | 审阅结果仍需人工退回/补证/结案 |

验证：

- `npm test` 新增 `test:auto-review`：真实 `openRuntime` 监听器 + 假 Agent，验证“dev 完成且有 Diff → 自动产生一条 review Handoff → delivered → 不重复”。
- `test-agent-http` 覆盖配置校验：非 review 目标 400；普通 OpenCode review 会话不能作为自动送审目标；确实自动产生 review handoff。
- Playwright 覆盖桌面选择固定 review Session 并保存。
- 当前全量：SQLite **532/532**、Agent 98/98、HTTP **162/162**、自动送审 **3/3**、解析 86/86、锁 18/18、Runtime 15/15、auth 17/17、查证 96/96、审理 34/34、2B 17/17；Playwright **31/31**；样式检查通过。

真实模型自动送审早期试跑分两段失败（已由上节的小 Diff/小任务探针和端到端复跑闭环）：

1. **12 月 2 日 23:08 第一次**：OpenCode 开发 Turn 约 36 秒完成，退出码 0，Diff 已入库；Cabinet 已自动创建 Codex Handoff，但状态停在 `sending`，审阅 Turn 已登记 `running`、事件文件为空。卡点在 Codex 段，不在 OpenCode。
2. **第二次（`ags_mx6czch652vks`）**：OpenCode 收到消息后约 15 分 44 秒才出现首个模型 token，外部会话约 15 分 50 秒 `succeeded`；Cabinet 的等待预算在此之前结束，未产生 Handoff。卡点在 OpenCode 首响应前。

因此不能概括为“两次都卡在 OpenCode”。

固定小 Diff 的 Codex 送审探针已经通过（`test-codex-probe`）：

```json
{
  "handoffCreatedMs": 11,
  "finalHandoffStatus": "delivered",
  "turnStatus": "completed",
  "firstEventMs": 4030,
  "threadStartedMs": 4030,
  "firstTextMs": 16066,
  "completedMs": 54229,
  "eventTypes": ["thread.started","turn.started","item.completed","item.started","turn.completed"]
}
```

即 Handoff 创建 11 ms 后进入发送，约 4.0 s 出现 `thread.started`，16.1 s 首个正文，54.2 s 完成并 delivered。Codex 段单独可稳定结束。

固定小任务的 OpenCode 单独探针也通过（`test-opencode-probe`）：

```json
{
  "status": "completed",
  "firstEventMs": 7974,
  "firstTextMs": 16309,
  "completedMs": 16309,
  "externalSessionId": "ses_mx780ndo34zb9x",
  "eventTypes": ["step_start","tool_use","step_finish","text"]
}
```

本次 OpenCode 约 8.0 s 出现首个事件、16.3 s 首正文并完成；说明第二次 15m44s 不是稳定必现，仍需保留慢响应边界和超时预算。

同时把自动送审目标收紧为**具备强制只读沙箱的 Codex review 会话**，普通 OpenCode review 会话不能作为自动送审目标；HTTP 回归已覆盖。

端到端自动 Handoff 复跑已通过（`test:auto-review-real`）：

```json
{
  "task": "t_mx781a154jvbr",
  "devTurn": "turn_mx781a3p7f5pn",
  "handoff": "ho_mx781kxeb751p",
  "handoffStatus": "delivered",
  "reviewTurn": "turn_mx781kxfcircb",
  "reviewStatus": "completed",
  "reviewHandoffCount": 1,
  "AUTO_REVIEW_REAL_OK": true
}
```

一条自动 Handoff、delivered、审阅 Turn completed，且没有重复送审。
