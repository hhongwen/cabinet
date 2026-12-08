# 多模型协作闭环与双方案盲写设计（2026-12-08）

> 目标：消灭用户在多个 Agent / 模型之间「人肉传话」的最大痛点，把 Cabinet 的上层流转对齐到真实研发节奏：
> **读代码讨论出方案（可选双模型盲写对比）→ `/design-review` 异构互审（≤2 轮）→ 人工拍板 → `/ponytail` 开发 → 自动测试 → 异构 `/implementation-review` 自动互搏（≤2 轮）→ 人工验收/提交**。
>
> 原则：复用现有底座（持久 Session、`TaskContext`、`Handoff`、`Artifact`、`Decision`、确定性审理门禁），不造通用 DAG 工作流引擎，不做无人值守自动合并/发布。

---

## 1. 现状缺口与本机实测事实

### 1.1 现有代码的 5 个错位
1. **规划是断头路**：`task-inbox/autopilot.mjs:254` 在 `session.role === 'plan'` 完成后直接 `clearLive` 停住，没有方案审阅与自动修订闭环。
2. **代码审阅只送不回**：`autopilot.mjs:290-355` 在 `changes_requested` 或 `test_failed` 后停下等人手工勾选 `rework`，把纯技术修复又推回人工传话。
3. **禁止只读并发**：`autopilot.mjs:136` 按任务存在任意 `openTurn` 一刀切拦截；`core.mjs:2408` 只允许 `role === 'review'` 设置 `read_only=1`，导致只读 `plan` 无法双模型并行盲写。
4. **缺异构校验与推理档位**：`core.mjs:53-57` 仅 5 个角色（无 `design_review` / `design_review_strong` / `plan_peer`），字段只有 `{ agent, model }`，无推理档位，也没有「审阅方 ≠ 执行方」防自审校验。
5. **技能脱节**：`collaboration.mjs:16-36` 硬编码角色提示词和极简 `REVIEW_OUTPUT`，未接入本机 `~/.agents/skills/` 下的 `design-review`、`ponytail`、`implementation-review`。

### 1.2 本机 CLI 实测事实（2026-12-08）
- **OpenCode**（`opencode run --help`、`opencode models`）：
  - `--model, -m string` 原生格式为 `provider/model#variant`（`opencode models` 输出裸 `provider/model`，拼 `#<effort>` 即可指定档位，如 `#high`、`#max`；若 `model` 已含 `#` 则不重复拼接）。
- **Codex**（`codex exec --help`）：
  - 推理档位原生参数：`-c model_reasoning_effort=<level>`（常用 `low` / `medium` / `high` / `xhigh`）。
  - 结构化输出原生参数：`--output-schema <FILE>`，可用于审阅轮强制返回合法 JSON。
  - 只读持久化：`codex exec -s read-only resume <thread_id>` 支持多轮只读续接。
- **技能文件**：
  - 本机 `~/.agents/skills/{design-review,ponytail,implementation-review}/SKILL.md` 均存在。OpenCode 与 Codex 的 `/slash` 解析机制不完全一致，因此由 Cabinet 统一读取 `SKILL.md` 正文注入派工材料，两端行为一致、零漂移。

---

## 2. 总体流转与人机边界

```mermaid
flowchart TD
    IN["新需求 / 任务卡"] --> MODE{"单方案还是双模型盲写？"}
    MODE -- "常规" --> P1["Lead Plan 会话（读代码 + 可与人多轮讨论）"]
    MODE -- "复杂/高影响（第二刀）" --> BLIND["只读并行：Lead Plan + Plan Peer（同背景、互不可见）"]
    BLIND --> MERGE["主控或强模型：逐条对比、合成一份（标清采纳与未采纳理由）"]
    P1 --> DR_TRG["点击「送方案审阅」"]
    MERGE --> DR_TRG

    DR_TRG --> DR["Design Review（异构 + design-review 技能）"]
    DR -- "仅 must_fix 且轮次 < 2" --> P1_FIX["自动打回原 Plan 会话修订"]
    P1_FIX --> DR
    DR -- "复杂需求开启强模型复核" --> DRS["强模型复核（design_review_strong）"]
    DRS -- "仅 must_fix 且轮次 < 2" --> P1_FIX
    DR -- "pass" --> GATE["人工拍板（写入 TaskContext 锁定方案）"]
    DRS -- "pass" --> GATE
    DR -- "有 need_decision 或超 2 轮" --> DEC1["暂停：呈现待决策项给人拍板"]
    DRS -- "有 need_decision 或超 2 轮" --> DEC1
    DEC1 --> GATE

    GATE -- "人确认开工" --> DEV["Dev 会话（ponytail 技能 + 锁定方案）"]
    DEV --> TEST["自动跑项目测试（若已配置）"]
    TEST -- "失败且轮次 < 2" --> DEV_FIX["自动打回原 Dev 会话修复"]
    TEST -- "失败且已达上限" --> DELIV["交付单：待人工介入"]
    TEST -- "通过/无命令" --> IR["Impl Review（强制异构 + implementation-review 技能）"]
    IR -- "仅 must_fix 且轮次 < 2" --> DEV_FIX
    DEV_FIX --> TEST
    IR -- "有 need_decision 或超 2 轮" --> DELIV
    IR -- "pass" --> DELIV["交付验收单 → 人确认后手动提交/合并"]
```

### 核心不变量
1. **唯一强制人工闸门 =「方案拍板」**（加最终交付确认/提交）；拍板前后的纯技术闭环（`plan ↔ design_review`、`dev ↔ test/impl_review`）默认最多自动往返 **2 轮**，由设置项 `auto_rework_rounds`（整数 `0..3`，默认 `2`，`0` 表示关闭自动打回）控制，不允许无限循环。
2. **明确分流：自动修 vs 叫人**——审阅结果分为 3 类：
   - `must_fix`：明确缺陷、漏实现、冗余、缺测试、设计硬伤。**自动打回触发条件严格限定为：`!parse_failed && need_decision.length === 0 && must_fix.length > 0`**；未超轮次时自动打包 Handoff 打回原会话，不打扰人。
   - `need_decision`：业务取舍、范围争议、需要人拍板的问题。**立即停止自动循环**，展示决策项并等用户选择。
   - `optional`：优化建议（含老格式未标 `severity: 'blocker'` 的普通建议项）。只记录展示，不阻塞、不触发自动打回。
3. **防自审硬校验**：派发 `design_review` / `design_review_strong` / `impl_review` 时，比较上游与审阅方的 `(agent, baseModel)`（去掉 `#variant` 后的模型基名）：
   - 双方均配置了具体模型且 `(agent, baseModel)` 相同时：**强拦截**（优先回退到其他已配置的异构槽位；仍冲突则明确报错提示修改审阅模型）。
   - 双方模型均留空（单工具兜底或离线测试夹具）：不阻断执行，在交付单与审阅记录中标注 `heterogeneous_warning: '未配置具体异构模型，可能存在自审'` 供用户核对。
4. **版本与暂停优先**：需求版本、`TaskContext` 版本、工作区版本变更，或用户触发暂停/接管/`autopilot=false` 时，立即中止自动互搏，沿用现有 `autopilot.mjs` 的 `checkJob` 门禁。

---

## 3. 分刀实施方案

### 第一刀：主干闭环（先消灭 80% 传话）

#### 3.1 角色配置与模型档位（`core.mjs` / `storage.mjs` / 适配器）
- **`agent_sessions.role` 保持不变，新增 `slot` 区分派工槽位**：
  - `AGENT_ROLES = ['plan', 'dev', 'review', 'test']`（`core.mjs:34`）保持不动，避免破坏 `core.mjs` / `server.mjs` / `board.html` 中既有按 `role` 的过滤与校验。
  - `design_review`、`design_review_strong`、`impl_review` 创建 `role = 'review', read_only = 1` 的会话，并用 `slot` 标识具体槽位；`plan_peer` 创建 `role = 'plan', read_only = 1` 的会话，用 `slot = 'plan_peer'` 标识。
- **扩展 `ROLE_DEFAULT_ROLES` 与自动互搏设置**（均存在 `settings` 表，**零设置表迁移**）：
  - `ROLE_DEFAULT_ROLES` 保留已有 `plan`、`dev`、`review`（作为 `design_review` 与 `impl_review` 未配置时的兼容兜底）、`test`、`verification`；新增 `design_review`、`design_review_strong`、`impl_review`、`plan_peer`。
  - 每个槽位结构升级为：`{ agent, model, effort, skill }`，老数据缺 `effort` / `skill` 自动归一化为默认空串或内置技能名（`design_review` / `design_review_strong` → `design-review`，`dev` → `ponytail`，`impl_review` → `implementation-review`）；同步更新 `test-models.mjs:66-72` 对 `role_defaults.plan/dev` 的精确对象断言并补充新字段用例。
  - `settings` 新增 `auto_rework_rounds`（默认 `2`，允许 `0..3`），控制 `plan ↔ design_review` 与 `dev ↔ test/impl_review` 的自动互搏上限；设为 `0` 时完全退回人工点击 `rework`。
- **Schema 迁移（`storage.mjs`：`SCHEMA_VERSION` 26 → 27）**：
  - 在 `agent_sessions` 仅加 2 列（均允许 NULL，老库自动兼容）：
    - `ALTER TABLE agent_sessions ADD COLUMN effort TEXT;`
    - `ALTER TABLE agent_sessions ADD COLUMN slot TEXT;`
  - 会话复用键（`autopilot.mjs:targetSession`）同步比对 `slot` 与 `effort`（允许旧会话 `slot IS NULL` 按原有 `role` 兼容匹配）。
- **CLI 透传**：
  - `opencode-agent.mjs`：`buildOpenCodeRunArgs` 若 `session.model` 非空且不含 `#` 且 `session.effort` 非空，传 `--model ${model}#${effort}`。
  - `codex-agent.mjs`：`runTurn` 若 `session.effort` 非空，追加 `-c model_reasoning_effort=${effort}`（`max` 映射为 Codex 支持的 `xhigh`）；若传入 `opts.outputSchemaPath`，追加 `--output-schema <path>`（开工前用本机小探针核实 `exec` 与 `exec resume` 下参数顺序）。
- **防自审校验（`autopilot.mjs`）**：
  - `checkHeterogeneousReviewer(sourceSession, targetConfig)`：比较 `(agent, baseModel)`（去掉 `#variant` 后的模型基名）。双方均配置具体模型且完全相同时强拦截；若双方均未配模型（`baseModel === ''`），放行但记录 `heterogeneous_warning` 提示。

#### 3.2 技能加载与结构化审阅回执（新模块 `task-inbox/skills.mjs` + `collaboration.mjs`）
- **新建精简模块 `task-inbox/skills.mjs`**（约 60–80 行，无外部依赖）：
  - 从可配置目录（默认 `~/.agents/skills`，支持环境变量 `CABINET_SKILLS_DIR` 覆盖，方便离线测试夹具）读取 `<skill>/SKILL.md`，剥离 YAML frontmatter，做安全路径校验（仅允许 `[a-z0-9_-]`，防目录穿越），并按字节上限截断（如 16KB）。
  - 若技能文件不存在：不崩溃，降级为现有 `ROLE_PROMPTS` 并在事件/交付元数据中标记 `skill_fallback: true`。
- **三分流审阅协议（`collaboration.mjs`）**：
  - 升级 `REVIEW_OUTPUT` 和 `parseReviewResult(text)`，保持 `verdict` 仍为 `'pass' | 'changes_requested'` 且保留兼容字段 `items`（不破坏现有 `delivery.review.verdict` 与 `test-autopilot.mjs:111` 契约），同时输出三分流字段：
    ```json
    {
      "verdict": "pass | changes_requested",
      "summary": "1-3 句白话结论",
      "must_fix": [{ "severity": "blocker", "file": "...", "summary": "..." }],
      "need_decision": [{ "question": "...", "options": ["..."], "impact": "..." }],
      "optional": [{ "file": "...", "summary": "..." }]
    }
    ```
  - 兼容与保守边界：
    - `verdict === 'pass'` 仅在合法 JSON 且 `must_fix`、`need_decision`、旧 `items` 均为空列表时成立（缺字段如 `{"verdict":"pass"}` 仍判 `changes_requested` + `parse_failed: true`）。
    - 老格式 `{ verdict: 'changes_requested', items: [...] }` 中，仅 `severity === 'blocker'` 归入 `must_fix`，无 `severity` 或 `warning` 归入 `optional`（保证现有「仅建议优化命名」类用例停在交付单等待知悉签字，不误触发自动打回）。
    - 若 JSON 解析失败或字段不合法 → `verdict: 'changes_requested'` 且 `parse_failed: true`（停下交给人看原文，**绝不误判为 `pass`，也不盲目自动打回**）。
    - Codex 审阅时可将对应 JSON Schema 写到临时文件并通过 `--output-schema` 传入，保证输出结构稳定。
  - 审阅材料增强（`server.mjs:materialForTask` / `collaboration.mjs:buildMaterialPreview`）：
    - **方案审阅**传入：任务原文/共识 + 待审 `plan` Turn 全文（及上次审阅意见若有）+ `design-review` 技能正文。
    - **实现审阅**传入：已锁定的定稿方案（来自 `TaskContext`）+ 当前 Diff + 项目测试结果 + `implementation-review` 技能正文。

#### 3.3 两段有界自动互搏状态机（`autopilot.mjs` + `server.mjs`）
- **阶段 A：方案审阅闭环（新增入口 `POST /api/tasks/:id/review-plan`）**
  - 前置：任务至少有一个已完成的 `plan` Turn（用户在与 `plan` 多轮讨论满意后点击「送方案审阅」，可选勾选「复杂需求·追加强模型复核」）。
  - **Lead `plan` 会话持久性边界**：第一刀的 Lead `plan` 沿用现有持久 `plan` Session（保证多轮讨论与审阅打回后能在原上下文修订；Codex 本身可用 `-s read-only` 持久续接，OpenCode 保持现有持久 Session 并在角色约束中禁止写文件，不套用每轮重置 `external_session_id` 的临时快照）。
  - 流程（在 `autopilot` 后台 job 内执行，复用现有 `handoffs` 记录每次传话，`maxRounds = settings.auto_rework_rounds`）：
    1. 构造方案审阅材料（含 `design-review` 技能），校验审阅模型与 `plan` 会话异构，发送给只读 `design_review` 会话（`role='review', slot='design_review', read_only=1`；未配置 `design_review` 时回退到现有 `review`）。
    2. 解析三分流回执：
       - 若 `parse_failed` 或 `need_decision` 非空 → 落盘方案审阅结果 Artifact（`kind: 'plan_review'`），对 `need_decision` 写入待决策卡（复用 `core.createDecision`；因 `core.mjs:3626` 强校验至少 2 个选项，若审阅输出的 `options` 少于 2 项须自动补齐兜底选项如「按当前方案继续 / 按审阅建议调整」，避免抛错），暂停等用户拍板。
       - 若 `!parse_failed && need_decision.length === 0 && must_fix.length > 0 && round < maxRounds` → 自动构造 Handoff 发回**原 `plan` 会话**修订；修订完成后自动再送回**原 `design_review` 会话**复核（`round++`）。
       - 若已达 `maxRounds` 仍有 `must_fix` → 停下，展示两方最新结果等待人裁决。
       - 若 `verdict === 'pass'`（或仅 `optional`）且勾选了强模型复核（尚未复核）→ 送 `design_review_strong`（`role='review', slot='design_review_strong', read_only=1`）做一轮复核（若打回仍计入同一 `round` 上限，不无限循环）。
       - 最终通过 → 停在「方案已过审，待拍板」，用户一键点「拍板并开始开发」（沿用 `POST /api/tasks/:id/dispatch` + `planTurnId`，自动把定稿方案写入 `TaskContext` 并带上 `ponytail` 技能发给 `dev` 会话）。
- **阶段 B：开发与实现审阅自动互搏（升级现有 `autopilot.mjs:turnFinished`）**
  - 现状：`dev` Turn 完成 → 跑测试 → 送一次 `review` → 停下。
  - 升级后（在同一次 `begin(id, ...)` 后台 job 内循环；因 `jobs.has(id)` 为真，`runner` 触发的内层 `turnFinished` 不会重入；且 `agent.mjs:406-448` 已保证 `recordTurnDiff` 与释放 `workspaceWriters` 在 `started.done` resolve 之前完成，无竞态）：
    - 维护 `currentDevTurn = turn` 与 `round = 0`（上限 `maxRounds = settings.auto_rework_rounds`，记录到 delivery artifact 的 `rounds` / `history`）：
    - **测试失败**：若 `round < maxRounds` → 直接把失败命令 + 尾部日志打包 Handoff 发回**原 `dev` 会话**修复，等待 `reworkStarted.done` 返回新的 `currentDevTurn` 并重新采集其 Diff，继续下一轮（`round++`）；超轮次或 `maxRounds === 0` 则落盘 `state: 'test_failed'` 交给人。
    - **实现审阅**：校验异构后送 `impl_review`（`role='review', slot='impl_review', read_only=1`，未配时兜底 `review`；材料含 `implementation-review` 技能 + 定稿方案 + 当前 Diff + 测试证据）：
      - `pass` → 落盘 `state: 'ready'`，出交付验收单。
      - `!parse_failed && need_decision.length === 0 && must_fix.length > 0 && round < maxRounds` → 自动把 `must_fix` 打包 Handoff 发回**原 `dev` 会话**修复，等待新 `currentDevTurn` 完成后重跑测试并复审（`round++`）。
      - 其余情况（`parse_failed`、有 `need_decision`、仅有 `optional`/旧建议项、或已达 `maxRounds`）→ 停下，落盘 `state: 'changes_requested'`（若有 `need_decision` 同步挂决策项，并同样保证 `options.length >= 2` 的兜底补齐），交给人拍板或手工选择 `rework` / 知悉签字。
    - **关键落盘绑定**：循环结束后，**必须使用最后一次执行的 `currentDevTurn`**（而非第 0 轮初始 `turn`）调用 `record(id, currentDevTurn, info)`，确保 `tasks.delivery_turn_id` 与最新 `diff_id` 一致、后续 `signOff` 校验正常通过。
  - **重启恢复与防重**：每轮打回都通过 `handoffs` 落库并使用稳定幂等键（如 `autopilot-plan-review:<planTurnId>:r<n>`、`autopilot-dev-rework:<devTurnId>:r<n>`），防止重启后盲目重发。
- **入口减重**：
  - 允许新任务在不强制等待独立 `verification` / 填澄清表的前提下，一键启动 `plan` 会话直接读代码讨论（保留现有查证入口为可选，不破坏已有 `test-verification` / `test-autopilot` 回归）。

#### 3.4 UI 调整（`board.html`，遵守 `task-inbox/STYLE.md`）
- **设置页角色默认表**（`board.html:5000-5052`）：
  - 扩展行：`规划`、`盲写对照`、`方案审阅`、`强模型复核`、`开发`、`实现审阅`、`测试`、`查证`。
  - 每行增加精简的「档位（effort）」选择/输入（默认 / low / medium / high / max）和「技能」展示/覆盖。
- **任务抽屉概览**（`board.html:6163-6402`）：
  - `plan` 完成后，`drFlowPlan` 新增主动作：**「送方案审阅」**（附「复杂需求·追加强模型复核」勾选），保留「直接拍板并开发」作为简单任务快捷路径。
  - 自动互搏进行中，`drFlowProgress` 明确展示当前阶段和轮次（如「方案审阅互搏 · 第 1/2 轮」「实现审阅修复 · 第 2/2 轮」）及「停止」按钮。
  - 方案过审或超轮次停下时，展示审阅结论、必改/待决项与「拍板并开始开发」按钮；交付单展示自动互搏轮次摘要和剩余 `optional` / 未决项。

---

### 第二刀：双 Agent 盲写方案 + 逐条对比合成

在第一刀主干跑稳后紧接着实施，改动面很小：

1. **只读 `plan` 并发解禁（`core.mjs` / `agent.mjs` / `autopilot.mjs`）**：
   - `core.mjs:2408`：允许 `role === 'plan'` 与 `role === 'review'` 持久化 `read_only = 1`。
   - `agent.mjs:158-201`：
     - 放宽 `forceReadOnly` 与 `isolatedReview`（重命名为 `isolatedReadOnly`）覆盖 `plan` + `read_only = 1`。
     - 只读会话不占用 `workspaceWriters` 锁，允许同一任务并发跑 Lead `plan` 与只读 `plan_peer` 会话。
     - **OpenCode 只读持久性处理**：`plan_peer`（单轮盲写，不需跨轮续接）直接复用现有 `prepareReadOnlyWorkspace` 隔离快照（`read_only = 1`，零写入风险且天然不锁工作区）；Lead `plan` 保持第一刀的持久 Session 语义，不因盲写丢失多轮讨论上下文。
   - `autopilot.mjs:136`：盲写派发允许并发启动 Lead `plan` 与只读 `plan_peer`（写模式 `dev` 仍保持严格单写互斥）。
2. **盲写对比编排（新增入口 `POST /api/tasks/:id/blind-plan`）**：
   - 冻结同一份任务背景快照（`TaskContext` + 原始需求 + 可选补充说明），**同时**启动 Lead `plan` 会话与异构 `plan_peer` 会话（彼此输入完全不含对方信息）。
   - 两个 Turn 均 `completed` 后，自动触发一次**合成 Turn**（默认回到 Lead `plan` 会话，或可选交给 `design_review_strong` 强模型）：
     - 固定要求输出：**逐条对比两份方案、合成一份推荐方案，并明确标出每条「采纳了谁的 / 没采纳的为什么 / 仍需人拍板的分歧」**。
   - 结果落盘为 `kind: 'plan_synthesis'` Artifact（记录两份原 Turn ID 与合成 Turn ID），前端展示「合成方案与采纳理由」，两份原文默认折叠可随时展开。
   - 合成完成后无缝接入第一刀的「送方案审阅」或直接「人工拍板」。

---

## 4. 明确不改的范围（防范围蔓延）

- **不做**通用可视化流程编排器 / 任意节点 DAG。
- **不做**无人值守自动 `git commit` / `push` / `merge` / 上线发布（仍停在交付验收单由人把关）。
- **不做**并行写代码与多 worktree 自动冲突合并（只有只读 `plan` 支持并行）。
- **不破坏**已有 `tasks` / `verifications` / `decisions` / `review_cases` 的外部 API 契约与现有回归测试。

---

## 5. 测试与验收计划

- **单元测试（离线假适配器，零外部网络）**：
  - `skills.mjs`：读取本机/夹具 `SKILL.md`、剥离 frontmatter、缺失降级、路径穿越拦截。
  - `opencode-agent.mjs` / `codex-agent.mjs`：`effort` 参数拼接（含 `#variant` 不重复拼、`-c model_reasoning_effort=...`、`--output-schema`）。
  - `collaboration.mjs`：三分流 `parseReviewResult`（`pass` / `must_fix` / `need_decision` / 非法 JSON 保守停下 / 兼容旧格式）。
  - `autopilot.mjs`：
    1. 防自审校验（同 Agent 同 Model 拦截，换档位仍拦截）。
    2. 方案审阅自动互搏：第 1 轮 `must_fix` 自动打回原 `plan` → 第 2 轮 `pass` 停在拍板；超 2 轮停下；遇 `need_decision` 立即停下生成决策卡。
    3. 开发审阅自动互搏：测试失败自动回 `dev` 修 → 通过后审阅 `must_fix` 自动回 `dev` 修 → 第 2 轮 `pass` 出交付单；遇 `need_decision` 或超 2 轮停下。
    4. 第二刀盲写对比：两个只读 `plan` 并发完成 → 彼此输入互不包含 → 自动合成并保留两份原文引用。
- **回归与样式检查**：
  - 既有 `test-autopilot.mjs` 的手动 `rework` 用例显式配置 `auto_rework_rounds: 0` 保留原有手工退回覆盖，并新增 `auto_rework_rounds: 2` 的自动互搏全链路用例。
  - 全量 `npm test`（含 `style-audit.mjs` 0 error）与受影响的 Playwright E2E（`role-settings.spec.mjs`、`autopilot.spec.mjs`、`review.spec.mjs`）。
- **开工前 CLI 小探针**：
  - 探针 1（✅ 已实测通过）：本机 `opencode run --format json --archived --model magpie/auto/deepseek-v4.1-flash#max` 正常返回。
  - 探针 2（待实测）：本机 Codex `exec` 与 `exec resume <id>` 搭配 `-c model_reasoning_effort=high` 和 `--output-schema <file>` 的参数顺序与返回结构。
- **真实双 Agent 端到端验证**：
  - 用一个真实本地小需求走通：OpenCode 规划 → Codex `/design-review` 自动互搏 → 拍板 → OpenCode `/ponytail` 开发 → Codex `/implementation-review` 自动互搏 → 交付单。
