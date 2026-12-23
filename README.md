# Cabinet

> 内阁，也是文件柜。

**Cabinet 是个人的 Agent 协作与审理工作台。**
你交代目标、验收标准和授权范围。Cabinet 的目标是让你已有的 Agent 接力处理，记录成果和证据，并在需要你决定时呈上问题和选项。

默认打开**工作台**，按任务汇总待处理、待验收、执行中和最近完成的事项。点击问题可直接进入决定，点击交付可核对文件、测试和审阅结论。底栏可随时录入任务。「全部任务」保留看板和表格，也可以用 `/#board` 直接打开原视图。

工作台每件任务只列一次，优先展示当前要处理的问题。「待决定」按去重后的决定和待确认审理记录计数，两者数量可能不同。接口失败时会标注过期或未知，可在页面重试。离开摘要依据本机记录的离开时间和当前任务时间戳生成，包含人工修改，不代表 Agent 执行次数。详见[工作台验收记录](docs/plans/2026-12-12-workspace.md)。

有执行轮次的任务可在详情概览展开 **AI 协作报告**，查看已采集的用量、并行时间和返工类别。旧任务缺失数据不补算。详见[实验结果与下一轮计划](docs/plans/2026-12-12-collaboration-report.md)和[结构化记录](docs/experiments/CAB-EXP-002.json)。

规划完成后可在概览检查普通审阅和强复核配置。详见[送审与开发前检查](docs/plans/2026-12-14-review-preflight.md)。

**任务是事务载体，协作与审理是核心。** 人负责目标和必要决策；Cabinet 负责协调、核验、上报和结案；Agents 负责执行。1B～2B 的本地实现与隔离验收已完成，安装包已构建并从 DMG 内应用跑通真实双 Agent 闭环；真实业务事务、签名/公证和 Paperclip 对照仍待外部条件。

```mermaid
flowchart LR
    H["人：目标/授权"] --> C["Cabinet：协作与审理"]
    C <--> A["独立 Agents"]
    A --> E["结果和证据"]
    E --> C
    C --> D["授权内继续 / 结案"]
    C --> Q["需要人决定"]
    Q --> H
```

- [协作与事务审理架构](docs/architecture/collaboration-governance.md)：分层、对象关系、授权、版本链、协作协议、审理与恢复
- [2026-12-02 实施计划](docs/plans/2026-12-02-collaboration-delivery.md)：阶段拆分、优先级、验收门禁与真实任务对照

- 路线图与技术判断 → [ROADMAP.md](ROADMAP.md)
- Electron 桌面客户端重构规划（B′）→ [docs/plans/desktop-migration.md](docs/plans/desktop-migration.md)
- 桌面运行时契约（D1A：Runtime / Data / Instance / Agent / Security）→ [docs/architecture/desktop-runtime-contracts.md](docs/architecture/desktop-runtime-contracts.md)
- 阶段 1A 实施计划（持久 Agent Session）→ [docs/plans/2026-11-24-session-1a-implementation.md](docs/plans/2026-11-24-session-1a-implementation.md)
- Session / 交接 / 协作实施规划 → [docs/session-collaboration.md](docs/session-collaboration.md)
- 卡片关系（合/拆/层级/依赖）与表格视图 → [docs/relations-and-table.md](docs/relations-and-table.md)
- 待修问题清单 → [task-inbox/ISSUES.md](task-inbox/ISSUES.md)
- 旧版 Cabinet（事件 → 规则派发 → 无头 Agent）已归档 → [ARCHIVED.md](ARCHIVED.md)

---

## 现在到哪一步了

| 阶段 | 状态 | 说明 |
|---|---|---|
| **收** | ✅ 可用 | 底栏输入框，贴图、拖文件、甩链接都行 |
| **判** | ✅ 可用 | P0–P4 五级，自动归项目；判不出就进「默认」筐 |
| **筛** | ✅ 可用 | 够不够直接开工：不够的进「待澄清」，并列出还缺什么 |
| **理** | ✅ 可用 | 抽屉里生成需求说明（目标/背景/步骤/验收/待确认） |
| **收尾** | ✅ 可用 | 已完成 30 天自动归档，归档不删数据，能取回 |
| **串** | ✅ 可用 | 卡片之间能合并、拆分、挂父子、设前置依赖；【合】【拆】【等 N】徽章可点开看原始记录 |
| **看** | ✅ 可用 | 看板 / 表格两种画法，同一份数据同一套筛选；表格能缩进、排序、行内改负责人和工时 |
| **会话** | ✅ 1A/1C（OpenCode + Codex） | 卡片下挂持久会话，能连续对话；首轮自动带任务需求，重启后仍能定位原 Session；Codex 支持 thread resume 与只读审阅 |
| **查证** | ✅ 1B 本地已验证 | 用只读分析会话查仓库，展示事实、建议和待确认项。见[本地验收记录](docs/plans/2026-11-30-verification-1b.md) |
| **证据与动态** | ✅ 1B 本地已验证 | 按角色生成材料预览，在协作动态查看进展、阻塞和证据 |
| **交接与决策** | ✅ 1C 本地已验证 | OpenCode 开发 → Codex 审阅 → 原 OpenCode 会话继续；决策卡确认后回到创建时绑定的原 Session |
| **审理与接管** | ✅ 2A/2B 本地已验证 | 确定性规则先拦截，授权内可结案；全局「待你决策」汇总跨任务待办，支持暂停、接管和恢复 |

1B-0 的授权/版本/证据/恢复门禁，1B-1 的共享共识与证据，1B-2 的协作协议、材料预览与动态，1C 的双向交接与决策闭环，以及 2A/2B 的受控审理、全局待决定和接管，均已在工作区实现并通过本地隔离测试；其中包含真实 OpenCode → Codex → 原 OpenCode 接力。桌面端真实双 Agent 闭环已在隔离 Cabinet 副本走通（真实 OpenCode → Codex → 原 OpenCode，含测试证据、审理结案、人工决策和重启复验）。固定自动送审（有效 dev Turn 自动送固定 **Codex 只读** review Session）已实现并通过 HTTP/Playwright/Runtime 假 Agent 回归。真实端到端复跑通过：开发 Turn 完成 → 自动产生一条 review Handoff → delivered → 审阅 Turn completed，无重复送审。此前 Codex 空事件和 OpenCode 约 15m44s 慢响应的异常没有复现，保留为边界风险。**尚未完成**的是用户指定真实业务事务的验收、安装包签名/公证和 Paperclip 等价对照；赛诺菲候选因跨两个仓库、未开查证授权且「待校验」语义未定，尚未进入真实接力。具体证据见[实施计划](docs/plans/2026-12-02-collaboration-delivery.md)。
1A 的实施与验收见 [docs/plans/2026-11-24-session-1a-implementation.md](docs/plans/2026-11-24-session-1a-implementation.md)。
具体缺陷与修复进度由 [ISSUES.md](task-inbox/ISSUES.md) 单独维护。

> 2026-11-23 那一轮把「一条任务怎么走完全程」补齐了：
> **待澄清 → 未分配 → 看板 → 归档**，一条有序关卡链，不是并列维度。
> 详细规则见 [task-inbox/README.md 的流水线一节](task-inbox/README.md#流水线待澄清--未分配--看板--归档)。

## 快速开始

**Windows**

```cmd
cd task-inbox
install.cmd
```

**macOS**

```bash
cd task-inbox
./install.command
```

装完点桌面快捷方式，或者直接开 http://127.0.0.1:46001/。独立 Web 模式首次进入时使用用户名 `cabinet`，密码在本机数据目录的 `web-auth.token`（默认 `~/.config/cabinet/web-auth.token`，不要复制到聊天或提交到 Git）。该文件只允许本机账号访问；若需轮换，请关闭服务后移除密码文件再启动。Electron 客户端无需手输密码。不要把本地接口直接暴露到公网。

**桌面客户端（Electron）**

```bash
npm install
npm run build:mac   # Windows 上用 npm run build:win
```

产物在 `release/`：macOS 是 `Cabinet-0.2.0-arm64.dmg`（挂载后拖进 Applications），
Windows 是 `Cabinet Setup 0.2.0.exe`。桌面版自带 Node 与 Chromium，不需要预装；
外部 Agent（OpenCode / Codex）的运行依赖仍要自己满足。当前安装包未签名、未公证。

> 需要 Node 22.5+（用到内置 `node:sqlite`）。平台差异只在启动脚本和
> 系统对话框上，核心代码两边跑的是同一份 —— 详见
> [task-inbox/README.md 的跨平台章节](task-inbox/README.md#跨平台)。

详细用法见 [task-inbox/README.md](task-inbox/README.md)。

## 目录

```
Cabinet/
  task-inbox/          ← 在用的东西
    core.mjs           任务逻辑（纯 Node，不依赖任何宿主）
    storage.mjs        SQLite 底层：驱动探测 + 建表 + 迁移
    runtime.mjs        共享启动/关闭入口：锁、初始化、恢复、退出顺序
    server.mjs         HTTP 服务（createHandler + listen）
    main.mjs           Alma 插件外壳
    classify.mjs       判类型 / 优先级 / 项目 / 够不够开工
    brief.mjs          整理成需求说明
    chat.mjs           卡片抽屉里的对话
    backend.mjs        模型通道：magpie / alma / cli 自动降级
    browse.mjs         目录浏览
    board.html         全部界面（单文件）
    cli.mjs            命令行
    STYLE.md           样式规范（改 board.html 前先读）
    style-audit.mjs    样式体检脚本（提交前跑）
    *.cmd              Windows：安装、启动、开机自启
    *.command          macOS：安装、启动、开机自启
  archive/             旧版 Cabinet（已冻结，留作参考）
  ARCHIVED.md          为什么停、哪部分资产还活着
  ROADMAP.md           目标、演进路线、已验证的技术事实、已定的判断
  task-inbox/ISSUES.md 待修问题与待完善功能（带证据和复现）
```

## 为什么拆成两层

`task-inbox/core.mjs` 和 `task-inbox/server.mjs` **不 import 任何宿主 API**。
所以：

- `node server.mjs` 能单独跑，Alma 关了也不影响
- 插件只是它的一个宿主，换掉 Alma 也不用改代码
- 数据在 `~/.config/cabinet/tasks.db`（SQLite，WAL），不属于任何应用

## 关于旧的 Cabinet

那套系统（任务图、LLM 拆解、飞书长连接、调度器）跑通过，但停在了
「一天做完架构，还没承载过一天真实工作」的位置。

**19 条跨平台踩坑记录**是它最值钱的产出，已提炼成
`~/.config/alma/skills/win-gitbash-agent-automation/SKILL.md`。

细节见 [ARCHIVED.md](ARCHIVED.md)。
