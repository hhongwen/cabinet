# Task Inbox

> 想到什么丢进来，模型判断它是什么、多重要、属于哪个项目，
> 再整理成一份能直接派给 Agent 的需求说明。

默认进入工作台。通过底栏收件，在「全部任务」中切换看板与表格，或从首页直接打开待办和交付。处理决定时先选答案，再核对确认按钮写明的去向。可以仅更新共识，也可以交回会话。

任务完成时，系统会取消仍在等待、暂缓或待补证的决定，保留历史与原因。已完成任务不能直接续办旧决定。重开任务后可以发起新决定。升级时不会批量改写旧数据。

---

## 一分钟装好

**Windows**

```cmd
install.cmd
```

**macOS**

```bash
./install.command     # 或在 Finder 里双击 install.command
```

四件事：查 node、把程序文件装到 `~/.config/cabinet/app`、起服务、等端口起来。

想要桌面快捷方式和开机自启：

| | Windows | macOS |
|---|---|---|
| 桌面快捷方式 | `mklinks.cmd` | `./mklinks.command` |
| 开机自启 | `autostart.cmd` | `./autostart.command` |
| 取消自启 | `autostart.cmd off` | `./autostart.command off` |

mac 的开机自启走 launchd（`~/Library/LaunchAgents/com.cabinet.task-inbox.plist`），
plist 里写的是 node 的绝对路径 —— launchd 的 PATH 很短，brew 装的 node 找不到。

> **从 Windows 拷过来的仓库**：`.command` 文件必须是 LF 换行、带可执行位。
> 仓库里已经有 `.gitattributes` 管换行，`install.command` 会补 `chmod`。
> 如果是压缩包传过去的，先跑一次 `chmod +x *.command`。

## 飞书会话升级（数据库 v33）

- 群聊只响应明确的 `@机器人`。旧绑定的 `all`（所有消息）和 `thread_auto`（关联话题免 @）在升级时统一迁移为 `mention`。
- 私聊要求在 Cabinet 中预先配置主人 `open_id` 或白名单。设置了白名单时只接受名单内用户。旧私聊会话会重新校验身份，旧 Codex 对话会在独立状态目录中开始新会话。
- 普通项目群成员可以补充说明。改状态、归档、删卡、派工和拍板使用同一权限规则，需主人、白名单权限或群级授权。
- OpenCode 联网搜索仍按会话开关。获准用户用 `/search 公开搜索词` 提交，群聊中还需先 @ 机器人。只有提交的原词可以外发，关闭开关会取消正在运行的搜索回合。请只提交可公开的搜索词。

## 怎么打开

| 方式 | Windows | macOS |
|---|---|---|
| 整页 | `start.cmd` | `./start.command` |
| 只开随手记 | `start.cmd quick` | `./start.command quick` |
| 直接访问 | http://127.0.0.1:46001/ | 同左 |
| 命令行 | `node cli.mjs ls` | 同左 |

启动脚本都先探端口，已经在跑就直接开窗。

**独立窗口**用 `chrome --app`（或 Edge）。Windows 走 `window.cmd`，
mac 走 `start.command` 里的 `open -na`，两者都是无地址栏无标签页的独立窗口。
mac 上没有 Chromium 系浏览器就退回默认浏览器普通标签页 —— 功能不缺，只是没有独立窗口。

## 跨平台

核心逻辑（`core.mjs` / `server.mjs` / `classify.mjs` / `brief.mjs` / `chat.mjs` / `cli.mjs` / `board.html`）
是纯 Node + 标准库，没有一处 import 宿主 API，Windows 和 macOS 跑的是同一份代码。
平台差异只在三个地方，都做了分支：

| 能力 | Windows | macOS |
|---|---|---|
| 选文件夹对话框 | `pickdir.ps1` + PowerShell | `osascript` 的 `choose folder` |
| 浏览器独立窗口 | `window.cmd` + `chrome --app` | `start.command` + `open -na --args` |
| 开机自启 | Startup 文件夹放 `.cmd` | launchd LaunchAgent |
| CLI 兜底通道 | `%APPDATA%\npm` 下的 `.exe` / `.js` | `/opt/homebrew`、`/usr/local` 下的 `lib/node_modules` |

Linux 没专门适配，但选文件夹会**自动降级**到页面里逐层点目录（`/api/browse`），
其余部分理论上直接能跑。

### 界面操作

| 操作 | 效果 |
|---|---|
| 底栏输入 | Enter 存下 · Shift+Enter 换行 · Ctrl+V 贴图 |
| 点卡片 | 右侧滑出抽屉；顶部有「需求整理 / 挂载 AGENTS」两个页签 |
| 点抽屉页签 | 切换内容；页签固定，内容区各自滚动 |
| 需求整理底部「讨论」 | 展开 / 收起 Cabinet 对话，默认折叠 |
| 抽屉底部输入框 | 随页签切换：讨论展开时改任务；挂载 AGENTS 时发给 Agent |
| 拖卡片 | 换列（待澄清的拖不动，会提示先去确认） |
| 点侧栏状态/项目 | 筛选，再点取消 |
| 点侧栏「待澄清」 | 切到待澄清页签（常驻，0 也显示） |
| 点「已完成」右侧的「归档」 | 切到归档视图，那里能取回 |
| 拖侧栏项目 | 排序（「默认」拖不动） |
| 设置里项目的 ↑ / ↓ | 一次挪一位 —— 手机上拖拽不工作，这是那边的唯一入口 |
| 抽屉里点标题 | 就地改，Enter 保存 · Esc 取消 |
| 抽屉「原始描述 → 编辑」 | 改原文，不影响附件和对话 |
| 需求整理 →「讨论」 | 贴图 / 拖文件都能发，纯文件不写字也行 |
| 挂载 AGENTS 的底部输入框 | 发给 Agent，Ctrl+Enter 发送；暂不支持附件 |
| 标题右边「看板 / 表格」 | 换一种画法，筛选和抽屉都是同一份 |
| 卡片上「▾ 子项 2/5」 | 就地展开子项清单，点一条跳过去 |
| 点表格一行 | 打开同一个抽屉 |
| 点表格里的负责人 / 工时 / 计划日期 | 直接改，Enter 保存 · Esc 放弃 |
| 点表头 | 按该列排序，再点反向 |
| 侧栏 `‹` | 收起侧栏，左上角小按钮再展开 |
| 按 `n` | 聚焦底栏 |
| 按 `,` | 打开设置 |
| 按 `[` | 收起 / 展开底栏 |
| 按 `Esc` | 先收右侧文档预览 → 再关抽屉 → 关放大图（一层一层退） |

---

## 命令行

```
node cli.mjs                          看所有任务
node cli.mjs add "买咖啡豆"            加一条
node cli.mjs add "写周报" -p 工作 --p0 -c 工作
node cli.mjs ls --todo                只看未开始
node cli.mjs ls --archived            只看已归档
node cli.mjs ls --json                给程序看的输出
node cli.mjs move <id> doing          换列
node cli.mjs done <id>                标完成
node cli.mjs rm <id>                  删除
node cli.mjs archive                  手动跑一次归档（默认 30 天前的已完成）
node cli.mjs unarchive <id>           把一条从归档里取回
node cli.mjs init                     初始化数据目录
node cli.mjs export [文件]            导成 tasks.json（给迁移 / 审阅 / diff）
node cli.mjs backup [文件]            热备份成 .db（服务在跑也能备）
```

优先级：`--p0` 阻塞 / `--p1` 紧急 / `--p2` 常规 / `--p3` 低 / `--p4` 待定（默认）。

`export` 写出来的就是老 `tasks.json` 的形状 —— 跟迁移代码认的格式一致，
所以它既是备份，也是一个能原样倒回去的迁移包。不传路径就落在数据目录，
文件名带时间戳。

---

## 三个入口，一份数据

```
            随手记（Ctrl+V 贴图 / Enter 存下）
                      ↓
对话里说一句 ────→  tasks.db  ────→  看板（拖拽换列）
                      ↑                    ↑
                  CLI 命令            独立窗口 / 浏览器
```

---

## 自动判断

丢进去就行，不用选类型也不用选优先级。收下时**立刻返回**（10~40ms），
模型在后台跑，卡片上短暂显示「判断中…」，完成后自动刷新。

### 优先级 P0–P4

| 级别 | 含义 | 典型场景 |
|---|---|---|
| P0 | 阻塞 | 核心业务中断、线上故障、严重安全漏洞 |
| P1 | 紧急 | 核心功能受限、即将到期的关键需求 |
| P2 | 常规 | 常规迭代、一般体验优化、普通 bug |
| P3 | 低 | 小优化、技术债、长期探索 |
| P4 | 待定 | 文案微调、极低频边缘问题 |

判据是**看后果，不看语气**。轻描淡写说「数据库偶尔断」是 P0；
加三个感叹号说「周报字号要改」还是 P4。

### 类型

`text` / `image` / `image_text` / `link` / `file` / `mixed`。
附件支持任意类型，**文本类会读内容片段**参与判断，
非文本按扩展名和大小描述。

### 够不够开工

除了优先级，模型还会判一次 **`dev_ready`**：这条记录**够不够直接开工**。

- 说清了「动哪个模块、做成什么样、怎么算做完」→ `true`，直接进看板
- 只有一句抱怨、一个模糊方向 → `false`，进**待澄清**，同时用 `dev_gaps`
  列出还缺什么（最多 3 条）

判断倾向是**宁可判 false**：误判成 false 只是多点一次确认，
误判成 true 会让一条含糊的需求直接进开发。

---

## 流水线：待澄清 → 未分配 → 看板 → 归档

一条任务只有一个状态，按下面的顺序闯关，**命中即停**：

| 顺序 | 条件 | 在哪 |
|---|---|---|
| 1 | `archived_at` 有值 | 归档 |
| 2 | `status = done` | 已完成 |
| 3 | `status = doing` | 进行中 |
| 4 | `dev_ready = 0` | **待澄清**（不管项目判没判出来） |
| 5 | 项目是「默认」 | **未分配**（不进看板任何一列） |
| 6 | 其余 | 未开始 |

第 4 条排在第 5 条前面 = **先判断是否澄清**。待澄清里的任务不出现在「默认」筐里，
这两个视图的内容永远不重叠。

```
随手记
  │
  ├─ 初判 dev_ready = 0 ──→ 【待澄清】──点「确认可以开工」──┬─ 项目已定 ──→ 看板「未开始」
  │                                                          └─ 还是默认 ──→ 【未分配筐】
  └─ 初判 dev_ready = 1 ──→ 判项目了吗？ ─┬─ 默认 ──→ 【未分配筐】
                                          └─ 有 ────→ 看板「未开始」
```

### 待澄清

侧栏常驻入口（0 也显示 —— 它的存在本身就是提示）。
卡片上直接显示「还缺：第一条」，抽屉里逐条列出全部。
点「确认可以开工」放行，**按流水线走**：项目已定回看板，项目仍是「默认」就进筐。

`dev_ready = 0` 的任务**拖不动**：拖到「进行中」/「已完成」会被拦下并提示。

### 未分配（「默认」筐）

「默认」不是普通项目，是**模型判不出项目时的收件筐**。它固定在侧栏第一位，
不可拖、不可删 —— 删了会让历史任务指向一个当场重建的同名新 id。

- 图标是收件筐（不是文件夹），名字后面淡写「未分配」
- 计数**只算已澄清的**：待澄清的在它自己页签里数
- 筐里的任务不进看板三列，点侧栏「默认」才看得到
- 卡片上有可点的「默认」徽章，点开是项目选择浮层（可搜索、带任务数、能新建）

### 归档

`done` 超过 **30 天**自动归档。进程启动时扫一次、每次收新任务时再扫一次 ——
**不起定时器**，单机自用多一个定时器就多一条平时看不见、出事又难查的故障线。

- 归档**不删任何东西**：附件、对话、需求说明全留着
- 归档视图里可以「取回」
- 阈值在 `settings` 的 `archive_after_days`，改就直接改库 ——
  一年调一次的参数，不给它做 UI
- `cli.mjs export` **包含**归档任务：备份语义是全都要

---

## 项目：名字 + 别名 + 目录

```json
{
  "name": "诺华-数据分析平台",
  "aliases": ["诺华", "novartis", "NVRP"],
  "dirs": [
    { "path": "D:/WorkFiles/code/novartis", "note": "主后端", "primary": true },
    { "path": "D:/WorkFiles/code/nvrp-adm", "note": "管理后台" }
  ]
}
```

**别名的目录名都会喂给模型**，所以「提到 NVRP」和「提到 nvrp-adm」
都能归到同一个项目。

怎么管：侧栏底部的「设置」按钮（或按 `,`）→ 「项目」区 → 点一行编辑 / `+ 新建项目`。
目录行右边的 📁 会先试系统原生的选择文件夹对话框，不可用时退到页面里的逐层浏览。

**判不出来怎么办**：卡片上出现橙色「选项目」徽章，点开是一个**页面内的浮层**
（不是系统对话框）：顶部能搜、每行带任务数、底部有一行「+ 新建「…」」。
已有项目就归过去，不存在的当场建一个再归过去 —— 输入已存在的名字时
「新建」那一行会变灰，不会发出去让后端回一句「项目已存在」。

名字比较会先归一（去空白、忽略大小写、也算别名），所以「cabinet 」
和「Cabinet」是同一条。**整个页面里已经没有 `prompt()` 了。**

---

## 卡片抽屉

点卡片右侧滑出，结构：

1. **头部**：标题 + 标签（优先级 / 项目 / 类别 / 状态）+ 三个下拉直接改
   - **标题点一下就能改**：Enter 保存、Esc 取消（不落库）、空标题拦住
   - 待澄清的卡片这里会有「确认可以开工」主按钮
2. **页签**：字段行下面是「需求整理 / 挂载 AGENTS」，页签固定、内容各自滚动
   - **需求整理**：原始描述 → 图片 / 附件 → 整理后的需求 → 关系。
     关系放在需求**之后**，不再夹在原文和需求之间；每段可折叠。
     「原始描述」右侧有「编辑」，改原文不会动附件和对话；
     待澄清的会多一段「还缺这些」，逐条列出 `dev_gaps`。
   - **挂载 AGENTS**：会话列表 + 最近结果 + 停止 / 核对 / 删除；
     发消息用抽屉底部的输入框，不再有第二个输入框。
3. **讨论**：并入需求整理页最下面，默认折叠。展开后是 Cabinet 对话，
   说的每句话都会改动任务本身；支持**贴图 / 拖文件**，纯文件不写字也能发。
   气泡里图片能点开放大，文件是个链接。

### 对话不是聊天，是操作

模型返回结构化补丁，不是只回一段话：

```json
{ "reply": "行，改成 P2", "patch": { "priority": "p2" } }
```

- 「改成 P1」→ 真改优先级
- 「这不是诺华的，是欧加隆的」→ 真换项目，顺手把标题里的一起改
- 「你觉得该怎么修」→ 只回话，patch 为空

### 整理后的需求

「生成需求」按钮会读原文、附件内容、项目目录、已有对话，
输出五段：**目标 / 背景 / 要做的事 / 验收标准 / 风险待确认**。

原文没提的关键信息（指标、截止时间、具体模块）会写进「待确认」提问，
**不会自己拍板**。生成过一次就缓存，点「重新生成」才覆盖。

### 文档预览（右侧展开）

需求整理页签现在会占满内容区的高度；点需求说明上的「展开」会把抽屉
拉宽成左右两栏：左边照旧改字段、讨论，右边一整条高度都是文档。

- 两栏之间那条线可以拖，宽度记在 `localStorage`（`ti.drPaneW`）
- 「需求说明 / 原始描述」两个页签，外加一个「复制」拿 markdown 原文
- 窗口窄于 1080px 时不分栏，预览直接铺满抽屉 —— 各剩 400 宽谁都读不下去
- markdown 支持标题 / 列表 / 粗体 / 行内代码 / 链接 / 引用 / 分隔线 /
  围栏代码 / 表格。**没有引第三方库**，全部在 `board.html` 的 `mdToHtml()` 里，
  约 90 行；文本一律先 `esc()` 再拼标签，链接只放行 `http(s)://` 和 `/`

---

## Agent 会话（阶段 1A）

抽屉里的 **Agent 会话** 是外部 CLI 的持久会话，和上面的「与 Cabinet 对话」不是一回事：

| | 与 Cabinet 对话 | Agent 会话 |
|---|---|---|
| 谁在回 | Cabinet 的模型通道 | OpenCode CLI |
| 能做什么 | 改这张卡的字段、讨论方案 | 真正读代码、跑命令、改文件 |
| 数据在哪 | `messages` 表 | `agent_sessions` / `session_turns` |
| 一轮结束 | 返回一段话 + 结构化补丁 | 更新 Turn 状态和结果，**不改任务状态** |

### 怎么用

1. 打开卡片抽屉 → **Agent 会话** → **挂一个**
2. 选角色（开发 / 审阅 / 规划 / 测试）、Agent、工作目录和模型
   - 项目里配了默认 Agent / 模型时，新会话自动继承
   - 工作目录默认取项目的「主要目录」
3. 在输入框里发消息；`Ctrl+Enter` 发送
4. 运行中显示「执行中」，可以点 **停止**；结束后显示结果
5. 服务重启后如果这一轮没跑完，会显示 **待核对**，点 **核对状态** 让 Cabinet
   用 `opencode session export` 对回原 Session

> **任务需求会自动带上**：每个 Session 的第一轮会把任务卡的标题、编号、项目、
> 角色、原始描述和 `brief` 拼进 prompt；补丁前创建的老 Session 会在下一条消息
> 自动补一次，之后只发你在输入框里写的内容。`context_seeded_at` 记录是否已经发过。

### 几条硬规则

- **工作目录在首次发送后不能改**。OpenCode 的 Session 按工作目录归属，换了目录同一个 ID 可能打不开。
- **同一会话同时只跑一轮**。运行中再发会得到 `409`，不会排两个 Turn 抢同一个会话。
- **Turn 完成 ≠ 任务完成**。Cabinet 不会因为 Agent 说完成就把卡片改成已完成。
- **任务上下文只随首轮发送一次**。之后只发你这一轮写的内容；`brief` 改了不会自动重发，
  需要重新挂一个会话（1B 的 `TaskContext` 会解决持续更新）。
- **重启不猜结果**。未完成的 Turn 一律先标 `unknown`；只有导出明确证明完成时才改 `completed`。
- **Agent 以 `--auto` 运行**，会在工作目录直接执行命令（自动批准权限）。这是非交互模式的必要前提，工作目录要自己选对。
- **默认 30 分钟超时**，超时会中止并落 `failed`；`AGENT_TURN_TIMEOUT_MS` 可覆盖。
- **删除会话会清历史**：会话、所有 Turn 和 `sessions/<turn>.jsonl` 一起删；运行中的会话先停止。
- **同一数据目录只允许一个服务实例**（`server.lock`）。端口回退不会绕过这条 —— 两个实例共享 WAL 会让启动恢复互相抢 Turn。 回收过期锁时由 `server.lock.reclaim` 串行保护；若回收过程异常崩溃遗留该文件，先确认没有 Cabinet Runtime 正在使用数据目录，再手工清理该回收门，不能盲删。

### 数据和证据

```
agent_sessions   一个角色实例一条：task_id / role / agent / external_session_id / working_directory / model / status
session_turns    每一轮：status / user_text / result_text / error / events_file / external_ref / 起止时间
```

每轮的原始 JSONL 事件落在数据目录的 `sessions/<turn_id>.jsonl`，删任务时一起清掉。
目前只有 OpenCode 一个 Adapter；Codex 留到 1C。Agent 会话暂不支持图片 / 文件附件。

## 需求查证（1B 已有本地实现）

开发/运维任务在分类后、有项目目录时目前会自动排队只读查证，也可在任务详情手动触发；抽屉展示事实、建议、仍需确认和未核实项。查证使用快照与独立只读 Agent，记录原始事件与元数据。**当前版本尚无独立项目 opt-in，配置客户项目目录前注意模型传输与敏感内容风险。** 路径过滤不是内容脱敏；不得将此说明理解为已满足细粒度权限或 OS 沙箱。

显式授权、需求/仓库快照版本绑定、引用核验、退出恢复和阻塞性取舍处理是 1B-0 待办。见[本地验证](../docs/plans/2026-11-30-verification-1b.md)与[问题清单](ISSUES.md#协作审理前置问题2026-12-02)。

## 模型接入：三条通道自动降级

按顺序探测，第一个能用的就走：

| 顺序 | 通道 | 地址 | 图片 | 特点 |
|---|---|---|---|---|
| 1 | **magpie** | `127.0.0.1:3425/v1` | base64 直接给 | 最快，不要 key |
| 3 | **opencode** | CLI | ✗ | 进程启动慢，纯兜底 |
| 4 | **codex** | CLI | ✗ | 同上 |

`GET /api/backend` 看当前哪几条通。

### 在页面上选

侧栏底部那个「设置」按钮（或按 `,`）：

- **模型通道** —— auto / magpie / opencode / codex
- **模型** —— 输入框带下拉，65 个模型现拉，标了哪些支持图片
- **开关** —— 关掉就只收不判

保存立刻生效，不用重启。

设置存在 `tasks.db` 的 `settings` 表里（键值）：

```json
{ "backend": "auto", "model": "auto/deepseek-v4.1-flash", "classify": true }
```

老版本存在 `settings.json`，首次建库时一并搬进 `settings` 表。

### 为什么优先 magpie

OpenAI 兼容，少一跳，图可以直接给 base64：

```json
{ "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } }
```

走别的通道就没这么舒服 —— 有些要求先上传换成
`http://localhost:23001/api/gallery/cache/xxx.png` 才能用，否则模型说「没看到图片」。

### 不需要把 Cabinet 接进 magpie 的 agents

`magpie ls` 里那些是 **agent 配置**（管某个 CLI 用哪个模型、什么推理强度）。
Task Inbox 要的是「问一句拿个 JSON」，属于**调模型**不是**派 agent**。
走 `/v1/chat/completions` 就够了。

---

## 两张卡可以是同一件事（合并 / 拆分）

随手记的时候经常这样：先说「筛选条挪位置」，过一会儿又记「减少纵向空间」——
其实是同一件事。或者反过来，一条卡里塞了四件不相干的事。

**合并不删东西。** 这是硬规则。

### 合并

抽屉 →「关系」→「合并到别的卡」→ 勾选要并进来的卡 → 提交。

```
合并前    A（筛选条挪位置）        B（减少纵向空间）
              ↓ 合并
合并后    C【合】筛选条挪到标题行右侧
            ├── merge_parent → A
            └── merge_parent → B
```

- 产物是一张**新卡**，不是把 B 塞进 A —— 塞进去的话 A 既是「原来的 A」
  又是「合并后的」，三个月后看它的创建时间会想不通
- A、B **不删、不归档**，只是标成 `merged_into = C`，**变成只读**
- A、B 的**对话和附件原地不动**，不搬
- A、B 不再出现在看板任何一列，唯一的入口是 C 上的【合】徽章（点开能看到原始卡）

**撤销合并**：C 的抽屉头部有按钮。旧卡全部解锁，C 自己被归档（不是删除）。

### 拆分

抽屉 →「关系」→「拆成几条」→ 一行一条 → 提交。

- 原卡**内容一个字不动**，状态标成 `done`，备注追加「已拆分为 N 条：【…】」
  （不引入第五种状态 —— 拆分这个动作确实结束了，一件含糊的事变成了 N 件清楚的）
- 新建 N 张子卡，原卡用 `split_of` 指向它们
- 原卡上出现【拆】徽章，点开是子卡清单

### 数据形状

一张 `links` 表装四种关系，`kind` 区分：

| kind | 方向 | 语义 |
|---|---|---|
| `merge_parent` | 合并后的卡 → 被合并的卡 | 我从哪来 |
| `split_of` | 原卡 → 子卡 | 我拆出了谁 |
| `parent` | 子 → 父 | 我属于谁 |
| `depends_on` | 卡 → 前置卡 | 我要等谁 |

设计判断和一串实现时踩到的坑见 [../docs/relations-and-table.md](../docs/relations-and-table.md)。

### 层级（父子）

卡片上会出现「▾ 子项 2/5」，点开就地展开一张子清单（最多 6 行）。
**看板里不做缩进树** —— 三列会让父子跨列，缩进没意义；表格里才缩进。

- 最多 **5 层**（根算第 1 层），第 6 层会提示「该拆项目，不是加深层级」
- **有子项的卡，状态是派生的**：子项全 done 才 done，任一 doing 就 doing。
  所以它的状态下拉是禁用的（后端也会拒）
- 表格里才有真正的缩进 + 折叠

### 依赖（前置）

「这张要等那些做完」。卡片上出现【等 N】徽章，点开能看到在等谁。

- **前置没做完时拖不进「进行中」/「已完成」**，会提示还等哪几条。
  拦截在后端（`applyStatus`），CLI 和 HTTP 都绕不过
- 往后退（回「未开始」）永远允许
- **前置被合并掉算已完成** —— 否则那个下游永远卡住，又没有入口能解开
- 前置被删除 / 被合并时，下游卡片上会留一行提示「原来的前置 X 没了，重新确认」

### 表格视图

标题右边有 **看板 / 表格** 切换。它不是新页面 —— 筛选、项目、待澄清/归档
全部沿用同一套，切的只是画法，点一行打开的还是同一个抽屉。

```
编号   名称          状态    优先级   项目      负责人  预估  实际  计划开始    计划结束    关系
T-001  检查部署状态   进行中  P1 紧急  诺华      —      —     —     —          —         —
T-014  表父卡       未开始  P2 常规  Cabinet   张工    8     6.5   11-25      11-30      【合】
  T-015  子项一       已完成  P2 常规  Cabinet   —      —     —     —          —         —
```

- **负责人 / 预估工时 / 实际工时 / 计划开始 / 计划结束 可以直接点格子改**
  （Enter 保存、Esc 放弃、值没变不发请求）
- 点表头排序，再点一次反向；空值一律排最后
- 有子项的行缩进 16px/层，箭头折叠
- 表格是内容层，**不用玻璃**；表头 sticky，窄屏横向滚动不挤

---

## 数据

```
~/.config/cabinet/
  tasks.db        ← SQLite，唯一真相（WAL 模式）
  tasks.json      ← 老版本遗留，首次建库时自动迁进来，之后不再读
  images/         ← 贴进来的图
  files/          ← 附件
```

环境变量 `TASK_INBOX_DATA` 可以整个覆盖这个目录（换机器、放同步盘都用它）。

用 SQLite 而不是整份 JSON 重写，是为了**多进程安全**：服务进程和 CLI 可能同时
在跑（`cli.mjs` 每次执行都是一个新进程）。JSON 全量重写会互相覆盖，
WAL + `busy_timeout` 不会。

九张表（v11）：

| 表 | 装什么 |
|---|---|
| `tasks` | 任务本体。`payload` / `dev_gaps` 是 JSON 字符串；`dev_ready` / `archived_at` 是流水线那两个位；`merged_into` 指向合并它的那张卡 |
| `messages` | 卡片抽屉里「与 Cabinet 对话」的消息，`ON DELETE CASCADE`；`attachments` 是 JSON（images / files） |
| `projects` | 项目，`aliases` / `dirs` 是 JSON，`sort_order` 是侧栏顺序（「默认」永远是 0）；`default_agent` / `default_model` 给新会话继承，`archived_at` 归档但不删 |
| `links` | 卡片之间的关系边：`kind` + `from_id` + `to_id`，`UNIQUE(kind,from,to)`，两端都 `ON DELETE CASCADE` |
| `agent_sessions` | 一张卡下的外部 Agent 会话：角色 / Agent / 外部 Session ID / 工作目录 / 模型 / 状态 / `context_seeded_at`（任务上下文是否已随首轮发送） |
| `session_turns` | 每一轮的输入、结果、错误、事件文件、外部 messageID、起止时间；同一会话用部分唯一索引保证只有一轮没结束 |
| `verifications` | 需求查证记录、requirement_hash、结构化结果、运行状态、Session、事件与快照元数据 |
| `settings` | 通道、模型、`archive_after_days` 这类键值 |
| `meta` | 库版本号，迁移用 |

**schema 版本**：现在 **v11**。加字段时 `SCHEMA_VERSION +1` 并在 `MIGRATIONS` 里补一条，
**一次改动只占一个号** —— 分两次加字段时，后落地的那条会被
`fromVersion < SCHEMA_VERSION` 跳过，字段永远补不上。

```
v2  needs_project
v3  dev_ready / archived_at / messages.attachments / projects.sort_order
v4  dev_gaps
v5  links 表 + tasks.merged_into / tasks.split_state
v6  tasks.link_warn（前置断开时给下游留一句提示）
v7  tasks.parent_id + idx_tasks_parent（层级）
v8  seq_no / plan_start_at / plan_end_at / owner / estimate_hours / actual_hours（表格）
v9  agent_sessions / session_turns + projects.default_agent / default_model / archived_at（1A 会话）
v10 agent_sessions.context_seeded_at（任务上下文随首轮发送一次）
v11 verifications / tasks.brief_source（需求查证与 Brief 来源）
```

老数据自动迁移：建库时如果目录里还有 `tasks.json` 而且 `tasks` 表是空的，
会一次性导入，然后把 JSON 改名留档。**不删任何东西。**

`claimed_by` 是给以后 agent 领任务留的。领的时候用条件更新：

```sql
UPDATE tasks SET status='doing', claimed_by=?
WHERE id=? AND status='todo'
```

看影响行数是不是 1。两个 agent 同时抢，只有一个抢得到。

---

## 部署：只有一种跑法

```cmd
start.cmd        起服务并开窗口（日常用这个）
serve.cmd        只起服务，不开窗口（开机自启用这个）
stop.cmd         停服务
```

它是一个**独立应用**，宿主进程就是 `node server.mjs` 自己。早先它同时被当成
Alma 插件：插件在 Alma 进程里起同一个 HTTP 服务、开机就抢 46001，于是「改完
代码要重启」等于「退出整个 Alma」。现在那层壳已经拿掉了，改完代码
`stop.cmd` + `start.cmd` 两步就生效。

同一个数据目录只允许一个服务实例：启动时会在数据目录写 `server.lock`，
第二个实例（哪怕落到 46002 回退端口）会直接拒绝启动。换数据目录用
`TASK_INBOX_DATA`，不同目录可以并行。

独立 Web 服务（`npm run server` / `node server.mjs`）与桌面模式均检查请求 Host/Origin；Web 首次访问会弹用户名密码框，用户名 `cabinet`，密码位于数据目录的 `web-auth.token`（默认 `~/.config/cabinet/web-auth.token`，Unix mode 0600；Windows 使用用户数据目录的访问权限）。不要共享密码文件；需要轮换时关闭 Runtime、移除密码文件后再启动。应用外脚本可以发送 `x-cabinet-token`，匿名健康检查仅允许 `GET /healthz`，不返回业务数据。仅监听本地回环地址，不支持公网直连。

> **从没有 `server.lock` 的旧版本升级**：先 `stop` 旧服务再 `start`。
> 旧进程不持有锁，新版锁检测不到它；直接启动可能落到 46002，变成两个实例共享同一个库。

> 升级注意：数据目录从 `~/.config/alma/task-inbox/` 搬到了 `~/.config/cabinet/`，
> 旧目录保留没删，确认新的能用了再自己清理。

---

## 文件结构

```
task-inbox/
  core.mjs       任务逻辑（纯 Node，不依赖任何宿主）
  runtime.mjs    共享启动/关闭入口：数据锁、初始化、归档、恢复、退出顺序
  storage.mjs    SQLite 底层：驱动探测 + 建表 + 语句包装
  server.mjs     HTTP 服务（createHandler + listen），命令行入口调 runtime.mjs
  classify.mjs   判类型 / 优先级 / 项目
  brief.mjs      整理成需求说明
  chat.mjs       卡片抽屉里的对话
  backend.mjs    模型通道与降级
  browse.mjs     目录浏览
  cli.mjs        命令行
  pickdir.ps1    Windows 选文件夹对话框（mac 用 osascript，写在 server.mjs 里）
  board.html     全部界面（单文件，无构建）
  STYLE.md       样式规范：三层材质 / 颜色 / 控件总则 / z-index / 降级
  style-audit.mjs 样式体检脚本（提交前跑，见下）

  # Windows
  install.cmd / start.cmd / serve.cmd / window.cmd / mklinks.cmd / autostart.cmd

  # macOS
  install.command / start.command / serve.command / mklinks.command / autostart.command
  _lib.sh        mac 脚本共用：端口探测 / 等端口 / 查 node
```

`core.mjs` 和 `server.mjs` 都不 import 宿主 API，所以插件只是个外壳。

### 改样式之前

界面全在 `board.html` 一个文件里，改之前读 [STYLE.md](STYLE.md)，改完跑：

```bash
node style-audit.mjs
```

它会拦住几类最常见的跑偏：`:root` 外写死颜色、绕过控件总则自己重写按钮材质、
重复定义同一个选择器、白字配 `--orange`（对比度不够）、玻璃层漏登记降级。

`board.html` 里那三段 `@supports` / `@media (prefers-reduced-*)` 是材质降级，
新增任何 `backdrop-filter` 都要去登记，否则老浏览器上会糊成一片。

---

## 已知限制

### 项目自己的问题

完整的清单在 [ISSUES.md](ISSUES.md)，带证据和复现步骤。

**2026-11-23 修掉的一批**（每条的证据和踩坑都在 [ISSUES.md](ISSUES.md)）：

| 原来 | 现在 |
|---|---|
| 改了代码不重启不生效，还看不出来 | `/api/ping` 和 `/api/state` 带 `stale`；磁盘代码比进程新时页面顶部挂黄条；`install.cmd` 装完自动停旧服务 |
| 「选项目」徽章从不出现 | `needs_project` 真的进了库（schema v2，迁移机制同时补上） |
| 删任务后附件永久残留 | 删任务时一起清附件，且只清 payload 里指向本目录的文件 |
| 超 12 MB 传不上去，报错 `fetch failed` | 请求体上限 40 MB，超限返回 413 和一句人话；附件 25 MB、图片 12 MB 都真的能到 |
| 分类卡在「判断中…」永不恢复 | 启动时把超 5 分钟的 `pending` 收成 `failed` |
| 界面不能删任务 | 抽屉右上角「删」，带确认和附件数提示 |
| 每 3 秒全量轮询，后台也拉 | 隐藏时不轮询；轮询带 `?since=`，库没变只回 150 字节且不重绘（401 条时省 99.9%） |
| 首屏失败只插一行红字 | 有「重试」按钮 |
| 没有备份 / 导出 | `node cli.mjs export` 导出 tasks.json 形状 / `backup` 用 VACUUM INTO 热备 |
| classify / chat 没有测试 | `node test-parsers.mjs`，65 项，假 backend 覆盖畸形输出、patch 白名单、队列与路由 |
| 分类失败后完全没救（点都没得点） | 抽屉里有「未判断 · 重试」；PATCH 也不再能写 `classify_*` 造出卡死态 |
| 分类排队用 `setInterval` 空转 | 显式等待队列；`/api/backend` 带 `queue:{running,waiting}` 水位 |

**2026-11-23 夜里第二批**（流水线那一轮）：

| 原来 | 现在 |
|---|---|
| 模型判不出项目就混在「未开始」里 | 「默认」是未分配收件筐，独立视图、独立计数，不进看板三列 |
| 信息不够的需求直接算待办 | `dev_ready` 初判 + 「待澄清」页签，用 `dev_gaps` 列出还缺什么 |
| 已完成越堆越长，`/api/state` 全量返回 | 30 天自动归档，`list`/`state` 默认排除，归档视图能取回 |
| 卡片页改不了标题和原文 | 抽屉里就地编辑，Enter 保存 / Esc 回滚 / 空标题拦住 |
| 对话框发不了文件和图 | 贴图、拖文件都行，纯文件不写字也能发；气泡渲染缩略图 |
| 项目顺序只能按创建时间 | 侧栏拖拽排序 + 设置里 ↑/↓（手机端唯一入口）；「默认」钉死第一位 |
| `deleteProject` 能删掉「默认」 | 拒删，且删别的项目时任务回落收件筐而不是随便塞进某个真项目 |
| 选目录会拉起 PowerShell 黑框 | `windowsHide: true`，只剩系统文件夹对话框 |
| 设置图标是「太阳」 | 8 齿齿轮，13px 下仍可辨 |
| 底栏「P2 常规 · 工作」永久驻留 | 那是分类回声，6 秒后自动消失；顺带修了提示出现时输入框被顶上去 19px |

**还留着的**：搜索、分页（任务过 100 条再做）；手机端看板卡片的跨列拖拽
（用抽屉里的状态下拉替代，功能不缺）；1A 只有 OpenCode、Agent 会话不支持图片/文件、
不做自动交接；UI 暂不暴露「显式绑定已有 `ses_`」和 `force:true` 新建第二条会话
（API 支持 force；换会话可以删除后重建）。详见 [ISSUES.md](ISSUES.md)。

### 测试

```bash
node test-sqlite.mjs        # 存储层 + schema 迁移 + 卡片关系 + 层级 + 表格 + 会话，412 项
node test-agent.mjs         # 事件解析 / Turn 运行器 / CLI 解析 / 导出核对 / 上下文，89 项
node test-agent-http.mjs    # Session / Turn HTTP 路由 + 409 + 删除保护 + 锁，47 项
node test-parsers.mjs       # classify / chat 解析层 + 队列路由，86 项，不碰真模型
node style-audit.mjs        # 界面样式规范
```

---

## 下一步

协作、查证、交接、审理、工作台与接管均已有本地实现。实际验收范围见[工作台记录](../docs/plans/2026-12-12-workspace.md)、[协作交付计划](../docs/plans/2026-12-02-collaboration-delivery.md)和[产品路线图](../ROADMAP.md)。

1A 的持久执行适配器目前为 OpenCode，Agent 会话的输入为文本。1C 由用户选择接收会话和确认投递，阶段 2 按明确授权的规则推进。

---

*2026-11-20 起 · 2026-11-23 重构*


### 本地项目测试：多仓库项目（schema v36）

单仓库项目原有 `test_command` 不变。若项目包含多个独立 Git 仓库，
在项目设置「按仓库配置测试命令」填写每行一个 `Git 根目录绝对路径 | 测试命令`，例如：

```
/work/project/backend | python -m pytest -q
/work/project/frontend | npm test
```

API 使用 `test_targets: [{workspace, command}]`；路径保存为真实 Git 根目录，
必须位于已配置项目源目录中。该设置不是新增项目工作目录，也不扩大只读查证授权。
多仓库模式以已核验 Diff 的 workspace 精确选择命令；未配置对应仓库会阻止测试/验收，
不会回退到其他仓库或原单仓库命令。执行前和获得工作区锁后重新校验配置，
验收仍要求当前版本一致并保留测试命令、真实退出状态与日志。
开发会话需要选择实际 Git 仓库作为工作目录，不能只在非 Git 父目录启动并期待自动发现子仓库。
仅登记可安全执行、环境已隔离的命令；不要把生产数据库测试、自动部署、写入业务数据或修复文件的命令配置为自动测试。


### 恢复已存在的 Git 提交（包括多仓库任务）

如果开发会话在非 Git 父目录中完成并已提交代码，Cabinet 可能无法自动采集 Diff，
交付单停在「交付受阻」。在补录入口逐行填写 `Git 根目录绝对路径 | 起始提交 | 结束提交`。
起始提交是本任务改动之前的明确 Git 提交（不是分支名），结束提交必须等于当前 HEAD。
系统核对每个 Git 根目录均在原项目源目录内、范围存在且起始提交是结束提交的祖先，
展示完整脱敏补录 Diff、具体文件、准确提交哈希以及不属于提交的其他本地改动。
由于非 Git 父目录没有原始执行前快照，系统无法自动证明涉及仓库名单完整；必须人工确认完整名单。
仅明确确认全部涉及仓库均已列出且选定改动均属于当前任务后，才生成绑定当前需求、共识、开发回合与完整提交范围的证据。
与提交文件重叠的本地未提交改动、任意越权目录、过期 HEAD、子模块和符号链接会阻止恢复。

「逐仓库隔离测试并审阅」显式启动验收；每个仓库从精确 Git 提交建立临时独立副本，
不读取原工作区未提交文件，不继承业务环境变量或项目目录内 PATH。测试命令必须由项目设置明确指定，
不会擅自安装依赖、使用生产库、从原始目录复制 .env / .venv / node_modules、修改原仓库或推送。
如果隔离环境缺少依赖，测试会明确失败；须先提供适用于隔离环境的安全命令和测试依赖方案，
不能用原仓库工作区测试、人工登记结果或单仓库通过来代替。所有仓库测试通过后，
在独立的 Codex 只读审阅会话中核对全部提交及跨仓库协作（普通 OpenCode 只读快照可能省略文件，暂不支持）；必须收到明确覆盖每个完整提交的审阅回执。
用户逐项确认验收标准后签字；当前 HEAD、项目配置、共识、测试或审阅依据不一致时重新验收。
恢复失败不会自动返工；可继续原开发会话，修复后重新补录全部范围，
必须覆盖之前确认的全部仓库及提交，不得遗漏、截断或改写历史。原工作区和历史不被重置或切换。
