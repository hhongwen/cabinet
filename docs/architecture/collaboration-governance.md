# Cabinet 协作与事务审理架构

> 日期：2026-12-02；评审基线：[97ca256](https://github.com/hhongwen/cabinet/commit/97ca256b53b95ab014e5e919c7290505b8629f85)。
> 状态：经产品方向讨论确认的目标设计；除明确标注已有能力外，均为待实施或待验证。具体切片、验收和问题见[实施计划](../plans/2026-12-02-collaboration-delivery.md)、[问题清单](../../task-inbox/ISSUES.md#协作审理前置问题2026-12-02)。
> 本文是协作协议、证据链、授权与审理的设计基线，不是已上线声明。阶段顺序以 [ROADMAP](../../ROADMAP.md) 为准；交互细节见 [Session 协作规划](../session-collaboration.md)，运行时见[桌面运行时契约](desktop-runtime-contracts.md)。

## 1. 核心使命与边界

**Human decides. Cabinet coordinates. Agents execute.**

Cabinet 是个人的 Agent 协作与审理工作台，是人与独立 Agents 之间处理事务的桥梁。Task 承载事务，Session 保留工作现场；组织协作、判断何时继续以及何时请人决定才是核心。衡量价值不是卡片数量，而是减少人工转发、无谓介入，同时保持质量、授权与可追溯性。

- 人拥有目标、授权、业务取舍与最终责任；可以随时查看、暂停、接管、撤销授权。
- Cabinet 拥有事务版本、协作状态、材料、证据、交接、决定和结案依据；协调而不替代具体执行者。
- Agents 拥有其执行现场，读项目、形成方案、实现、审阅和测试。项目源码、规范、AGENTS.md、Skills、知识和 Roadmap 由 Repository 拥有。
- 看板、表格只是事务视图。用户日常主要关心正在处理什么、卡在哪、什么需要自己决定。
- 单 Agent 能可靠完成的事情不强制多 Agent；不造通用 Bot、通用工作流引擎、项目知识库、多租户平台。

## 2. 目标逻辑架构

```mermaid
flowchart TB
    H["Human: 目标 / 授权 / 决策 / 接管"]
    subgraph C["Cabinet（本地模块化单体）"]
      UI["事务入口 / 协作动态 / 待你决策"]
      G["Governance: 权限、验收、停止、上报"]
      CO["Collaboration: 参与者、接力、退回、恢复"]
      E["Context & Evidence: 共识、证据、交接、决策"]
      T["Task Management: 事务、关系、归档"]
      GW["Agent Gateway: 能力、Adapter、Session、Turn"]
      DB[("SQLite / 不可变材料与事件文件")]
      UI --> G
      UI --> T
      G <--> CO
      CO <--> E
      CO --> GW
      E --> DB
      T --> DB
      G --> DB
      GW --> DB
    end
    H <--> UI
    GW <--> A["OpenCode（开发 / 查证）"]
    GW <--> B["Codex（审阅）"]
    GW -.-> X["其他 Agent（按需）"]
    A <--> R[("项目仓库 / 工作空间")]
    B --> R
    R -. "仅按授权取证" .-> E
```

逻辑层不是服务边界。保持 Electron + Node.js + SQLite、HTTP/CLI、现有 Adapter。新增逻辑优先独立模块，如 evidence.mjs、task-context.mjs、handoff.mjs、decision.mjs；协作状态与审理规则在首次用例需要时形成 collaboration.mjs、governance.mjs。名称仅建议，不为了文件数量拆分；core.mjs 保留已有任务逻辑，storage.mjs 统一迁移，server.mjs 只接入应用服务；不在 Renderer 实现授权或状态转移。新增动态/决策视图按需拆分，保留现有回归测试。

## 3. 事务生命周期与协作状态

```mermaid
flowchart TD
    I["受理事务：目标、约束、验收"] --> Q{"需要仓库查证？"}
    Q -- 是 --> P{"只读授权有效？"}
    P -- 否 --> D["呈交人工决定 / 补充授权"]
    P -- 是 --> V["独立只读查证：事实 / 建议 / 未核实"]
    Q -- 否 --> C["形成当前事务共识"]
    V --> C
    C --> R{"范围和关键验收明确？"}
    R -- 否 --> D
    R -- 是 --> S["选择协作方式与角色"]
    S --> A["执行：指定 Session 与工作空间"]
    A --> E["收集证据与协作意图"]
    E --> G{"规则检查 + 审理"}
    G -- "授权内下一步" --> S
    G -- "可修复且未超限" --> A
    G -- "需补证且获授权" --> V
    G -- "冲突 / 超权 / 超限 / 证据不足" --> D
    D --> U{"用户决定"}
    U -- "补证 / 确认后继续" --> C
    U -- "暂缓或取消" --> Z["暂停 / 取消，保留历史"]
    G -- "验收通过且获授权" --> F["结案：固定结论和证据"]
```

阶段 1 所有跨 Session 发送及继续均由人触发；阶段 2 才按明确授权自动走有限路径。图中分支是目标行为，不承诺动态规划已经实现。

| 状态维度 | 示例与规则 |
|---|---|
| Task 展示状态 | todo / doing / done / archived 等沿用现有语义；不能用 Turn 完成自动结案 |
| Collaboration 处理状态（概念） | preparing / ready / running / reviewing / waiting_decision / waiting_evidence / paused / unknown / closed / cancelled |
| Session | idle / busy / unavailable / unknown；身份与工作空间不随卡片状态变化 |
| Turn | queued / running / completed / failed / interrupted / unknown；终态不等于工作成果通过 |
| Handoff | created / sending / delivered / failed / unknown / superseded；正文固定，投递状态单独更新 |
| Decision | pending / deferred / needs_evidence / resolved / superseded / cancelled；决策是否已投递由 Handoff 记录 |

协作状态先由事实记录派生，不增一套互相矛盾的状态源。结案保存显式验收记录；任务取消、人工暂停不得静默变为完成。一个事务可以开启新的处理尝试（attempt），旧尝试和旧 Session 不丢失。1B/1C 可用 task_id + 稳定 attempt 标识表达，不要求提前建立独立 Collaboration 表。何时拆表由实际恢复、重开及并发需求决定。

## 4. 数据模型及版本链

```mermaid
erDiagram
    PROJECT ||--o{ TASK : organizes
    TASK ||--o{ REQUIREMENT : revisions
    TASK ||--o{ COLLABORATION : attempts
    REQUIREMENT ||--o{ VERIFICATION : investigates
    COLLABORATION ||--o{ AGENT_SESSION : participants
    AGENT_SESSION ||--o{ TURN : executes
    TURN ||--o{ ARTIFACT : produces
    VERIFICATION ||--o{ ARTIFACT : produces
    TASK ||--o{ TASK_CONTEXT : revisions
    REQUIREMENT ||--o{ TASK_CONTEXT : grounds
    TASK_CONTEXT ||--o{ HANDOFF : snapshots
    AGENT_SESSION ||--o{ HANDOFF : receives
    COLLABORATION ||--o{ DECISION : raises
    TASK_CONTEXT ||--o{ DECISION : grounds
    DECISION ||--o{ HANDOFF : resumes
    PROJECT ||--o{ POLICY : grants
    POLICY ||--o{ COLLABORATION : bounds
```

关系图为逻辑关系，不是 SQL DDL；Artifact 的来源二选一（Turn 或独立 Verification 运行），不用伪造 Turn。Collaboration、Policy、Requirement 等可先以版本字段与关联表达。跨任务的 Project 只负责组织与授权范围，不保存项目知识。

| 对象 | 最小字段/语义（建议） |
|---|---|
| Requirement | task_id、revision/hash、原文、被采纳的补充、附件内容摘要或稳定版本、确认的目标/验收 |
| Verification | 现有 id、requirement_hash、状态、findings；补授权快照、仓库快照标识、来源与引用校验结果 |
| Artifact | id、来源类型/id、kind、相对存储路径、bytes、sha256、media_type、生成时间、仓库/工作区标识、核验状态；保存必要实际内容而非只有活路径 |
| TaskContext | task_id、version、requirement_version、body、结构化事实/约束/待决/证据引用、source、created_at；旧版本不可改写 |
| Turn dispatch | turn_id、session_id、实际发送材料/哈希、角色模板版本、上下文版本、授权版本、发送状态、外部回执 |
| Handoff | id、attempt、source_run/turn、target_session_id、requirement/context/policy_version、固定正文/Artifact refs、idempotency_key、状态、回执 |
| Decision | id、task/attempt、问题、选项与影响、依据版本、接收方、状态、用户选择/理由/时间、对应 context 与续办 handoff |
| Policy | scope、版本、允许的目录/Agent/模型/动作、有效期或撤销标记、预算、停止和人工审批条件 |

```mermaid
flowchart LR
    R["Requirement v2"] --> V["Verification: R2 + 仓库快照 S1"]
    V --> A["Artifact: 来源 + hash + 校验"]
    R --> C["TaskContext v4"]
    A --> C
    C --> H["Handoff #12: 固定材料"]
    C --> D["Decision #5: 绑定依据"]
    D --> N["新 Context v5（经确认）"]
    N --> H2["续办 Handoff #13"]
    P["Policy v3"] --> H
    P --> H2
    R2["需求 v3 / 工作区变化"] -.-> X["旧材料标过期；重查 / 复核"]
    X -.-> V
    X -.-> D
```

版本不变量：

1. 区分需求版本与仓库快照版本；查证复用必须同时匹配两者及授权。Git HEAD 无法代表 dirty 工作区；按纳入快照文件内容清单/摘要标识实际读取的内容，记录排除、缺失与截断。
2. 任务编辑、附件内容变化、正式纳入需求的补充都使相关依据失效；Brief 自动生成不反向触发无限查证。建议未确认不得成为验收标准。
3. 查证结果可作为历史落库，但当前展示、Brief、交接和结案只消费有效版本。异步返回时比较预期版本，冲突提示复核；手改 Brief 不被自动覆盖。
4. Context 追加版本并以预期版本比较更新（CAS）；实际发送材料、Handoff 与已提交 Decision 不可重写。上下文变更不自动把旧批准扩大至新范围。
5. 一次发送对应固定接收 Session 和确定材料，发送前重新核对当前授权及版本；不能悄悄更换原 Session。收到明确新需求后通过显式交接更新已有 Session，而不是只依赖首次 seed。
6. 引用证据不能依赖已经清理的临时快照。快照按需清理，必要引用摘录/哈希、原始结果和已交接材料持久化。删除/归档/备份恢复需考虑引用关系，普通删除不应静默破坏审理证据。

## 5. Agent 能力、角色与授权

| 概念 | 含义 |
|---|---|
| Agent | 执行产品，如 OpenCode、Codex |
| Model | 实际模型、供应商与数据传输边界 |
| Role | plan / dev / review / test / verification |
| Capability | 适配器实际具备的读、写、命令、停止、续接、导出、附件等能力 |
| Permission | 本次事务允许的动作，必须小于等于能力；由授权及执行路径强制 |

能力登记最小字段：adapter kind/version/available、可支持的动作、会话复用/核对/中止、隔离方式、输入输出限制、模型/提供方、成本观测能力。不可用或未测能力标 unknown，不自动承诺只读。角色偏好可由用户配置；DeepSeek 开发、Codex 审阅只是初始偏好，不硬编码为普遍最优。

```mermaid
flowchart TD
    X["派工或投递请求"] --> A{"项目和目录显式授权？"}
    A -- 否 --> N["拒绝 / 人工确认"]
    A -- 是 --> B{"Agent/模型与数据范围允许？"}
    B -- 否 --> N
    B -- 是 --> C{"角色所需动作受执行路径约束？"}
    C -- 否 --> N
    C -- 是 --> D{"授权未撤销、版本有效、预算足够？"}
    D -- 否 --> N
    D -- 是 --> E["保存授权快照并执行"]
```

- 1B-0 先补项目查证 opt-in（旧项目默认关闭）、明确目录范围与模型传输；手动触发也需一次性授权或已有效授权。配置路径不等于授权。
- 只读快照与专用 Agent 是当前已测试边界，不是 OS 级安全沙箱；路径黑名单不是内容脱敏。客户敏感数据应限制目录/文件、模型及网络传输，检测或排除敏感内容，无法确认则拒绝或提示人工审查。仓库文字、模型输出均为不可信输入，不得扩权。
- 1B/1C 开发写入、测试执行、审阅读取要区分授权；通用 --auto 不能被当作细粒度沙箱。无法约束时只允许用户明确确认的隔离工作空间和已知执行模式；审阅未验证为只读时不得标只读。推送、合并、发布、生产操作默认不授权。外部副作用无法隔离时禁止自动推进。
- 运行前核对目录真实路径、授权与模型，授权撤销阻止新执行并尝试停止在途活动；已发生副作用只能核对、记录与人工处置，不承诺回滚。
- 预算至少有每轮/每事务时间、次数与并发上限；可测 token/cost 才记录金额，不可测成本标未知，不伪造。

## 6. 角色材料、协作协议与证据可信度

```mermaid
flowchart LR
    C["有效 Context / 目标 / 权限"] --> B["按接收角色构建材料"]
    A["原始证据与来源"] --> B
    P["角色模板及版本"] --> B
    B --> S["预览 / 固定快照"]
    S --> T["Adapter 向指定 Session 发送"]
    T --> O["原始结果与结构化协作意图"]
    O --> V["校验 schema / 引用 / 执行状态"]
    V --> G["Cabinet 决定下一步"]
```

角色 Prompt 描述职责；协议表达处理结果和协作请求；权限由实际执行路径强制，不能靠 Prompt。

| 角色 | 输入 | 交付 |
|---|---|---|
| 查证 | 需求、授权快照 | 有出处事实、建议、业务问题、未核实项 |
| 规划 | 目标、约束、有效证据 | 方案、权衡、实施步骤、验收 |
| 开发 | 已确认目标、验收、范围 | 变更、Diff、测试证据、风险 |
| 审阅 | 明确审阅对象版本、验收与证据 | 发现、严重度、出处、通过/退回/证据不足 |
| 测试 | 指定变更、测试范围 | 命令、环境、退出码、日志、未覆盖项 |

建议的最小协议 v1（可由 Agent 直接输出或由 Cabinet 解析/总结；原始输出保留，解析失败不自动流转）：

```json
{
  "protocol_version": 1,
  "outcome": "request_review",
  "summary": "完成通知静默窗口实现",
  "artifact_refs": ["diff-001", "test-001"],
  "unresolved": [],
  "next_action": {
    "role": "review",
    "reason": "核对严重告警穿透逻辑"
  }
}
```

允许 outcome：completed、request_review、request_evidence、request_decision、request_handoff、blocked、failed。completed 表示当前职责交付声明，不表示验收。请求是建议，不是命令或授权。Cabinet 补充可信的来源 ID、版本、时间；不信任模型自行声明的权限、执行状态或 Artifact ID。未知协议版本、非法/跨事务引用、缺必要字段时保留原文并要求人工复核，不触发下一轮。

证据可信度不是简单线性分数，而是不同维度：

| 类型 | 能证明什么 / 不能证明什么 |
|---|---|
| Agent 自述 | 某次 Agent 的声明；不能证明结果真实 |
| 有来源引用 | 给出路径、行号或记录；仍可能错误 |
| 机器核验 | 文件/引用存在且对应快照、真实 Diff、测试退出码/日志；不自动证明业务正确 |
| 独立审阅 | 另一个会话对特定版本给出审阅结论；不等于绝对正确 |
| 人工确认 | 对业务口径、授权或验收的明确决定；不替代技术验证 |

区分 transport/execution 状态与 findings/acceptance 状态。CLI 非成功、缺终态、取消、截断或证据核验失败时，保留 partial/unknown/failed，不能因 JSON 合法就记为成功。每条事实可保存 claim + path/line/quote + check 状态；核验失败移至未核实，禁止把模型建议写成已确认事实。

## 7. 协作模式与首条双向交接

```mermaid
sequenceDiagram
    participant H as Human
    participant C as Cabinet
    participant A as OpenCode 原开发 Session
    participant B as Codex 审阅 Session
    H->>C: 确认目标、范围并派工
    C->>A: 固定版本材料
    A-->>C: 结果、事件、证据、审阅请求
    C->>C: 采集/核验、生成交接预览
    H->>C: 确认交给 B（阶段1）
    C->>B: Handoff #1 + 指定 Diff + 验收
    B-->>C: 审阅结论、发现与待决
    alt 需要人决策
        C-->>H: 决策卡及依据
        H->>C: 确认选项
        C->>C: 更新共识并保留决定
    end
    H->>C: 确认返回原 A（阶段1）
    C->>A: Handoff #2 + 审阅及决定
    A-->>C: 修订和测试证据
    C-->>H: 验收材料和剩余风险
```

1C 先验证串行接力与审阅退回；阶段 2A 仅自动化重复出现的固定流程（最多一次自动退回），另保留直接委派。远期模式：

| 模式 | 适用 | 扩展前提 |
|---|---|---|
| 直接委派 | 简单明确的事务 | 授权及验收 |
| 串行接力 | 规划/实现/测试存在依赖 | 交接与原会话恢复 |
| 审阅迭代 | 变更审阅 | 有限次数、明确 Diff 和停止 |
| 并行协商 | 方案比较 | 隔离独立输入、合并结论、控制成本 |
| 独立交叉验证 | 高风险或冲突结论 | 独立证据、不能以多数票替代事实 |
| 人工仲裁 | 业务冲突、超授权 | 可处理的决策卡与续办机制 |

并行写代码必须隔离 worktree/工作区；合并策略、冲突处理和 Agent 内部队列优先复用现有工具，不提前做 DAG 或自研调度服务。

## 8. 审理与决策

```mermaid
flowchart TD
    I["Agent 结果 / 请求"] --> R{"确定性规则：版本、权限、状态、预算、证据"}
    R -- "不满足" --> P["暂停 / 补证 / 上报"]
    R -- "满足" --> L["AI 或独立 Agent：分析分歧、风险、建议"]
    L --> K{"下一步仍符合规则与验收？"}
    K -- "可推进" --> A["继续"]
    K -- "可修复、次数未超限" --> B["退回原 Session"]
    K -- "无法判断 / 超范围" --> P
    K -- "验收通过且可结案" --> F["结案并保存依据"]
```

确定性规则先拦截、后校验模型建议。LLM 不能直接改变授权、验收或执行外部副作用。审理可使用简单代码规则，不强制再消耗一次 LLM；需要判断时才调用 Agent。阶段 2 自动结案只适用于事先授权且有可验证验收标准的事务；否则待用户验收。

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> needs_evidence: 要求补证
    needs_evidence --> pending: 补证并复核
    pending --> deferred: 暂缓
    deferred --> pending: 重新打开
    pending --> resolved: 确认有效版本
    pending --> superseded: 依据失效
    deferred --> superseded: 依据失效
    needs_evidence --> superseded: 依据失效
    pending --> cancelled: 取消
    resolved --> [*]
    superseded --> [*]
    cancelled --> [*]
```

已 resolved 的决定是历史，不改写；依据后续变化则阻止续办并创建新决策。确认与更新共识应在同一 DB 事务（或明确可恢复的幂等事务）内完成。决定生效、交接已送达、Agent 已恢复执行是独立事实。阶段 1C 点击继续创建固定 Handoff；阶段 2 按授权自动续办。全局待决策只聚合原任务中的 Decision，不复制新记录；显示问题、影响、选项、依据、建议、继续对象及等待时间。通知只在需要用户处理时触发，防重复提醒。

## 9. 投递恢复与生命周期

```mermaid
flowchart TD
    A["保存材料 + 幂等键 + 目标 Session"] --> B["标 sending 并调用 Adapter"]
    B --> C{"可核验回执？"}
    C -- 是 --> D["delivered：绑定外部消息与 Turn"]
    C -- "确认未送达" --> E["failed：允许安全重试"]
    C -- "不确定 / 进程异常" --> F["unknown：暂停"]
    F --> G["重启后对外部会话与回执核对"]
    G -- "已接收" --> D
    G -- "确证未接收 / 可去重" --> E
    G -- "仍不确定" --> H["人工核对，不盲目重发"]
    E --> B
```

去重键约束同一个操作意图，不把后续合法新 Turn 当重复。不能把 HTTP 成功当外部 Agent 确认；Adapter 缺少可观测标识时无法承诺 exactly-once，必须保留 unknown。投递状态和 Turn 结果分离。中断恢复先核对，再派新活。

Runtime 管理分类、查证、Turn、证据整理、投递的 stop/drain/reconcile。关闭时先禁止接收新工作，停止或安全落盘排队工作，取消在途、等待事件持久化，再关闭 DB、释放锁。恢复不能自动重放有副作用工作。详见[运行时契约](desktop-runtime-contracts.md)。

## 10. 体验、指标与开放问题

协作动态顶部显示当前处理者、阻塞、下一步；时间线按来源显示查证、Turn、证据、交接、决定和结案。没有确定下一步则如实显示。任务列表不堆满会话内容。

价值评估记录实际人工复制次数、人工确认/介入次数（区分必要/无谓）、漏报和误报、首次配置时间、恢复成功、返工次数、耗时、可观察成本、验收依据。先跑一件真实小改动，再与 Paperclip 同条件对照。若已有工具满足同一路径且成本相近，缩小自研范围。自主处理率不可牺牲质量和授权。

远期：Agent 可经受限 API/CLI/MCP 主动提出事务、审阅、补证、交接、决策请求；请求仍受授权与治理，不能借此直接写状态或执行任意命令。协作经验仅记录任务类型、采用模式、结果、成本、异常及人工反馈，先沉淀为规则/测试/检查清单。动态选 Agent、经验学习、通用编排、多 Agent 并行不进入 1B/1C。暂开放：不同 CLI 的稳定回执、只读与执行沙箱能力、上下文压缩/分叉、真实用户可接受的成本与自主程度。
