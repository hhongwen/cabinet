# Task Inbox

> 想到什么丢进来，自动分类、整理需求说明，并在同一工作台组织多 Agent 协作与审理。

默认进入工作台，按任务汇总待处理、待验收、执行中和最近完成的事项；底栏随时收件，「全部任务」提供看板与表格视图。

## 安装与启动

| 操作 | Windows | macOS |
|---|---|---|
| 安装 | `install.cmd` | `./install.command` |
| 启动并开窗 | `start.cmd` | `./start.command` |
| 仅后台服务 | `serve.cmd` | `./serve.command` |
| 停止服务 | `stop.cmd` | — |
| 桌面快捷方式 | `mklinks.cmd` | `./mklinks.command` |
| 开机自启 / 取消 | `autostart.cmd [off]` | `./autostart.command [off]` |
| 直接访问 / CLI | `http://127.0.0.1:46001/` | `node cli.mjs ls` |

- 安装脚本会校验 Node（需 22.5+，使用内置 `node:sqlite`）、部署文件到 `~/.config/cabinet/app` 并启动服务。
- 同一个数据目录只允许一个服务实例（通过 `server.lock` 互斥）；需要多实例隔离时用环境变量 `TASK_INBOX_DATA` 指定数据目录。
- 独立 Web 服务与桌面模式均校验请求 Host/Origin，仅监听本地回环地址。Web 首次访问使用用户名 `cabinet`，密码位于数据目录 `web-auth.token`（Unix mode `0600`）；脚本调用可传 `x-cabinet-token`，匿名健康检查仅开放 `GET /healthz`。

## 流水线与视图

- **状态链路**：待澄清（信息不足、`dev_ready=false`）→ 未分配（「默认」收件筐）→ 看板三列（未开始 / 进行中 / 已完成）→ 归档（完成 30 天自动归档，可取回）。
- **卡片关系**：支持合并（生成新卡保留来源）、拆分、父子层级与前置依赖（前置未完成时后端拦截进入进行中/已完成）。
- **看板 / 表格**：共享同一份数据与筛选条件；表格支持缩进折叠、列排序及行内编辑负责人、工时与计划时间。

## 数据目录

```text
~/.config/cabinet/
  tasks.db          # SQLite（WAL 模式），唯一数据源
  web-auth.token    # 本地 Web 访问凭据
  images/           # 粘贴的图片
  files/            # 任务附件
```

## 飞书会话与安全边界

- 群聊仅响应明确 `@机器人`；私聊需预先配置主人 `open_id` 或白名单。普通项目群成员可补充说明，改状态、归档、删卡、派工和拍板需主人、白名单或群级授权。
- OpenCode 联网搜索按会话开关，获准用户通过 `/search 公开搜索词` 触发，关闭开关即取消在途搜索。
- 云文档/知识库仅在确认当前私聊用户或群聊为阅读协作者、或链接允许任何人阅读且开启外部访问时读取；正文仅放本轮临时文件与独立模型会话，不复用外部历史会话。
- 生图（`/img` 或自然语言生图请求）只接收本轮用户原话与明确附带/引用的参考图片，不接收模型改写的内部上下文。

## 本地测试与多仓库提交恢复

- **多仓库测试配置**：项目包含多个独立 Git 仓库时，可在项目设置「按仓库配置测试命令」按行配置 `Git 根目录绝对路径 | 测试命令`（API 字段 `test_targets`）。仅登记可安全隔离执行的测试命令，不回退到单仓库命令。
- **补录已存在的 Git 提交**：若开发会话在非 Git 父目录完成提交导致无法自动采集 Diff，可在补录入口按行填写 `Git 根目录绝对路径 | 起始提交 | 结束提交`。系统校验目录权限、祖先关系与 HEAD 一致性，人工确认完整仓库清单后生成证据，并在临时隔离副本中逐仓库测试与 Codex 只读审阅。

## 样式与回归测试

修改 `task-inbox/ui/` 前先阅读 [STYLE.md](STYLE.md)，改完后运行全套离线与 HTTP 回归：

```bash
npm run test:offline   # UI 组装校验、样式体检、核心逻辑与离线单测
npm run test:http      # HTTP 路由、鉴权、Runtime、Autopilot 与恢复测试
npm run test:e2e       # Playwright 浏览器端到端测试
```
