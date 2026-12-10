# Cabinet 前端弹窗与抽屉可用性改造方案（2026-12-09）

> 目标：在**不改动后端业务模型与 API 契约、不重写主看板/表格/侧栏**的前提下，分阶段解决 Cabinet 现有弹窗和任务抽屉中「窄弹窗硬塞长表单」「控件缺标签/分不清边界」「内部工程概念平铺」「多套保存机制混淆」等可用性问题。
>
> 执行方式：由 Codex（`gpt-6.2-sol`，`model_reasoning_effort=high`）按阶段 1 → 5 逐项落实；**每完成一个阶段必须通过 `node task-inbox/style-audit.mjs` 与对应 Playwright E2E 测试，再进入下一阶段。**

---

## 全局硬约束（每个阶段必须遵守）

1. **严格遵守 [task-inbox/STYLE.md](../../task-inbox/STYLE.md) 与样式体检**：
   - 修改 `task-inbox/board.html` 后，`node task-inbox/style-audit.mjs` 必须 **0 error**（退出码 0）。
   - 特别注意常见雷区：
     - 新增或修改任何按钮，必须归入按钮总则池，不得自写 `background: linear-gradient(...)` 或脱离总则池给按钮配色/描边；
     - 白字橙底主按钮必须用 `--orange-cta`，禁止 `--orange`；橙色禁止当文字色（用 `--accent-text`）；
     - 禁止在 `:root` 外硬编码颜色、禁止无用 CSS 类或重复顶层选择器、字号不小于 `10px`、圆角只走 `--radius-*` 阶梯、`z-index` 遵守分层表；
     - 动态插入自定义 `<select class="sel-native">` 后，必须调用 `buildSels(container); selSync();` 否则下拉菜单为空。
2. **仅改前端呈现与交互（`task-inbox/board.html`）及配套 E2E 用例（`tests/e2e/*.spec.mjs`）**：
   - 不修改 `core.mjs` / `server.mjs` / `storage.mjs` 的数据结构或接口路径。
   - 保持键盘可达性（`Enter`/`Space`/`Esc`、焦点归位）和窄屏（`< 1100px` / `< 900px`）响应式不溢出。
3. **保留既有交互契约与稳定选择器**：
   - 尽量保留原有 `id` 和 `data-*` 属性；若因分 Tab 导致某控件不在默认首屏可见，须在同一阶段同步更新受影响的 E2E 测试，确保整套 E2E 全绿。

---

## 阶段 1：设置弹窗（`#cfg`）重构

### 现状问题
- [board.html#L1379-L1384](../../task-inbox/board.html#L1379-L1384)：`#cfg` 共用通用 `440px` 窄 `<dialog>`，垂直堆叠了全局模型、9 个角色 × 4 控件（36 个输入框）、互搏轮数、版本化 Prompt 编辑器、Agent 能力登记、自动分类开关、三层套娃的飞书接入和项目列表。
- [board.html#L1708-L1712](../../task-inbox/board.html#L1708-L1712)、[L5100-L5140](../../task-inbox/board.html#L5100-L5140)：「角色默认模型」每个角色拆两行，行内与行间均为 `6px`，无分隔线/卡片边界、无列标题，`62px` 角色名列把 `审阅（兜底）` 挤成两行。
- [board.html#L2295-L2393](../../task-inbox/board.html#L2295-L2393)：弹窗内混着 3 套保存语义（底部全局「保存」、Prompt「保存新版本」、飞书群逐行「保存绑定」）以及只读诊断区。

### 改造要求
1. **独立加宽 + 分页签**：
   - 给 `#cfg` 独立宽度：`width: min(760px, calc(100vw - 24px))`（窄屏自动贴边，不出现横向滚动条）。
   - 在标题下方增加 4 个清晰页签（复用 `.doc-tab` 材质，避免造新按钮材质）：
     1. `常规与模型`（默认选中，`data-cfg-tab="general"`）：模型通道、全局模型、收下时自动分类开关、自动互搏轮数、只读「Agent 能力登记」（独立卡片视觉，明确标为只读诊断）。
     2. `角色与 Prompt`（`data-cfg-tab="roles"`）：角色默认模型表 + 角色 Prompt（版本化）。
     3. `飞书接入`（`data-cfg-tab="feishu"`）：去掉最外层 `<details id="feishuSettings">` 套娃，直接展示飞书基础配置、测试连接、开放平台权限清单（保留折叠）和群绑定区；并在打开该 Tab 时触发原 `feishuSettings` 展开时的状态轮询与绑定加载逻辑（切换离开或关闭弹窗时清理定时器）。
     4. `项目管理`（`data-cfg-tab="projects"`）：项目列表 `#projList` + `+ 新建项目` 按钮。
2. **重做「角色默认模型」排版**：
   - 分为两组展示：
     - **核心角色**（默认直接可见）：`规划 (plan)`、`开发 (dev)`、`方案审阅 (design_review)`、`实现审阅 (impl_review)`；
     - **进阶与兜底角色**（放进一个 `<details class="cfg-role-more">` 折叠块，标题标出条数及已自定义条数；若其中任意角色已有非空配置或用户展开过则保持展开）：`盲写对照 (plan_peer)`、`强模型复核 (design_review_strong)`、`审阅（兜底） (review)`、`测试 (test)`、`查证 (verification)`。
   - **宽屏单行表格式排版**（带清晰表头：`角色 | Agent | 模型 | 推理档位 | 技能`）：
     - 角色名列至少 `96px` 且 `white-space: nowrap`，彻底消灭 `审阅（兜底）` 折行；
     - 每行之间加浅分隔线或轻微底色区分，一眼分清行边界；
     - 窄屏（`< 640px`）自动退化为带外框卡片的两行布局，并给每个子项补可见小标签。
   - 保留所有原有 input/select 的 `id`（如 `#c-rd-dev`）、`data-role`、`data-role-effort`、`data-role-skill`，确保 `collectRoleDefaults()` 与后端字段完全不变。
3. **理清保存语义**：
   - 「角色 Prompt（版本化）」放入带标题和浅框的独立分区，明确注明「独立保存为新版本，无需点击底部保存」。
   - 「飞书接入」中的「群绑定」区块注明「请先保存上方 App ID / Secret，再刷新群列表；群绑定按行即时保存」。
   - 底部 `.dlg-foot` 维持「取消 / 保存」，只负责保存全局设置（常规、角色默认、飞书基础配置）。

### 受影响测试与验收
- 同步更新以下 E2E（适配点击对应 Tab）：
  - `tests/e2e/role-settings.spec.mjs`（`#c-capabilities` 在常规 Tab，`#c-role-prompt` 在角色 Tab）
  - `tests/e2e/workflow.spec.mjs`（填 `#c-rd-dev` 前切到角色 Tab）
  - `tests/e2e/project-verify.spec.mjs`（点 `#projList` 前切到项目管理 Tab）
- 验收命令：
  ```bash
  node task-inbox/style-audit.mjs
  npx playwright test tests/e2e/role-settings.spec.mjs tests/e2e/workflow.spec.mjs tests/e2e/project-verify.spec.mjs tests/e2e/style.spec.mjs
  ```

---

## 阶段 2：项目编辑弹窗（`#projDlg`）整理

### 现状问题
- [board.html#L2402-L2464](../../task-inbox/board.html#L2402-L2464)：`#projDlg` 仍锁在 `440px` 窄框，8 组字段偏挤；底部 `归档项目 / 删除 / 取消 / 保存` 4 个按钮排得很紧。
- [board.html#L2443](../../task-inbox/board.html#L2443)：`#p-verify-modelSlot` 没有任何 `<label>`，填入值后完全看不出用途；且未勾选 `#p-verify` 时仍然可编辑，状态语义不清。
- [board.html#L9295-L9298](../../task-inbox/board.html#L9295-L9298)：从设置弹窗点进项目编辑时会关掉 `#cfg`，编辑完关闭 `#projDlg` 后不会回到设置弹窗，连续维护多个项目很断层。

### 改造要求
1. **加宽与字段分组**：
   - 给 `#projDlg` 设置 `width: min(560px, calc(100vw - 24px))`。
   - 为「只读查证模型」补上可见标签 `<label for="p-verify-model">查证模型（选填）</label>`；将其包在独立容器内，当 `#p-verify` 未勾选时自动折叠隐藏（或禁用置灰），勾选后立即可填（确保新建项目添加目录自动勾 `#p-verify` 时同步展开）。
   - 优化 `.dlg-foot` 按钮分布：左侧放次要/危险动作（`归档项目`、`删除`），右侧放 `取消`、`保存`，中间用 `margin-right: auto` 拉开。
2. **保持设置流连贯**：
   - 记录打开 `#projDlg` 前 `#cfg` 是否处于打开状态（如 `reopenCfgAfterProj` 标志）；若是，则在 `#projDlg` 保存、删除、归档或取消关闭后，自动重新打开 `#cfg` 并停留在「项目管理」Tab。若是从侧栏 `+` 打开，则关闭后不弹出 `#cfg`。

### 受影响测试与验收
- 检查 `tests/e2e/project-verify.spec.mjs`（注意：若保存后重新打开 `#cfg`，测试里第二轮 `await page.click('#settingsBtn')` 可能遇到 `#cfg` 已打开从而遮挡 `#settingsBtn`！**务必确认**：仅在「点取消」时回退 `#cfg`，或者在保存/归档/删除成功后回到 `#cfg` 并让 `project-verify.spec.mjs` 适配，或者更好——只有从 `#cfg` 点编辑/新建且用户点「取消」或点「保存」时才回 `#cfg`，并同步更新 `project-verify.spec.mjs` 让流更自然）。
- 验收命令：
  ```bash
  node task-inbox/style-audit.mjs
  npx playwright test tests/e2e/project-verify.spec.mjs tests/e2e/style.spec.mjs
  ```

---

## 阶段 3：任务抽屉「概览」交办区与方案操作条降噪

### 现状问题
- [drClarifyBlock](../../task-inbox/board.html#L6360-L6400)：`.flow-actions` 里把 7 个不同层级控件（`确认并交办开发` + 开发模型原生 `<select>` + `先出方案` + 规划模型原生 `<select>` + `双模型盲写` + `强模型交叉合成` + `直通开发`）混在一起自动换行。
- [drFlowPlan](../../task-inbox/board.html#L6519-L6528)：`送方案审阅` + `复杂需求·追加强模型复核` + `直接拍板并开发` + 开发模型原生 `<select>` + `查看规划会话` 挤在同一条 `.flow-actions` 里。
- [drFlowModel](../../task-inbox/board.html#L6348-L6358)：使用未套壳的原生 `<select class="flow-model">`，缺可见标签且与全站 `.sel--inline` 风格不一致。

### 改造要求
1. **交办区分层（主动作 + 高级派工选项）**：
   - 第一行（`.flow-actions`）只留高频主动作：`确认并交办开发`（主按钮）、`先出方案`、`直通开发`。
   - 第二块放一个轻量的 `<details class="flow-adv">`（摘要如 `高级派工与模型覆盖`）：
     - 放「双模型盲写」按钮 + `强模型交叉合成` 复选框；
     - 放带可见标签的「开发模型」和「规划模型」选择器（套 `.sel-native` `data-sel="inline"` + `buildSels` / `selSync`，与全站一致）。
   - 注意保留 `drClarifyBlock` 重绘时的 `<details>` 展开状态记忆（[L6660-L6664](../../task-inbox/board.html#L6660-L6664) 已有按 `summary` 文本记忆展开态的机制，直接受益）。
2. **方案区操作条分层**：
   - 动作行只留按钮：`送方案审阅`（或 `重新送审`）、`拍板并开始开发`（或 `直接拍板并开发`）、`查看规划会话`。
   - 将 `复杂需求·追加强模型复核` 复选框与带标签的「开发模型」选择器收进紧凑的次级选项行（或折叠块），不再夹在两个主按钮中间。
3. **保持按钮可访问名不变**：
   - 确保 `确认并交办开发`、`先出方案`、`直通开发`、`直接拍板并开发`、`拍板并开始开发`、`送方案审阅`、`确认验收完成`、`知悉审阅意见并确认验收`、`将选中项退回开发修复` 等文案不变，不破坏既有 E2E。

### 受影响测试与验收
- 验收命令：
  ```bash
  node task-inbox/style-audit.mjs
  npx playwright test tests/e2e/autopilot.spec.mjs tests/e2e/workflow.spec.mjs tests/e2e/style.spec.mjs
  ```

---

## 阶段 4：任务抽屉信息架构与受控审理区整理

### 现状问题
- [board.html#L2507-L2538](../../task-inbox/board.html#L2507-L2538)：改优先级 / 所属项目 / 任务状态藏在 `···` → `任务属性与关系` 这个不在顶栏 Tab 里的隐藏视图（`drTab = 'more'`）里，进入后 3 个 Tab 全灭，日常改卡极绕。
- [buildSections](../../task-inbox/board.html#L5920-L5994)、[L7594-L7597](../../task-inbox/board.html#L7594-L7597)：「查证与验收」Tab 塞了约 10 个折叠区（从原始描述、图片、附件到仓库查证、共识、产物、角色材料预览、协作动态、待决策、受控审理），名不副实、一长串手风琴。
- [reviewSection](../../task-inbox/board.html#L6960-L6962)：「受控审理」折叠头 `.sect-h` 右侧一次塞 4 个按钮，易折行挤压标题。
- [L6262](../../task-inbox/board.html#L6262)：`1B-2 只预览，不发送` 这类内部开发阶段代号直接暴露给用户。

### 改造要求
1. **高频属性上移到抽屉头部直达**：
   - 将 `#drFields`（优先级 `#drPri`、所属项目 `#drProj`、任务状态 `#drStatus` 三个紧凑行内下拉）移出隐藏的 `#drManage`，直接固定展示在抽屉头部 `#drMeta` 位置（替代原来只能看不能点的纯静态优先级/项目 tag，保留「未判断 · 重试」按钮和被合并只读提示 `#drLock`）。
   - 这样点开任何任务卡，无需进 `···` 即可直接改优先级、切项目、改状态；`#drManage` 只留 `撤销合并`、`删除任务` 以及关系/运行等低频管理项。
2. **「查证与验收」Tab 更名并内部分组**：
   - 保留 `data-dr-tab="materials"` 不变（保证 5 个 E2E 用例选择器零破坏），将 Tab 显示文案改为更准确的 `资料与验收`。
   - 在 `materials` 视图内按 3 个清晰分组插入轻量的分组小标题（如 `.sect-group-h`）：
     - `需求与资料`：原始描述、图片、附件、整理后的需求
     - `查证与产出`：仓库查证、当前共识、产物、协作动态
     - `决策与审理`：待决策、受控审理
   - 将偏调试向的 `角色材料预览` 归类到 `more` 视图（`··· → 角色材料预览` 入口本来就指向它，更新该菜单项 `data-dr-go="more"` 即可；同时确认没有任何 E2E 在 `materials` 下直接找它，若有则保留在底部并默认折叠）。
3. **受控审理标题栏减负 & 清理开发代号**：
   - 将 [reviewSection](../../task-inbox/board.html#L6960-L6962) 未建案例时 `.sect-h` 里的 4 个按钮移入 `.sect-b` 内的 `.dec-act` 按钮条，标题栏只留标题文字。
   - 把 `1B-2 只预览，不发送` 改为 `按角色汇总目标、共识、查证与证据材料；仅生成预览，不会发送给 Agent。`。

### 受影响测试与验收
- 检查 `tests/e2e/board.spec.mjs`、`tests/e2e/evidence.spec.mjs`、`tests/e2e/verification.spec.mjs`、`tests/e2e/decision.spec.mjs`、`tests/e2e/review.spec.mjs`、`tests/e2e/relations.spec.mjs`、`tests/e2e/attachments.spec.mjs`、`tests/e2e/inbox2b.spec.mjs`、`tests/e2e/style.spec.mjs`。
- 验收命令：
  ```bash
  node task-inbox/style-audit.mjs
  npx playwright test tests/e2e/board.spec.mjs tests/e2e/evidence.spec.mjs tests/e2e/verification.spec.mjs tests/e2e/decision.spec.mjs tests/e2e/review.spec.mjs tests/e2e/relations.spec.mjs tests/e2e/attachments.spec.mjs tests/e2e/inbox2b.spec.mjs tests/e2e/style.spec.mjs
  ```

---

## 阶段 5：全局待决定、关系弹窗与「会话」Tab 收尾

### 现状问题
- [board.html#L2466-L2475](../../task-inbox/board.html#L2466-L2475)：`#decDlg` 宽仅 `440px`，顶部提示文案带开发术语「`聚合原任务里的 Decision，不复制业务记录；同一问题只显示一条。`」。
- [board.html#L8507-L8705](../../task-inbox/board.html#L8507-L8705)：合并 / 加前置 / 挂父卡弹窗把候选硬截断为 `.slice(0, 20)` 且没有搜索框，任务一多选不到目标卡。
- [initAgentQuick](../../task-inbox/board.html#L7174-L7186) 与 [drStartAgent](../../task-inbox/board.html#L7516-L7518)：
  - 快捷启动条与 `新建会话` 按钮并排，职责区分不清；
  - `#agentQuickModel` 与 `#agent-model` 两个模型输入框缺少右侧 `.combo-toggle` 箭头，和设置页的模型框外观不一致。

### 改造要求
1. **全局待决定弹窗（`#decDlg`）**：
   - 加宽至 `min(560px, calc(100vw - 24px))`。
   - 提示文案改为面向用户的话：`汇总所有任务中待确认的决策与审理事项，点击任意一条跳转处理。`。
2. **关系选择弹窗加搜索、去 20 条硬截断**：
   - 在 `drStartMerge`、`drAddDep`、`drSetParent` 中去掉 `.slice(0, 20)` 的死截断（保留全量合法候选，在 `.rel-picks` 滚动列表顶部增加一个轻量过滤框，按标题或项目名实时筛选，过滤时保留已勾选项不丢失）。
3. **「会话」Tab 与新建会话弹窗统一控件与语义**：
   - `#agentQuickModel` 和 `#agent-model` 统一改用 `comboMarkup(...)`（带 `.combo-toggle` 展开箭头），与设置页模型框保持完全一致的交互与外观。
   - 把 `#agentList` 顶部的 `新建会话` 按钮文案调整为 `自定义新建…`（保留 `data-agent-new="1"` 和 `title="自定义 Agent、角色与工作目录"`），让用户一眼区分「顶部快捷启动（直接用项目主目录）」和「自定义新建（选目录/Agent）」。

### 受影响测试与验收
- 验收命令：
  ```bash
  node task-inbox/style-audit.mjs
  npx playwright test tests/e2e/agent-dialog.spec.mjs tests/e2e/session.spec.mjs tests/e2e/relations.spec.mjs tests/e2e/inbox2b.spec.mjs tests/e2e/style.spec.mjs
  ```

---

## 全量最终验收

所有 5 个阶段完成后，统一执行：

```bash
node task-inbox/style-audit.mjs
npm run test:offline
npx playwright test
```

---

## 复核后补充调整（2026-12-10）

基于实现评审结论，补充落实了以下最终微调：
- **样式规范同步**：在 `task-inbox/STYLE.md` 补齐 440 / 520 / 560 / 760 四档弹窗宽度及设置页分页签与保存边界规则，并同步移除 `STYLE.md` 与 `style-audit.mjs` 中无实现的 `z-index: 70`。
- **角色表技能列宽**：桌面端放宽至 `156px`，确保 `implementation-review` 完整可见且 768px / 1280px 无横向溢出。
- **读取设置失败保护**：`GET /api/settings` 失败时弹窗内报错、禁用保存按钮并在提交时拦截，避免覆盖清空已有 `role_defaults` 与 `feishu` 配置。
- **抽屉菜单与分组校准**：`···` 菜单入口由「任务属性与关系」更名为「关系与管理」；「角色材料预览」归入「查证与产出」分组末尾（位于「决策与审理」之前），保留菜单直达与默认折叠。
