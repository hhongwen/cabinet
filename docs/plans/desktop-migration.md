# Cabinet 桌面客户端重构规划（B′ 修订版）

> 日期：2026-11-25  
> 更新：2026-11-27。D0 已有双平台安装冒烟，D1A 契约已落盘，D2.0 回归基线已建立。详细验收与缺口见第 6 节。<br>
> 范围：Electron 桌面化、运行时工程化、低成本前端拆分、安装与分发  
> 产品基线：[ROADMAP.md](../../ROADMAP.md)、[阶段 1A 实施计划](2026-11-24-session-1a-implementation.md)、[Session 与协作规划](../session-collaboration.md)  
> 产品里程碑以 [ROADMAP.md](../../ROADMAP.md) 为准。本文跟踪桌面宿主、运行时和分发对产品路线的支持。

> 2026-12-02 补充：产品阶段细分见[协作交付计划](2026-12-02-collaboration-delivery.md)，新增授权、版本、证据与查证生命周期门禁。D1B 随 1B-0/1C 联合验收；D2 按新增模块维护成本拆分，D3 后置。

## 0. 摘要

采用 **B′：先验证 Electron 桌面化，保留现有 Node.js、SQLite 和原生前端；再按实际维护问题进行文件级拆分，框架升级按需另行决策**。

桌面化、前端工程化、技术栈升级是三个独立的问题。当前真正需要解决的是产品形态，而不是业务核心无法支撑发展。不要用一次大规模重写换取尚未证实的收益，也不要把项目重新带回基础设施先行、核心业务长期未验证的状态。

> 用可独立安装的本地桌面宿主支撑个人的 Agent 协作与审理。持久会话、证据和交接在后台可运行，发生中断后可核对，需要人决定时可及时提醒。

目标是 Windows 与 macOS 使用同一份业务和界面代码，用户安装后直接打开，无需手动启动 Node 或系统浏览器；支持本地 Agent、原生目录选择、文件操作、托盘、通知、快捷键、后台运行。未来可以按需增加自动更新和远程管理，但跨平台安装不等于跨设备数据同步。

不追求技术栈的先进性，不因重构扩大产品边界，不提前建设尚未证实需要的复杂架构。

## 1. Design Review 与方案选择

### 1.1 三种改造思路

| 方案 | 范围 | 判断 |
| --- | --- | --- |
| A：Electron 套壳 | 现有 HTTP Server + BrowserWindow，原有 UI | 适合验证，不是完整长期方案 |
| B：桌面化 + 全面前端工程化 | Electron、运行时隔离、React/Vite/Zustand/Radix 等、Monorepo | 桌面化成立；一次性换前端技术栈和搬迁目录超出当前必要 |
| C：完全重写 | 业务、存储、执行框架、前端全部重写 | 不采用，风险最高 |
| **B′：渐进桌面化** | A 验证 → 最小运行时契约 → 结合 1B/1C 完善 → 测试保护下拆分原生前端 | **采用** |

评审提出的核心判断：B 的桌面化部分满足长远设计，先 A 再 B 的顺序合理；前端工程化的目标成立，但同时引入多套依赖和七层 Monorepo，会用大量回归风险换取尚未证实的收益。评审中的“约两周”是风险估计，不是实际工期。

### 1.2 逐模块评审

| 规划项 | 原方案/评审判断 | B′ 最终决策 |
| --- | --- | --- |
| Electron 壳 + 打包 | 必要；已有 start() 入口可复用 | 确定，D0 实际打包验证 |
| UtilityProcess | 业务含同步 SQLite、JSONL 和子进程，不宜阻塞主进程 | 首选，须验证实际兼容性 |
| 保留 HTTP API | 必要，但双接口缺契约 | HTTP 承载业务，IPC 承载有限系统能力，不重写业务接口 |
| board.html → React | 文件过大是真问题，换框架此刻不必要 | 先测试、原生 ESM 文件级拆分，框架按需 |
| Monorepo | 当前单包，迁移会影响既有脚本、调试路径 | 不纳入本次范围 |
| TypeScript、Vite、状态库 | 可选后置，不能损伤 Node 独立运行及 CLI | 保留 JS ESM，渐进 JSDoc |
| 原生目录选择 | 已有 PowerShell、AppleScript 原生对话框 | 替换为 Electron dialog，低成本适配 |
| 托盘、通知、快捷键、开机自启 | 桌面化的实际收益 | 分阶段实现，尤其 Agent 完成/待确认通知 |
| 签名、公证、自动更新 | 自用可后置 | D0 手工安装包；D3 完善 |
| 原有数据目录 | 必须保留，否则老数据看似消失 | 强制要求，数据与 Electron 缓存分离 |
| 单实例 | server.lock 与 Electron 锁应明确归属 | 强制要求，Runtime 数据锁与桌面实例锁分离 |
| 前端回归测试 | 原测试主要在 Node 层 | 拆分前强制门禁 |
| D1 与 1B/1C | 同时修改同一批文件存在风险 | 拆成 D1A、D1B，串行控制共享文件变更 |
| 多 Agent 修改 board.html 的冲突 | 目前是假设；真实依据是界面问题和频繁修改 | 以维护成本、回归风险为拆分理由，不声称已发生并发冲突 |

原评审给出的 board.html 约 6513 行（CSS 1789、JS 4350、HTML 360）、server.mjs 约 54 KB、ISSUES.md 约 98 KB，均为评审时快照量级，实施时应重新测量，不作为硬性指标。原先已有 Node 测试（test-sqlite、test-agent、test-parsers、style-audit 等），前端自动化覆盖不足，必须先建立基线。

### 1.3 五项修正

1. D0 不能只是打开一个 Electron 窗口。必须验证 SQLite、CLI、数据目录、锁、打包环境及安全访问；不能只看 Electron 内置 Node 版本推断 node:sqlite 可用性。
2. D1 不全部排在 1B/1C 后面。D1A 先定义最小运行时契约；D1B 随 1B/1C 补齐恢复、退出、交接和后台管理，不让两批开发同时修改共享文件。
3. 保留业务数据目录，不意味着 Electron userData 也指向它。窗口配置和 Chromium 缓存应独立，避免清缓存或卸载误伤业务数据。
4. 安全边界在 D0 就成立：回环地址不是身份验证；限制 HTTP、IPC、导航、外链、附件及不可信 Markdown。
5. React 不是必经阶段。原生模块能支撑长期维护，就不迁移框架。

## 2. 当前源码基线与风险

本规划基于 2026-11-25 读取的 GitHub 默认分支及设计评审；README 表明 1A（OpenCode 持久 Session、Turn、重启恢复、项目默认 Agent/模型）已实现，下一步是 1B、1C。未对实现进行双平台运行验收。

| 源码位置（当时快照） | 当前机制 | 风险与处理 |
| --- | --- | --- |
| [server.mjs:113](../../task-inbox/server.mjs#L113) | 检查 PID 后写 server.lock | 检查/写入非原子；并发启动有竞争，需原子锁、所有者验证及安全回收 |
| [server.mjs:1158](../../task-inbox/server.mjs#L1158) | 导出 start(core, opts) | 仅服务启动，不含完整锁、初始化与关闭流程 |
| [server.mjs:1199](../../task-inbox/server.mjs#L1199) | CLI 入口负责数据目录、锁、初始化 | Electron 直接调用 start() 会绕过部分生命周期 |
| [server.mjs:1183](../../task-inbox/server.mjs#L1183) | 回环监听、端口冲突时回退 | 端口不是 Runtime 身份，不能绕过数据锁 |
| [backend.mjs:142](../../task-inbox/backend.mjs#L142) | process.execPath 运行 JS CLI | Electron 中可能指向 Electron 可执行文件而不是独立 Node |
| [opencode-agent.mjs:157](../../task-inbox/opencode-agent.mjs#L157) | --auto 非交互执行 | HTTP、渲染层、IPC 成为重要安全边界 |
| [server.mjs:1249](../../task-inbox/server.mjs#L1249) 附近 | 关闭 Runner、关库、释放锁 | 需要共享退出流程，先收子进程再关库 |

因此 D0 “业务代码零改动，只改 process.execPath”过于乐观。应保留业务规则，但提取公共 Runtime 启动/关闭入口，共享锁、初始化、恢复、收尾逻辑。

ELECTRON_RUN_AS_NODE=1 可以作为兼容方案，但必须集中管理：如果 runAsNode fuse 被关闭，该环境变量会被忽略。不能默认向所有子进程传播 Electron 专属变量。实际打包后应验证 JS CLI 和原生二进制两条调用路径。

### 2.1 模块改造范围

| 模块 | 处理 | 相对程度 |
| --- | --- | --- |
| core.mjs | 保留业务规则 | 低 |
| storage.mjs | 保留 SQLite，验证运行时与迁移 | 低 |
| classify.mjs、brief.mjs、chat.mjs | 复用现有模型与任务逻辑 | 低 |
| backend.mjs | CLI 运行时、环境变量适配 | 低至中 |
| agent.mjs、opencode-agent.mjs | 进程管理、退出及恢复 | 中 |
| server.mjs | 共享生命周期、HTTP 安全契约、静态资源服务 | 中 |
| board.html | 不重写；逐步拆分 | 渐进 |
| browse.mjs、pickdir.ps1、AppleScript | 桌面优先原生选择器，保留独立模式降级 | 低 |
| .cmd / .command | 暂保留，桌面模式由 Electron 接管 | 渐进 |
| Electron、安装包、托盘、通知 | 新增桌面模块 | 新增 |

以上为定性判断，不是代码量统计。

## 3. 产品边界与长期架构

### 3.1 三层职责

```mermaid
flowchart TD
    H["用户 · 目标 / 验收 / 授权 / 决策"]
    subgraph C["Cabinet · 协作与审理层"]
        direction LR
        C1["事务 / 上下文"]
        C2["持久 Session / 交接"]
        C3["证据 / 验收 / 决策记录"]
    end
    subgraph A["Agents · 理解与执行层"]
        direction LR
        A1["OpenCode"]
        A2["Codex"]
        A3["Gemini CLI（未来）"]
    end
    subgraph R["Repository · 项目资产层"]
        direction LR
        R1["AGENTS.md / Skills"]
        R2["ROADMAP / 项目文档"]
        R3["源码 / 测试 / 项目知识"]
    end
    H <-->|"授权与待决事项"| C
    C <-->|"任务、会话、结果、证据"| A
    A <-->|"读取、修改、验证项目资产"| R
```

Cabinet 管理事务目标、授权、会话绑定、交接、证据和审理状态。Agent 负责执行和审阅，项目仓库保存项目资产。

Project 是轻量逻辑组织对象：任务归属、工作目录、默认 Agent/模型、关联任务与执行记录。Cabinet 可以引用仓库中的知识，但不拥有、不独立维护它。TaskContext 是任务协作共识，不是 Project Context。

### 3.2 当前架构与目标架构

```mermaid
flowchart LR
    subgraph OLD["当前：本地 Web 模式"]
        direction TB
        B["Chrome / Safari 或 app 模式"] --> H["board.html"]
        H --> S["Node HTTP Server · 46001"]
        S --> K["Core / Agent"]
        K --> DB["SQLite"]
    end
    subgraph NEW["目标：独立桌面模式"]
        direction TB
        W["Electron Renderer"] --> P["Preload / 语义 IPC"]
        P --> M["Electron Main"]
        W -->|"认证 HTTP"| R["独立 Cabinet Runtime"]
        M <-->|"生命周期与事件"| R
        R --> D["SQLite / 文件存储"]
        R --> AG["外部 Agent CLI"]
    end
```

Electron 自带 Chromium 和 Node 运行环境；桌面版不要求用户安装系统 Chrome 或为 Cabinet 单独安装 Node（外部 Agent 的自身运行依赖仍需满足）。

### 3.3 详细技术架构

```mermaid
flowchart TD
    subgraph Desktop["Cabinet Desktop"]
        UI["Renderer · HTML / CSS / ESM<br/>随手记、看板、表格、详情、Agent 会话、设置"]
        PL["Preload · 白名单 IPC"]
        MAIN["Electron Main<br/>窗口 / 托盘 / 文件选择 / 通知 / Runtime 生命周期"]
        HTTP["HTTP API<br/>本机回环 / 认证 / 业务请求与事件"]
        subgraph RT["Cabinet Runtime · 独立业务进程"]
            CORE["Task Core / Project / Relations"]
            CLASS["Classifier / Brief / Chat / Model Provider"]
            SES["Session Manager / Handoff / Recovery"]
            RUN["Agent Runner / Adapter"]
            CORE --> CLASS
            CORE --> SES
            SES --> RUN
        end
        UI --> PL --> MAIN
        UI --> HTTP --> CORE
        MAIN <-->|"内部 ready / health / shutdown / 事件"| CORE
    end
    NODE["Node 独立运行模式 / CLI"] -.->|"同一 Runtime 入口"| RT
    CORE --> SQL[("SQLite · 任务与会话")]
    SES --> FS["文件存储 · 附件与证据"]
    RUN --> OC["OpenCode"]
    RUN --> CX["Codex"]
    CLASS --> MP["Magpie 等模型通道"]
```

**Electron 是宿主，Runtime 是产品，Renderer 是交互界面。** 即使以后更换桌面框架，业务仍可独立运行。主进程只负责桌面生命周期；同步数据库操作、JSONL 处理、Agent 子进程等放在独立业务进程中，避免阻塞窗口。

| 层级 | 负责 | 不负责 |
| --- | --- | --- |
| Renderer | 展示、交互、前端状态 | 直接访问数据库、执行命令 |
| Preload | 暴露有限系统能力 | 通用 Node API |
| Main Process | 窗口、托盘、通知、Runtime 生命周期 | 任务规则、数据库操作 |
| Runtime | 任务、Session、Agent、协作 | Electron 窗口管理 |
| Storage | 持久化、迁移、备份 | 业务决策 |
| Agent Adapter | 外部调用、事件转换、状态核对 | 自行跨任务分配 |

UtilityProcess 是首选隔离方式，不等于独立于 Electron 主程序的系统守护进程。首期只承诺关窗后继续运行，不承诺完全退出应用、休眠或系统关机后仍在执行。若未来需要完全脱离桌面应用运行，应单独评审 daemon 方案。

## 4. 技术选型

| 技术层 | 选型 | 决策 |
| --- | --- | --- |
| 桌面框架 | Electron | 新增；版本下限 ≥ 35.0.2（自带 Node 22.14，`node:sqlite` 默认可用），实施时取 npm 当前稳定版并在双平台安装包内实测 |
| 前端 | HTML / CSS / JS | 保留 |
| 前端模块化 | ES Modules | 渐进新增 |
| 前端构建工具 / UI 框架 | 无 | 暂不引入 |
| 视觉规范 | STYLE.md + CSS Variables | 保留银灰、拟态、玻璃体系 |
| 开发语言 | JavaScript ESM | 保留 |
| 类型检查 | JSDoc + 按需检查 | 渐进 |
| 后端 | Node.js | 保留 |
| 数据库 | SQLite / node:sqlite，保留已有适配层 | 实测 |
| API | 现有 HTTP | 保留并加固 |
| 桌面系统接口 | Electron IPC | 新增 |
| 后台进程 | UtilityProcess | 首选，待实测 |
| Agent 执行 | Child Process + Adapter | 保留 |
| 单元测试 | 现有 Node 测试 | 保留 |
| UI 自动化 | Playwright | 新增 |
| 包管理 | npm + lockfile | 新增 |
| 打包 | electron-builder | 新增 |
| 自动构建 | GitHub Actions | 后续 |

不纳入本次：React、Vue、Vite、Zustand、Tailwind、Radix、dnd-kit、TanStack Table、React Flow、Redis、PostgreSQL、Kubernetes、复杂 Monorepo。它们不是禁止使用，而是需要实际问题与单独决策支撑。

## 5. 工程目录

保留 task-inbox 和现有 clone 即跑方式，不大规模搬迁。以下是逐步形成的目标结构，不要求第一天创建所有空目录。

```text
Cabinet/
├── electron/
│   ├── main.mjs             # 应用入口、生命周期
│   ├── preload.cjs          # 安全 IPC
│   ├── window.mjs           # 主窗口、随手记窗口
│   ├── tray.mjs             # 托盘与菜单
│   ├── runtime-host.mjs     # 业务进程管理
│   └── ipc.mjs              # 有限系统能力
├── task-inbox/
│   ├── runtime.mjs          # 新增：共享启动与关闭入口
│   ├── core.mjs
│   ├── server.mjs
│   ├── storage.mjs
│   ├── agent.mjs
│   ├── opencode-agent.mjs
│   ├── backend.mjs
│   ├── classify.mjs
│   ├── brief.mjs
│   ├── chat.mjs
│   ├── browse.mjs
│   ├── cli.mjs
│   ├── board.html           # 前端入口
│   ├── web/                 # 渐进拆分
│   │   ├── styles/
│   │   ├── components/
│   │   ├── views/
│   │   ├── api.js
│   │   └── state.js
│   ├── STYLE.md
│   ├── style-audit.mjs
│   └── 现有脚本与测试
├── tests/                   # E2E 与桌面测试
├── resources/               # 图标、安装包资源
├── docs/
├── package.json
├── package-lock.json
├── electron-builder.yml
└── ROADMAP.md
```

`runtime.mjs` 与 `server.mjs` 的职责在 D0 就写死，不允许两处都管生命周期：

| 文件 | 负责 | 不负责 |
| --- | --- | --- |
| `runtime.mjs` | 数据锁、初始化/迁移、归档扫描、恢复核对、start/shutdown 顺序与释放锁 | HTTP 路由、界面 |
| `server.mjs` | `createHandler` + `start(core, opts)`（监听、端口回退） | 数据锁、初始化、恢复、收尾 |
| `cli.mjs` | 普通读写直接走 `core` + SQLite（WAL 多进程）；`init`/迁移先拿数据锁 | Turn 执行、恢复、迁移的独占权（归 Runtime） |

`node server.mjs` 仍要可用：入口就是 `runtime.start()`。这样 D1A 的 Runtime Contract 固化的只是已有形态，不是新造一套。

保留原 .cmd、.command、CLI、Node 测试及原有调试方式；只有桌面版本稳定后才评估废弃脚本。静态文件拆分时同步维护服务路径、打包资源、安装复制清单、样式检查、代码版本识别与热更新行为。

## 6. 实施路线图

产品路线 P 解决 Cabinet 能做什么；工程路线 D 解决如何运行、维护、安装、分发。两者有关联但不混为一个产品里程碑。

```mermaid
flowchart TD
    subgraph P["产品路线"]
        P1["1A · 持久会话（已实现，基线）"]
        P2["1B · 角色派工材料与协作动态"]
        P3["1C · 双向交接与任务内决策"]
        P4["阶段 2 · 全局待决与受控续办"]
        P1 --> P2 --> P3 --> P4
    end
    subgraph D["工程路线"]
        D0["D0 · 双平台安装冒烟，仍有待验收项"]
        D1A["D1A · 运行时契约已落盘"]
        D1B["D1B · 优先恢复证据、投递与会话"]
        D2["D2 · 回归基线已建立，按需拆分"]
        D3["D3 · 分发完善"]
        D0 --> D1A --> D1B
        D1A -.-> D2
    end
    P1 --> D0
    D1A --> P2
    P2 <-->|"共享恢复与证据契约，协调变更"| D1B
    P3 <-->|"联合验收"| D1B
    D1B -->|"完成首条流程所需的恢复验收"| P4
    P3 -.->|"真实闭环后按分发需求推进"| D3
```

图中双向线表示联合设计与验收。1B/1C 优先使用现有桌面和运行时基线，与 D1B 协调共享模块的修改。D2 的回归基线持续维护，文件拆分由新界面或维护问题触发。D3 在 1C 真实闭环跑通且分发需求明确后开展。

### 6.1 D0：最小桌面客户端验证

目标：独立安装、启动、运行、退出，保持现有界面与业务行为。

实施清单：

- [x] 新增 Electron 应用入口、依赖锁定和打包配置，加载现有 `board.html`。
- [x] 实现共享 Runtime 启动与关闭，保留 Node 独立模式和 `TASK_INBOX_DATA`，处理原子数据锁与旧服务冲突。
- [x] 接入本地 HTTP 认证、IPC 白名单、原生目录选择和托盘窗口管理。手工复验范围见下表及平台记录。
- [x] 构建 Windows x64 EXE、macOS ARM64 DMG。本机安装冒烟和 Windows 实际 Agent 验收范围见下表。
- [ ] 补齐未覆盖的桌面交互、数据兼容和平台回归场景。

| 编号 | 验收标准 | 状态（2026-11-26） |
| --- | --- | --- |
| D0-01 | 不依赖系统 Node.js/Chrome 启动 Cabinet；外部 Agent 依赖另行检查 | Windows 和 macOS 都通过剥离 PATH 中 Node 的打包冒烟。真正无 Node 的机器仍待复验 |
| D0-02 | Windows、macOS 安装、启动、关闭正常 | Windows 通过；macOS 通过（2026-11-26 本机构建 DMG、安装到 /Applications、Finder 启动与退出验收；未签名/未公证） |
| D0-03 | 旧任务、附件、项目、配置、Session/Turn 无丢失 | 通过（2026-11-26 只读拷贝核对）：29 条任务、5 个任务图片全部 HTTP 200 且字节一致；1 个 Session/1 个 Turn/1 个事件文件存在且非空；该库无消息附件与文件附件，未覆盖到这两类 |
| D0-04 | 新增任务并通过 Magpie 分类 | Windows 打包通过：`--smoke-classify` |
| D0-05 | OpenCode 完成两轮对话，复用外部 Session ID | Windows 打包通过：两轮 `completed`，`turn_count=2`，外部 ID 存在 |
| D0-06 | 重启后仍能定位原 Session | Windows 打包通过：重启后外部 ID 不变，`reconcile` 末轮 `completed` |
| D0-07 | 重复打开不启动第二个 Runtime；原独立服务冲突时安全拒绝 | 通过：单实例 + `ELOCKED` 拒绝；`test-lock` 6 进程并发抢锁仅 1 成功 |
| D0-08 | 完全退出不遗留非预期子进程，不误杀无关进程 | Runtime 优雅关停通过：运行中 Turn 被中止为 `interrupted`，停止耗时 39ms，无后代进程残留；桌面「还有任务在跑」确认框未人工点过 |
| D0-09 | 未授权本地 HTTP 请求不能触发 Agent；不可信页面不能访问通用系统能力 | 部分：token+Cookie、Host/Origin、CSP、导航/权限/IPC 来源校验已补齐；未做渗透式验证 |
| D0-10 | 原 Node 启动、CLI、测试可用 | 通过：`npm test` 全绿（412+89+47+86+15+8+10+14），`node server.mjs` 冒烟正常 |

补充实测：从 Windows 桌面图标、macOS Finder/Dock 启动的 PATH；中文路径、带空格路径；JS CLI 与二进制；数据目录中旧库与附件的真实备份/恢复；应用自身在没有系统 Node 的机器运行。D0 未通过不进行前端框架迁移、目录大搬迁或业务重写。

### D0 实施进展（2026-11-26，双平台部分验收）

Windows 实施与实测：

- Electron 壳与 `UtilityProcess` Runtime 已落地（`electron/main.mjs`、`runtime-host.mjs`）：单实例、托盘、关窗隐藏、退出前协调 shutdown。
- 共享 Runtime 入口 `task-inbox/runtime.mjs` 已抽出：数据锁、初始化/迁移、归档扫描、恢复、关闭顺序只此一处；`node server.mjs`、CLI 与原测试行为不变。
- Windows x64 NSIS 安装包可构建（`release/Cabinet Setup 0.2.0.exe`），未签名；`release/` 不入库。
- 打包后的 `Cabinet.exe` 实测：自带 Node v24.22.3，`node:sqlite` 可读写建库；用热备份的老库启动得到 29 条任务，与在跑服务一致；重复启动只激活已有实例，不产生第二个 Runtime；加载看板后 `/api/ping` 成功，退出无遗留进程。
- 默认数据目录被独立 Node 服务占用时，桌面端按 `ELOCKED` 安全拒绝，不落 46002。
- 本地接口认证已实现：桌面 Runtime 每进程生成高熵 token，`/api`、`/images`、`/files` 需 header 或 `?t=`；页面本身可匿名加载；独立 Node 模式不传 token，行为与现在完全一样。实测未带凭据 `401`、页面 `200`，打包冒烟通过。
- D0-04 已在桌面包内跑通：`--smoke-classify` 真收一条任务、经 Magpie 分类落库后删除，`classify=OK`。
- D0-05/06 已跑通（Runtime 同一入口，Node 模式）：OpenCode 两轮都返回预期原文，`turn_count=2`；强杀进程重启后 `external_session_id` 不变，`reconcile` 能对回原 Session 且末轮为 `completed`。
- 原生目录选择已接入：`preload` 暴露 `pickDirectory()`，Main 用 `dialog.showOpenDialog`，页面优先走 IPC、失败再退回 `/api/pickdir`；冒烟确认 bridge 存在，真实点选仍需人工一次。
- D1A Instance Contract 起步：数据锁改为 `wx` 原子创建，过期锁用 rename 抢占，释放只删自己 `id` 的锁；`test-lock` 15 项覆盖并发/过期/坏锁/误删，含 6 进程同时抢锁仅 1 成功。
- Turn 终态事件：`core.onTurnFinished` 只读通知，监听器抛错不影响落库（`test-events` 8 项）；`runtime-host` 转发给 Main，由 Main 发系统通知，渲染层不能自己触发。
- 认证改为「Header + HttpOnly Cookie」：URL 不再接受凭据（`?t=` 已移除），图片/附件靠 Cookie；服务端校验 Host/Origin；页面下发 CSP；桌面附件改为认证拉取后下载。
- IPC 加固：token 与选目录 handler 校验 sender 必须是本窗口；`will-navigate` 限死在 Runtime 地址；页面权限一律拒绝；禁止 webview。
- 启动失败不再是空引用：`ELOCKED` / `EPORTS` / `ETIMEOUT` 分别给出人话提示并退出。
- 退出流程：先问 Runtime 还有几轮在跑；有任务时可选「继续后台 / 停止并退出 / 取消」。
- CLI 契约对齐：`init`/迁移先拿数据锁，服务在跑时明确拒绝；普通读写仍走 SQLite WAL。删除任务仍由 core 拦截有活跃 Turn 的卡。
- 打包环境 Agent 验证：`--smoke-session` 在安装包里连发两轮 OpenCode 成功（`turn_count=2`）；重启后用 `--smoke-recover <taskId>` 核对，外部 Session ID 不变、末轮 `completed`。
- 旧数据核对（D0-03）：热备份 + 目录拷贝后跑只读核对，29 条任务、5 张任务图片经 HTTP 读取全部 200 且字节与源一致；1 个 Session / 1 个 Turn / 1 个事件文件存在且非空。该库没有消息附件与文件附件，这两类当前无样本。
- 无 Node 环境（D0-01 代理）：PATH 剥离到只剩 System32（`where node` 失败）后，安装包冒烟仍通过；真正无 Node 的机器未复测。
- 运行中退出（D0-08）：Runtime 在 Turn 运行中调用 `stop()`，Turn 落为 `interrupted`、`openTurns=0`、停止耗时 39ms、无后代进程残留。桌面「还有任务在跑」确认框未人工点过。
- 桌面层冒烟（2026-11-26）：`--smoke-picker` 走通 renderer → preload → sender 校验 → 返回路径（系统对话框按冒烟桩跳过，`got=C:\Windows`）；`--smoke-window` 建托盘后 `win.close()` 只隐藏、再显示恢复（`hidden=true, shown=true`）。**真实系统对话框仍需人工点一次。**
- 打包后的图标改由 `extraResources` 输出到 `resources/icons`：asar 内的路径 `nativeImage` 读不到，托盘会静默缺失；`electron-builder.yml` 已同步。
- D1A 契约已落盘：[docs/architecture/desktop-runtime-contracts.md](../architecture/desktop-runtime-contracts.md)，五份契约都带代码位置与测试映射。

macOS 实施与验收（2026-11-26，macOS 27.0.1 / Apple Silicon）：

- `npm run build:mac` 在本机产出 `release/Cabinet-0.2.0-arm64.dmg`（115 MB，arm64），构建命令已与 `build:win` 一起固化到 `package.json`。
- DMG 内为 `Cabinet.app` + `/Applications` 链接，`ditto` 安装到 `/Applications/Cabinet.app` 后可直接启动；未签名（adhoc），未公证。
- 安装后把 PATH 剥到 `/usr/bin:/bin:/usr/sbin:/sbin`（无 node）跑 `--smoke --smoke-window --smoke-picker`：Runtime ready、`/api/ping` 200、`bridge=pick`、`picker=OK`、关窗只隐藏再显示恢复、退出码 0。D0-01 的 macOS 代理场景成立。
- 走 LaunchServices 启动（`open -a /Applications/Cabinet.app`）：页面 200、未带凭据的 `/api/ping` 401；再次启动仍只有 1 个桌面进程；AppleScript `quit` 后无残留进程，数据锁正常释放。
- 图标：由 `cabinet-pixel-dark.svg` 渲染出 1024×1024 的 `task-inbox/icons/cabinet-1024.png`，electron-builder 转成 `Contents/Resources/icon.icns`；`CFBundleIconFile=icon.icns`、`CFBundleIdentifier=app.cabinet.task-inbox`。
- 菜单栏托盘改用 16/32 px 模板图（`trayTemplate.png` + `@2x`，纯黑 + alpha、去掉深色底），`setTemplateImage(true)` 让系统按明暗自动反色；Windows 仍用彩色 `dark.png`。
- 顺带修掉 macOS 上 `NPM_GLOBAL_DIR` 语义与 Windows 不一致导致的 `test-agent` 失败（原 88/89）；现在 `npm test` 各套件全绿、`test:e2e` 15/15。

仍待验收：

- 桌面「还有任务在跑」退出确认框、真实 Agent 结束通知，尚未人工点过一次。
- 原生目录选择的真实系统对话框、macOS 代码签名与公证未做。
- IPC 目前只有凭据与选目录两项；开机自启、全局快捷键未新增。
- 消息附件与文件附件在当前真实库中没有样本，未覆盖到。
- D0-09 未做渗透式验证。


### 6.2 D1A：桌面运行时基础契约

D1A 的五份契约已记录在[桌面运行时契约](../architecture/desktop-runtime-contracts.md)，对应代码和验收范围可在该文档查阅。

| 契约 | 内容 |
| --- | --- |
| Runtime Contract | start / ready / health / shutdown / error；真实端口及实例身份；启动失败与超时处理 |
| Data Contract | 数据目录、SQLite、附件、Session、备份、迁移兼容 |
| Instance Contract | 桌面实例锁、Runtime 数据锁、端口归属、冲突与陈旧锁恢复 |
| Agent Contract | 启动、停止、超时、事件、状态、CLI 环境 |
| Security Contract | HTTP 认证、Host/Origin 校验、IPC 白名单、文件访问范围 |

不新增一套 IPC 业务接口；Electron 与独立 Node Server 共用启动、初始化、恢复、退出。CLI 保留现有功能，并明确涉及执行状态的并发写入约束。锁必须在恢复 Turn、打开可写业务库之前获得；退出时仅释放本实例拥有的锁。

### 6.3 D1B：后台运行及 Agent 生命周期

先完成 1B/1C 所需的证据保留、在途投递核对、原 Session 恢复和去重。关窗后可继续观察在跑事务，完全退出或 Runtime 异常后能区分已交付、失败和待核对。其他桌面生命周期场景按下文逐项验收。

```mermaid
stateDiagram-v2
    [*] --> Starting
    Starting --> Ready: Runtime ready
    Starting --> Failed: 初始化失败
    Failed --> Starting: 用户重试
    Ready --> Foreground: 打开主窗口
    Foreground --> Background: 关窗 / 隐藏到托盘
    Background --> Foreground: 托盘 / 快捷键 / 再次打开
    Foreground --> Exiting: 主动退出并确认
    Background --> Exiting: 主动退出并确认
    Foreground --> Recovering: Runtime 崩溃
    Background --> Recovering: Runtime 崩溃
    Recovering --> Ready: 核对状态后恢复
    Recovering --> Failed: 无法恢复
    Exiting --> [*]: 收尾、关库、释放锁
```

| 操作或事件 | 行为 |
| --- | --- |
| 关闭窗口 | 隐藏至托盘，Agent 继续执行 |
| 最小化 | 正常运行 |
| 再次打开 | 恢复窗口与任务状态 |
| 主动退出，无运行任务 | 正常关闭 Runtime |
| 主动退出，有运行任务 | 选择继续后台、取消退出或停止任务并退出 |
| Renderer 崩溃 | 恢复界面，不影响 Runtime |
| Runtime 崩溃 | 记录异常，受限重启并核对任务状态 |
| 系统休眠 | 唤醒后核对进程与 Session |
| 系统重启 / 断电 | 未确认结果标记为待核对，不盲目重跑 |
| Agent 执行结束 / 等待确认 | 真实事件驱动通知，结果持久化 |

```mermaid
sequenceDiagram
    participant U as 用户
    participant M as Electron Main
    participant R as Runtime
    participant A as Agent Runner
    participant S as SQLite / 证据
    U->>M: 打开应用
    M->>R: 启动 / 获取数据锁
    R->>S: 初始化、恢复核对
    R-->>M: ready / 真实端口
    U->>R: 经认证 HTTP 发起 Turn
    R->>A: 执行
    A-->>R: JSONL / 状态 / 结果
    R->>S: 持久化
    U->>M: 关闭窗口
    Note over M,R: 托盘后台，Runtime 保持运行
    R-->>M: 完成 / 失败事件
    M-->>U: 系统通知
    U->>M: 完全退出并确认
    M->>R: shutdown
    R->>A: 停止并收尾
    R->>S: 写入最终状态、关闭数据库
    R-->>M: shutdown 完成，释放锁
```

恢复不等于重跑：Agent 可能已经修改代码，只是最后一条事件未送达。必须区分成功、失败、取消、未知/待核对，不能仅凭进程退出判为完成。异常中止后不得自动重复有副作用的 Turn；如果旧 Agent 仍在运行，不允许无条件启动同一 Session 的新 Turn。

D1B 与 1C 联合验收 OpenCode → Codex → 原 OpenCode 会话。先在隔离测试库覆盖投递中断及 Runtime 重启，确认来源证据、任务内决定、投递状态和原会话 ID 一致，重复触发不会重复送达。随后覆盖关窗再开、Renderer 崩溃、壳或 Runtime 异常退出、休眠恢复及模拟异常断电。阶段 2 启用前，验证首条审理流程所需的恢复和暂停路径。

#### 2026-12-02 D1B 联合交付补充（待实施）

- 1B-0：Verification Queue / 分类后台活动纳入停止、落盘、恢复；未完成查证不得被旧版本复用。查证数据目录纳入备份与清理。
- 1B-1：证据整理失败不丢原始结果；已发送材料不可变，备份恢复保持 DB 与必要证据文件一致。
- 1C-1/1C-2：持久化投递意图与回执、决定与 Context 更新、原 Session 续办。外部结果不明则 unknown，不自动重发。
- Renderer 仅展示与请求；授权、版本、幂等、状态转移在业务 Runtime；退出时停止新请求、drain/cancel、落盘、关库、释放锁。
- 优先新增独立业务模块；协作动态和决策视图按需提取，不为 D2 全量重构。验收详见[运行时契约](../architecture/desktop-runtime-contracts.md#9-d1b-新增契约待实施)与[交付计划](2026-12-02-collaboration-delivery.md)。

### 6.4 D2：低成本前端工程化

维护已建立的回归基线。1B/1C 优先交付证据与交接路径，碰到实际维护问题再拆分相关模块，每一步可独立回退。

| 顺序 | 任务 | 验收 |
| --- | --- | --- |
| D2.0 | Playwright 基线（已建立） | 固化关键交互和必要的视觉检查 |
| D2.1 | CSS 提取 | 布局、颜色、响应式与材质降级不变 |
| D2.2 | API 提取 | 现有业务接口、错误和事件行为不变 |
| D2.3 | 共享状态提取 | 看板/表格/筛选状态一致 |
| D2.4 | 通用组件 | 弹窗、抽屉、选择器、通知 |
| D2.5 | 视图拆分 | 看板、表格、详情、Session |
| D2.6 | 清理重复代码 | 原有测试、样式检查、UI 回归通过 |
| D2.7 | 框架必要性评估 | 若实际痛点成立，另立 ADR/技术决策；否则不做 |

前端回归门禁：

- [ ] 任务新增、自动分类、待澄清。
- [ ] 看板拖拽换列。
- [ ] 任务拆分、合并、层级与依赖。
- [ ] 详情抽屉、页签切换。
- [ ] 表格行内编辑、排序、筛选。
- [ ] Agent Session 发送、停止、恢复。
- [ ] 项目切换、原生目录选择。
- [ ] 归档与取回。
- [ ] 附件上传、预览。
- [ ] 桌面窗口关闭、恢复。

测试优先使用可重复的假模型/Agent 事件与隔离数据目录，另保留真实 Magpie/OpenCode 冒烟验证。不要让所有 UI 测试依赖真实模型调用。

保持无构建工具的原生 ESM；复杂任务树、依赖图、多 Session 并排、共享状态的维护成本确实超过当前模式时，才评估 React/Vue 等方案。若决定迁移，按功能垂直切片、独立回归、逐项引入状态库/拖拽/表格/图组件，而不是一次性替换全部 UI。

### D2 实施进展（2026-11-26，15/15 条 Web 门禁）

已建立可重复的 UI 基线：

- `tests/e2e/serve.mjs`：临时数据目录 + 关闭自动分类 + **假 Agent Adapter**（250ms 回复，含 `slow` 的 5 秒且可中止），不依赖真实模型。
- `playwright.config.mjs`：单 worker、Chromium headless、1440×900。
- 首次运行：`npm install` → `npx playwright install chromium`；之后 `npm run test:e2e`。
- 实测：15 条用例全部通过（约 16 秒）。

2026-11-27 复核 `8f31270` 时，Playwright 17/17 通过。新增的两条用例覆盖 Agent 会话弹窗的字段和按钮样式，以及关系弹窗的选择控件。

| 已覆盖 | 断言方式 |
| --- | --- |
| 底栏新增任务（进「默认」未分配筐） | UI 新增 → 切未分配视图 → 卡片可见 |
| 待澄清视图 | 新卡 `dev_ready=false` → 待澄清页可见 → 抽屉显示「缺少…」 |
| 看板拖拽换列 | 合成 DragEvent → API 状态变为 `doing` |
| 抽屉页签切换 | 按钮切到「挂载 AGENTS」→ 内容区/页签状态同步 |
| 表格行内编辑负责人 | 点单元格 → 输入 → Enter → 单元格与 API 均为「张工」 |
| 归档取回 | 归档视图可见 → 点取回 → API `archived_at=null` |
| 合并 | 产物带【合】；来源边 `merge_parent` 指向原卡 |
| 拆分 | 原卡带【拆】；两条子卡进入看板 |
| 层级 | 父卡显示子项进度；`parent_id` 指向父卡 |
| 依赖 | 前置未完成时拖进「进行中」被拦，状态仍为 `todo` |
| Agent 会话发送 | 假 Adapter 返回结果；`last_turn.status=completed` |
| Agent 会话停止 | 运行中可见「停止」→ `status=interrupted` |
| 图片附件 | 底栏贴图 → 卡片缩略图 → `naturalWidth>0` |
| 文件附件 | 卡片显示「1 个附件」→ 抽屉能看到文件名 |
| 项目筛选 | 点侧栏项目只显示该项目任务，切回「全部任务」恢复 |

尚未覆盖（属桌面层或已有其它验证）：

- 原生目录选择的**真实系统对话框**（需人工点一次；IPC/桥接链路已由 `--smoke-picker` 覆盖）
- 桌面窗口关闭/恢复（Web 基线不覆盖；Electron `--smoke-window` 已覆盖“关窗=隐藏、再显示”）
- 自动分类的真实模型链路（由 `--smoke-classify` 打包冒烟覆盖，不放入 Web 基线）

测试同时发现一处界面实现与属性不一致：`#drTabBody` 的 `data-tab` 之前是写死的 `req`，已改为随 `drSyncTabs()` 同步。

### 任务抽屉与待决定入口调整

2026-12-04 首轮已实现。个人试用优先改善任务详情。打开卡片后，首屏能看清目前谁在处理、卡在哪里、是否轮到自己操作。

```mermaid
flowchart LR
    Board["看板或表格"] --> Overview["概览"]
    Overview --> Sessions["会话"]
    Overview --> Materials["材料"]
    Overview --> Decision["决定或验收"]
    Inbox["全局待决定"] --> Decision
    Decision --> Evidence["对应证据"]
    Decision --> Receipt["续办状态与回执"]
```

| 界面 | 调整 |
| --- | --- |
| 抽屉头部 | 固定显示标题、项目、优先级、「更多」和关闭。宽屏保留可操作的看板或表格，窄窗详情单栏。关闭后回到原任务焦点与列表位置。 |
| 概览 | 默认页。依次显示当前状态、适用的下一步、目标与最近两三条进展。待决定、待验收和需要接管或恢复的异常放在首屏，同一时刻只突出一个主动作。 |
| 会话 | 按角色列出 OpenCode 开发、Codex 只读审阅等会话，区分任务讨论与 Agent 消息。发送时明确接收方，执行中的停止操作放在对应会话。 |
| 材料 | 汇总原始需求、共识版本、查证、附件、Diff、测试和审阅记录。沿用现有文档预览，宽屏可并排，窄窗切入预览并可返回。 |
| 更多 | 管理任务属性、关系、自动送审设置和归档等低频操作。 |
| 待决定 | 全局列表直接打开具体决定或审理记录。在同一视图展示问题、选项影响、依据和续办对象，区分决定已确认、交接已送达及 Agent 已恢复执行。待发送、失败或未知按实际回执显示。 |

抽屉与全局入口复用现有任务、会话、决策和审理接口。看板、侧栏、筛选、设置和弹窗共用[样式规范](../../task-inbox/STYLE.md)中的浅色与深色变量、实色阅读表面和控件规则。设置、项目、目录、待决定、Agent 会话、关系及危险确认共用原生模态布局，正文可滚动，页脚持续可达。归档保留在窄轨，决策选项走浏览器顶层。取消审理保持原状态，测试证据要求显式填写退出码。

- [x] 从看板或表格点击任务，首屏能判断是否需要用户介入。需要时，两次点击内到达决定、会话或对应证据。
- [x] 从全局「待决定」一次点击直达具体记录，能查看依据并确认。新增回归验证同一任务有两条审理时，提交只影响点开的那一条。
- [x] 检查宽窄窗口、长文本、键盘和焦点恢复。发送前显示接收方；OpenCode 与 Codex 草稿独立保存，切换会话后可取回原草稿。
- [x] `npm test`、样式审计和 Chromium Playwright 32 条通过。源码版 Electron 的启动与目录选择桥接通过。Chrome 复测 360、768 和 1280px 下的看板、表格、任务详情、表单和弹窗，并检查深色与减少透明度。Chrome 和 Playwright WebKit 均验证了用键盘选择第二项、用鼠标选择第三项。
- [ ] 补跑原生 Safari 与 Firefox。当前 Safari 未开启远程自动化，Playwright Firefox 无法打开临时配置目录。

### 6.5 D3：安装与分发

D0 已包含可安装的手工构建；D3 是分发体系完善。

| 功能 | 自用版本 | 对外发布 |
| --- | --- | --- |
| Windows EXE（NSIS/x64） | 必须 | 必须 |
| macOS DMG（ARM64） | 必须 | 必须 |
| GitHub Actions 多平台构建 | 建议 | 必须 |
| Windows ARM64 | 按需 | 按需 |
| macOS Intel | 按需 | 按用户群体 |
| Windows 应用签名 | 可后置 | 强烈建议 |
| macOS Developer ID / 公证 | 可后置 | 常规外部分发应具备 |
| 自动更新 | 后置 | 按需 |
| 更新前数据备份 | 必须 | 必须 |
| 升级失败回退 | 手动方案 | 完善机制 |
| 用户诊断日志 | 基础 | 完善 |

自动更新不能中断在跑 Turn 后直接替换程序；需先检查活跃任务、用户确认、备份、校验升级与恢复路径。应用二进制回退不自动意味着数据库 schema 可回退，需验证备份恢复方案。

自用阶段可先使用手动安装包。未签名/未公证包可能受到系统安全限制，不承诺右键即可在所有 macOS 版本打开。外部发布需求、Apple Developer 账号、签名凭据尚待确认；不提前增加账号、许可、云同步或商业化功能。

## 7. 六项强制架构原则

### 7.1 数据独立于应用

业务数据继续使用原有默认目录及 TASK_INBOX_DATA 覆盖机制。

```text
~/.config/cabinet/
├── tasks.db              # 业务真相（WAL），已存在
├── tasks.json            # 仅旧版本遗留，首次建库后改名留档，已存在
├── images/               # 贴进来的图（core.mjs:68），已存在
├── files/                # 其他附件（core.mjs:69），已存在
├── sessions/             # 每轮 Agent 事件 JSONL（core.mjs:1872），已存在
├── server.lock          # Runtime 数据锁，已存在
├── logs/                 # 桌面模式新增，当前不存在
└── backups/              # 桌面模式新增，当前不存在
```

叶子目录必须与代码一致：实际是 `images/` 和 `files/`，**没有 `attachments/`**。`logs/`、`backups/` 是桌面模式要新增的目录，实施时先建目录再写日志/备份，不能假设它已存在。Windows 为用户 home 下的 .config/cabinet；macOS 同理。Electron userData（例如 Windows %APPDATA%/Cabinet、macOS ~/Library/Application Support/Cabinet）仅保存桌面配置和 Chromium 缓存。

迁移前对 SQLite 做一致性热备份或在正常关库后备份，并包含附件、Session 日志及必要配置；不能直接复制活跃 WAL 数据库的单个文件。验证恢复后才升级。检查历史 Alma 目录数据与现行目录，禁止静默新建空库造成数据“消失”。

同一机器的 CLI 和桌面端共享业务数据，但执行、恢复和迁移写入应有明确并发约束。禁止用网盘直接同步活跃 SQLite/WAL 实现多设备实时共享；跨设备是后续独立议题。

### 7.2 同一数据目录只允许一个 Runtime 所有者

```mermaid
flowchart TD
    A["启动 Cabinet"] --> B{"Electron 单实例锁"}
    B -->|"已有桌面实例"| C["激活原窗口，不启动第二 Runtime"]
    B -->|"获取桌面锁"| D{"Runtime 原子数据目录锁"}
    D -->|"被占用"| E["显示冲突及已有服务身份，提示正常关闭"]
    D -->|"获取成功"| F["初始化 / 恢复 / 启动 Runtime"]
    F --> G["验证 ready、实例身份与真实端口"]
    G --> H["打开窗口"]
    F -->|"启动失败"| I["清理本实例资源并释放锁"]
```

Electron 锁负责桌面实例；Runtime 数据锁负责业务所有权。首期不自动接管或杀死旧 Node 服务，不通过端口回退绕开锁。锁需原子获取、规范化数据目录路径、区分陈旧锁和活跃进程，防止 PID 复用或退出时误删他人锁。若桌面壳崩溃而 Runtime/Agent 存活，先核对所有者与状态，再允许恢复。

### 7.3 HTTP 与 IPC 职责分离

| 操作 | HTTP | IPC |
| --- | :---: | :---: |
| 查询任务、Agent 状态 | ✓ | |
| 新增、编辑任务 | ✓ | |
| 拆分、合并、依赖 | ✓ | |
| Session 发送、停止 | ✓ | |
| 选择本地目录 | | ✓ |
| 打开受控附件 | | ✓ |
| 窗口控制 | | ✓ |
| 系统通知 | | ✓ |
| 开机自启 | | ✓ |

Main 与 Runtime 有内部生命周期和事件通道，和 Renderer 白名单 IPC 区分。禁止暴露通用 exec、任意 readFile 或原始 ipcRenderer。系统通知应基于真实 Runtime 事件，不接受任意网页触发。

### 7.4 安全优先于便利

Renderer 使用 nodeIntegration: false、contextIsolation: true、sandbox: true。Preload 每个 IPC 只暴露明确语义、校验参数及调用来源。

Runtime 默认绑定回环地址；应用实例认证使用高熵随机凭据、安全传递、Host/Origin 校验及必要 CSRF 防护；避免在 URL、日志或不可信页面中暴露凭据。认证不能依赖端口或仅靠 CORS。独立 Node HTTP 模式也需相应保护，CLI/浏览器调试方式需定义兼容机制。

凭据下发只有一条路径：Main 进程启动时生成高熵随机 token → 经 preload 的有限 IPC 交给 Renderer → Renderer 只在统一封装 `api()`（board.html:3781）里附加请求头。**URL 里永不出现凭据**，服务端已移除 `?t=` 认证方式。`<img src>` 和附件下载这类带不了 Header 的请求，靠第一次 Header 认证后服务端下发的 `HttpOnly; SameSite=Strict` Cookie；桌面模式的附件点击改为带 Header 拉取后下载，不再开新窗口。服务端同时校验 Host 与 Origin（端口参与身份判定），挡住 DNS rebinding 与跨站请求。IPC 只接受本应用窗口发起的调用（sender 校验），窗口内导航被限制在 Runtime 地址，页面权限一律拒绝，并下发 CSP。

对外链、导航、新窗口、下载、附件路径进行限制；安全处理 Agent 输出、Markdown、HTML、链接、项目文件；设置适当 CSP，拒绝不可信脚本和任意权限请求。不使用关闭 webSecurity 的方式绕过开发问题。--auto Agent 权限是高影响能力，应明确工作目录与授权边界，不能让网页通过通用 IPC 执行任意命令。

### 7.5 集中管理平台差异

统一处理 CLI 路径与环境、Windows CMD/EXE 与 macOS 可执行程序、子进程树、中文/空格路径、系统快捷键、通知、托盘、自启；不要让每个业务模块单独判断操作系统。

| 能力 | Windows | macOS |
| --- | --- | --- |
| 安装包 | Cabinet-Setup-x64.exe | Cabinet-arm64.dmg |
| 窗口 | 系统窗口 | 系统窗口 |
| 文件选择 | 原生对话框 | 原生对话框 |
| 快捷键 | Ctrl | Command |
| Agent 运行 | EXE/CMD/Shell | Unix 可执行文件 |
| 托盘 | 任务栏通知区域 | 顶部菜单栏 |
| 自启 / 通知 | 系统接口 | 系统接口 |
| 签名 | Authenticode | Developer ID / Notarization |

重点验证图标/Finder 启动 PATH（与终端不同）、macOS Homebrew/launch 环境、Windows npm shim、进程树终止、文件权限。首批仅承诺 Windows x64 与 Apple Silicon macOS；其他架构按需。

### 7.6 不允许重构造成功能倒退

不得顺带改变任务状态、依赖规则、Session 数据模型、现有产品交互、视觉规范或项目职责。产品变更建立独立任务；确需 schema 修改时遵循已有迁移机制，提供备份、恢复与兼容测试。每个小阶段保留可回退提交、测试证据及已知缺陷。

## 8. 桌面能力范围

| 能力 | 目标 |
| --- | --- |
| 原生目录选择 | 获取本地项目绝对路径，桌面模式不再依赖脚本 |
| 独立应用窗口 | 记住位置/尺寸，按需支持随手记窗口、多窗口 |
| 全局快捷键 | 从其他软件唤起随手记 |
| 系统通知 | 现有 Turn 结束通知待人工复验。阶段 2 优先提醒需要用户决策的事务 |
| 系统托盘 | 关窗后后台执行，明确完全退出 |
| Agent 环境诊断 | 检测 CLI 安装位置、版本、模型配置、状态 |
| 文件操作 | 受控附件、项目目录及默认编辑器 |
| 开机自启 | 应用设置管理，尊重平台行为 |
| 安装更新 | 手工安装优先，安全自动更新后置 |

以上能力分阶段实现，不要求 D0 一次完成，也不意味着 Cabinet 成为代码编辑器或模型网关。

## 9. 文档组织与维护

本次先以一份完整文档保存设计、路线、关系图和验收，避免多个文件重复维护；后续规模增加再按以下职责拆分。

| 文件 | 职责 | 处理 |
| --- | --- | --- |
| README.md | 产品定位、安装方式、状态与文档入口 | 随产品路线和已验证能力更新 |
| ROADMAP.md | 产品目标、里程碑和价值验证 | 产品路线的主文档 |
| docs/plans/desktop-migration.md（本文） | 桌面方案、产品依赖和平台验收 | 随桌面实施与实测更新 |
| docs/architecture/desktop-runtime-contracts.md | D1A 的 Runtime / Data / Instance / Agent / Security 五份契约 | 已完成（2026-11-26） |
| docs/frontend-engineering.md | ESM 拆分与框架触发条件 | 按需提取 |
| AGENTS.md | 开发规则、重构限制 | 实施阶段按需新增/完善 |
| task-inbox/STYLE.md | 现有视觉标准 | 保留 |
| task-inbox/ISSUES.md | 具体缺陷 | 不混入本规划 |

## 10. 优先级、依赖与工作量

| 优先级 | 内容 | 开展时机 |
| --- | --- | --- |
| 基线 | Electron、手工安装包、Runtime 契约、Playwright | D0 / D1A / D2.0 已有基础，覆盖范围见第 6 节 |
| P0 | 1B 角色派工材料和协作动态，1C 双向交接与任务内决策 | 下一轮产品主线 |
| P0 | D1B 证据、决定、投递及原会话恢复 | 与 1B / 1C 联合实施和验收 |
| P1 | 首条审理所需的后台生命周期和全局待决提醒 | 1C 真实用例稳定后，按阶段 2 的需求补齐 |
| P2 | 前端文件级拆分 | 维持回归基线，按实际维护问题渐进拆分 |
| P3 | CI 构建、签名、公证、自动更新 | 1C 真实闭环跑通，且明确分发需求后 |
| P4 | React 等框架 | 实际必要时重新评估 |

原评审提出 D0 半天、前端拆分 3–5 天，只能作为粗略工作量假设，不是承诺。实际估算以两个平台打包、CLI 和数据锁验证为前提。不要并行修改同一核心文件；先冻结共享契约，再开展可独立测试的开发任务。

## 11. 最终产品形态

```mermaid
flowchart TB
    subgraph Macs["macOS · DMG"]
        MAC["原生窗口 / 菜单栏 / Command 快捷键"]
    end
    subgraph Wins["Windows · EXE"]
        WIN["原生窗口 / 托盘 / Ctrl 快捷键"]
    end
    MAC --> SHARED["同一份 Cabinet 业务与 UI 代码"]
    WIN --> SHARED
    SHARED --> LOCAL["本地优先<br/>独立安装 · 本地数据 · 后台执行"]
    SHARED --> TASK["任务工作台<br/>收件箱 · 待澄清 · 看板 / 表格 · 任务详情"]
    TASK --> COLLAB["任务内协作动态<br/>证据 · 交接 · 决策卡"]
    COLLAB --> DECISIONS["全局待你决策<br/>跨任务汇总 · 授权续办"]
```

示意图描述目标形态。看板、表格和随手记提供录入与回查。1B 在任务详情提供协作动态。1C 在该视图处理决策卡并手动继续，阶段 2 汇总全局「待你决策」并按授权续办。系统提醒可打开原任务和证据。

**Electron 是个人 Agent 协作与审理工作台的本地桌面宿主。**

## 12. 待决策与未验证项

| 项目 | 当前假设 / 决策 | 验证方式 |
| --- | --- | --- |
| 是否对外分发 | 首期自用 | 1C 真实闭环通过且分发需求明确后进入 D3 |
| 前端是否持续做大 | 不预设一定换框架 | D2 后评估真实维护成本 |
| Apple Developer 账号 | 未确认 | 对外分发前确认 |
| Electron 版本 | `package.json` 已锁定 45.5.0 | 升级时复验双平台安装包 |
| node:sqlite / UtilityProcess | Windows 打包完成读写和会话重启核对，macOS 完成 Runtime 启动冒烟 | 按 1B / 1C 真实用例补 macOS 数据和 Agent 恢复验收 |
| 图标启动 PATH / macOS launch 环境 | 尚未实际验证 | Finder、Dock、桌面快捷方式启动真实 CLI |
| Mermaid 图 | 设计示意 | GitHub 渲染与实际实现后复核 |

第 6 节按日期保存桌面验收记录。任务清单跟踪实现进度，验收表跟踪各平台的覆盖范围。

参考 Electron 官方文档（实施时复核所选版本）：

- [Process Model](https://www.electronjs.org/docs/latest/tutorial/process-model)
- [UtilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)
- [Security](https://www.electronjs.org/docs/latest/tutorial/security)
- [Context Isolation](https://www.electronjs.org/docs/latest/tutorial/context-isolation)
- [IPC](https://www.electronjs.org/docs/latest/tutorial/ipc)
- [Fuses](https://www.electronjs.org/docs/latest/tutorial/fuses)
- [Environment Variables](https://www.electronjs.org/docs/latest/api/environment-variables)
- [App](https://www.electronjs.org/docs/latest/api/app)
- [Dialog](https://www.electronjs.org/docs/latest/api/dialog)
- [Code Signing](https://www.electronjs.org/docs/latest/tutorial/code-signing)

## 13. 最终决策

**保留 Electron、Node.js、SQLite 和现有前端。以 D0 安装包和 D1A 契约为基线，优先完成 1B、1C 及其所需的 D1B 恢复能力。**

D2 用回归基线保护已验证能力。D3 随真实协作和分发需求推进。
