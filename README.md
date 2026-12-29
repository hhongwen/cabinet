# Cabinet

> 内阁，也是文件柜。

**Cabinet 是个人的 Agent 协作与审理工作台。**
你交代目标、验收标准和授权范围；Cabinet 组织多 Agent 接力处理，保存共享上下文、成果与证据，并在需要人工判断时呈上问题与选项。

默认打开**工作台**，按任务汇总待处理、待验收、执行中和最近完成的事项。点击问题可直接进入决定，点击交付可核对文件、测试和审阅结论。底栏可随时录入任务，「全部任务」保留看板和表格视图（也可通过 `/#board` 直接进入）。

**任务是事务载体，协作与审理是核心。** 人负责目标和必要决策；Cabinet 负责协调、核验、上报和结案；Agents 负责执行。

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

## 核心文档

- [协作与事务审理架构](docs/architecture/collaboration-governance.md)：分层、对象关系、授权、版本链、协作协议、审理与恢复
- [桌面运行时契约](docs/architecture/desktop-runtime-contracts.md)：Runtime / Data / Instance / Agent / Security 边界
- [使用与部署说明](task-inbox/README.md)：安装、启动、流水线、飞书边界、多仓库测试与回归命令
- [样式规范](task-inbox/STYLE.md)：UI 材质层级、颜色与控件约束

## 核心能力

| 阶段 | 说明 |
|---|---|
| **收 / 判 / 筛** | 底栏随时录入（支持图片/附件/链接），自动判优先级与项目，信息不足自动进入「待澄清」 |
| **理 / 串 / 看** | 抽屉整理需求说明；支持合并、拆分、父子层级与前置依赖；看板与表格共享同一数据与筛选 |
| **持久会话** | 支持 OpenCode 与 Codex 持久会话、多轮续接与只读查证/审阅 |
| **协作与审理** | 按角色生成材料预览、协作动态时间线、双向交接、决策卡、自动送审与授权内结案 |
| **桌面与飞书** | Electron 独立桌面客户端 + 独立 Web 服务 + 飞书机器人双向接入 |

## 快速开始

**Node 独立服务**（需 Node 22.5+，使用内置 `node:sqlite`）

```bash
# Windows
cd task-inbox && install.cmd

# macOS
cd task-inbox && ./install.command
```

访问 `http://127.0.0.1:46001/`。独立 Web 模式首次进入使用用户名 `cabinet`，密码在本机数据目录 `web-auth.token`（默认 `~/.config/cabinet/web-auth.token`）。Electron 客户端无需手输密码。请勿将本地接口暴露到公网。

**桌面客户端（Electron）**

```bash
npm install
npm run desktop     # 本地开发启动
npm run build:mac   # macOS 打包（Windows 使用 npm run build:win）
```

## 回归测试

```bash
npm run test:offline
npm run test:http
npm run test:e2e
```
