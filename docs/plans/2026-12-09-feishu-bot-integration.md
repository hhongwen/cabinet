# 飞书应用机器人接入方案（1～2 期 · 2026-12-09）

> 目标：为 Cabinet 增加**可配置、默认关闭**的飞书双向沟通通道。用户只需在飞书开放平台创建一个自建应用机器人并在 Cabinet 设置页填入 `App ID` + `App Secret` 开启，即可通过**个人私聊 / 项目群 / 管理群**收发任务、在回复串/话题内澄清与讨论，以及通过交互卡片完成决策拍板与交付验收。
>
> 原则：
> - **唯一真源仍在本地 SQLite (`tasks.db`)**；飞书只是可选通道层，关闭时不建立任何连接、零侵入。
> - **进程内直连官方 SDK 长连接**（`@larksuiteoapi/node-sdk`），不需要公网 Webhook，也不依赖外部 `lark-cli`。
> - **低配置摩擦**：群内成员默认均可 `@机器人` 使用，无需逐个手填 `open_id` 白名单；仍保留可选白名单供需要时收紧。
> - **复用现有业务流**：建卡、分类、查证、对话（`chat.mjs`）、决策（`decisions`）、审理/交付（`review` / `autopilot`）全部走现有同一套核心逻辑，不造第二套状态机。

---

## 1. 会话角色与权限模型

### 1.1 三种飞书会话角色

每个飞书会话（`chat_id`）对应一种明确角色：

| 会话形态 | 角色 (`role`) | 归属范围 | 入站能力（飞书 → Cabinet） | 出站推送（Cabinet → 飞书） |
|---|---|---|---|---|
| **私聊（P2P）** | `personal` | 全局（自动分类或进「默认」筐） | 直接发文字/图/文件建卡；回复消息续聊；查状态/待办/待决 | 兜底推送：未绑项目群的任务，或从私聊发起任务；已核验的主人私聊同时接收重要待澄清/决策/拍板/验收/阻塞通知 |
| **项目群（普通群 / 话题群）** | `project`（绑定 1 个 `project_id`） | 强绑定该项目 | `@机器人`（或话题内）发需求**自动归入该项目**（`keepProject: true`）；回复串/话题内直接澄清与讨论；卡片拍板 | **仅推送本项目**的待澄清、方案拍板、待你决策、交付验收与异常停机 |
| **管理群** | `admin` | 全局跨项目 | `@机器人` 查全局在跑/阻塞/待决/项目概况；显式按任务号操作（如 `T-012 ...`）；可指定项目建卡 | 全局待决策汇总（可选抄送）、异常/超轮次/阻塞告警、未归属项目群的待决事项 |
| **未绑定群** | `ignored`（默认） | 无 | 忽略（不响应，避免机器人进错群误触发） | 不推送 |

> 推荐实践：项目群优先使用飞书**话题群**（`chat_mode = 'topic'`）或普通群的**回复串（Thread）**，天然做到 **1 个话题/回复串 = 1 张任务卡**，并行推进多张任务互不串台。

### 1.2 群聊触发与权限（零白名单上手）

- **默认不要求配置白名单**：`allowed_open_ids` 默认为空数组 `[]`（表示不限制操作者），**绑定后的群里任何成员 `@机器人` 都可使用**，私聊亦直接放行；同时每条建卡/对话/决策动作都会记录触发人的飞书 `open_id`（落到 `source` / 消息元信息 / 决策备注），保证可追溯。
- **防群聊误触发**：
  - 私聊：每条用户消息都处理。
  - 群聊：按群配置 `trigger_mode`：
    - `mention`（默认，最稳）：主群发新消息必须 `@机器人` 才响应；
    - `thread_auto`（可选）：主群建新卡仍需 `@机器人`，但**已绑定任务卡的回复串/话题内**可直接回复免 `@`；
    - `all`（可选，适合一人自用项目群/话题群）：群内所有消息均视为与 Cabinet 交互。
- **高级收紧（可选）**：若后续某群需要限制操作人，可在全局设置里填入 `allowed_open_ids`（非空时仅白名单生效，非白名单消息静默忽略或回一句无权限提示）。

---

## 2. 飞书开放平台前置配置（用户一次性操作）

在设置页内附精简引导清单，方便用户对照配置：

1. 在飞书开放平台创建**企业自建应用**，开启**机器人**能力。
2. 记下 **App ID** 与 **App Secret**，填入 Cabinet「设置 → 飞书接入」。
3. **权限管理（应用身份 / Bot）** 开通以下权限并发布版本：
   - `im:message` / `im:message:send_as_bot`（发消息、回复、更新卡片）
   - `im:message.p2p_msg:readonly`（接收单聊消息）
   - `im:message.group_at_msg:readonly`（接收群里 `@机器人` 消息；若使用 `thread_auto` / `all` 模式则额外开 `im:message.group_msg`）
   - `im:resource`（下载用户发送的图片与文件附件）
   - `im:chat:readonly`（拉取机器人已加入的群列表，供设置页一键绑定）
4. **事件与回调**：
   - 事件订阅方式选择：**使用长连接接收事件（WebSocket）**（无需公网地址）；
   - 添加事件：`im.message.receive_v1`（接收消息）；
   - 开启**回调配置**（同样选长连接）并订阅：`card.action.trigger`（卡片回传交互）。

---

## 3. 数据模型与迁移（`storage.mjs` v27 → v28）

### 3.1 全局设置（复用现有 `settings` 表，零额外表结构）

在 [task-inbox/core.mjs](file:///Users/hanhongwen/Projects/personal/Cabinet/task-inbox/core.mjs) 的 `DEFAULT_SETTINGS` 新增 `feishu` 对象并做归一化：

```js
feishu: {
  enabled: false,          // 总开关：false 时 Runtime 不建长连接
  app_id: '',              // 飞书应用 App ID
  app_secret: '',          // 飞书应用 App Secret（返回前端时可脱敏/支持留空保持原值）
  domain: 'feishu',        // 'feishu' | 'lark'（国际版兼容）
  dm_enabled: true,        // 是否响应机器人私聊
  owner_open_id: '',       // 默认私聊推送对象；留空时自动记住首个私聊用户的 open_id
  notify_level: 'action',  // 'action'（仅待澄清/待决策/交付/告警）| 'all'（含阶段进展）| 'off'
  allowed_open_ids: []     // 可选高级白名单；空数组 = 不限制（群里所有人可 @ 使用）
}
```

> 安全细节：`GET /api/settings` 与 `/api/feishu/status` 返回 `app_secret_set: true/false` 与脱敏掩码（如 `****abcd`），保存时若前端未改 `app_secret`（传空或掩码占位）则保留库内原值，避免密钥明文回显泄露。

### 3.2 新增 3 张 SQLite 表（`SCHEMA_VERSION` 27 → 28）

1. **`feishu_bindings`** —— 群聊绑定配置（项目群 / 管理群 / 忽略）
   ```sql
   CREATE TABLE IF NOT EXISTS feishu_bindings (
     chat_id          TEXT PRIMARY KEY,
     chat_name        TEXT NOT NULL DEFAULT '',
     chat_mode        TEXT NOT NULL DEFAULT 'group',   -- group | topic | p2p
     role             TEXT NOT NULL DEFAULT 'ignored', -- project | admin | personal | ignored
     project_id       TEXT REFERENCES projects(id) ON DELETE SET NULL,
     trigger_mode     TEXT NOT NULL DEFAULT 'mention', -- mention | thread_auto | all
     notify_enabled   INTEGER NOT NULL DEFAULT 1,
     notify_decisions INTEGER NOT NULL DEFAULT 1,      -- 管理群是否抄送全局待决策
     created_at       TEXT NOT NULL,
     updated_at       TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_feishu_bindings_project ON feishu_bindings(project_id);
   ```
   - 约束：同一个 `project_id` 可绑定到 1 个项目群（若重新绑定到新群，提示覆盖或允许 1 对 1 唯一约束）；项目被删除时 `ON DELETE SET NULL` 并由业务层将其回退为 `ignored`。

2. **`feishu_threads`** —— 飞书消息/话题 ↔ Cabinet 任务卡映射
   ```sql
   CREATE TABLE IF NOT EXISTS feishu_threads (
     id              TEXT PRIMARY KEY,
     chat_id         TEXT NOT NULL,
     thread_key      TEXT NOT NULL,       -- 优先 thread_id，其次 root_id，否则建卡消息的 message_id
     root_message_id TEXT NOT NULL DEFAULT '',
     task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     created_at      TEXT NOT NULL,
     updated_at      TEXT NOT NULL,
     UNIQUE(chat_id, thread_key)
   );
   CREATE INDEX IF NOT EXISTS idx_feishu_threads_task ON feishu_threads(task_id, updated_at DESC);
   ```
   - 作用：
     - **入站**：收到回复消息时，用 `(chat_id, thread_id || root_id || parent_id)` 查表直达 `task_id`；
     - **出站**：Cabinet 推待澄清/决策/验收卡片时，查 `feishu_threads` 找到原消息 ID，直接 `reply` 在同一回复串/话题下（若任务是在桌面端建的，则直接发到对应项目群/私聊主窗口，并将新发出的 `message_id` 反向登记进 `feishu_threads`，后续人在飞书里回复这张卡片就能直接续聊）。

3. **`feishu_events`** —— 入站事件与卡片操作持久化幂等表
   ```sql
   CREATE TABLE IF NOT EXISTS feishu_events (
     event_key  TEXT PRIMARY KEY,          -- 'msg:' + message_id 或 'evt:' + event_id
     kind       TEXT NOT NULL,             -- message | card
     task_id    TEXT,
     created_at TEXT NOT NULL
   );
   ```
   - 替代旧版内存 `Set`，重启后也不会因为飞书重推产生重复建卡或重复执行决策。定期清理超过 7 天的旧记录即可（避免表膨胀）。

---

## 4. 模块划分与生命周期集成

新增 **2 个高内聚模块**，与既有代码解耦：

1. **`task-inbox/feishu-transport.mjs`**（薄 SDK 适配层，~180 行）
   - 封装 `@larksuiteoapi/node-sdk` 的 `Client` 与 `WSClient` + `EventDispatcher`：
     - `start({ onMessage, onCardAction, onStatus })` / `stop()`：管理长连接启停与状态回报（`disconnected` / `connecting` / `connected` / `error`）；
     - `testConnection()`：校验 `app_id` / `app_secret` 能否获取 tenant token 并拉取 bot 基本信息（同时拿到机器人自身 `open_id` / 名字，用于精准判断是否 `@了本机器人`）；
     - `listChats()`：分页拉取机器人已加入的群（`im.v1.chat.list`），返回 `{ chat_id, name, chat_mode, description }`；
     - `sendMessage({ receiveIdType, receiveId, msgType, content })` / `replyMessage({ messageId, msgType, content, replyInThread })`；
     - `patchCard({ messageId, card })` / `updateCardByToken({ token, card })`；
     - `downloadMessageResource({ messageId, fileKey, type })`：下载用户发来的图片/文件二进制流，复用 `core.saveImage` / `core.saveFile` 落盘；
     - 内置对网络抖动的轻量重试（仅重试网络/5xx/超时错误，不重试业务错误）。
   - **可测试性**：通过 `opts.transport` 注入假 transport，所有业务测试 100% 离线、零外网。

2. **`task-inbox/feishu-bridge.mjs`**（业务路由 + 卡片构造 + 推送分流，~400 行）
   - 接收 `{ core, queue, runner, autopilot, chatFactory, currentVerification, transportFactory, log }`；
   - **热重载能力**：用户在设置页改了飞书开关或凭据并保存时，调用 `feishuBridge.reload()`，无需重启整个 Cabinet 进程（关开关立即断开长连接，开开关立即重连）；
   - 挂入 [task-inbox/server.mjs](file:///Users/hanhongwen/Projects/personal/Cabinet/task-inbox/server.mjs) 的 `start()`，并在 [task-inbox/runtime.mjs](file:///Users/hanhongwen/Projects/personal/Cabinet/task-inbox/runtime.mjs) 的 `stop()` 中先于 `core.close()` 优雅关闭长连接（受 `server.lock` 单实例锁保护，天然不会出现多实例重复消费）。

3. **依赖与打包检查**：
   - [package.json](file:///Users/hanhongwen/Projects/personal/Cabinet/package.json)：新增 `dependencies: { "@larksuiteoapi/node-sdk": "^1.x" }`；
   - [electron-builder.yml](file:///Users/hanhongwen/Projects/personal/Cabinet/electron-builder.yml)：确认打包产物包含生产依赖 `node_modules/@larksuiteoapi/**` 及其传递依赖（构建后跑一次 `npm run desktop:smoke` 验证）。

---

## 5. 1～2 期完整功能细节

### 5.1 入站消息处理（1 期核心 + 2 期 Thread 对话）

收到 `im.message.receive_v1` 后按顺序执行：

1. **前置过滤**：
   - 忽略非用户消息（`sender_type !== 'user'`，防机器人自回环）；
   - 写 `feishu_events` 做幂等抢占（冲突则静默返回，防飞书重推）；
   - 若 `allowed_open_ids` 非空且发送者不在白名单，直接返回；
   - 私聊：检查 `dm_enabled`，若 `owner_open_id` 为空则自动记下当前发送者；
   - 群聊：查 `feishu_bindings`，未绑定或 `role === 'ignored'` 直接忽略。
2. **解析正文与附件**：
   - 支持 `text`、`post`（富文本提取文字+内嵌图片）、`image`、`file`；
   - 判断是否 `@了本机器人`（比对 `mentions` 里的机器人 `open_id`/key），并剥离 `@_user_x` 占位符；
   - 图片/文件通过 `downloadMessageResource` 下载并校验大小上限（沿用 Cabinet 现有 12MB 图片 / 25MB 附件限制），分别调用 `core.saveImage` / `core.saveFile` 落盘。
3. **确定性路由**：
   - **Step A：命中已绑定 Thread**（查 `feishu_threads`，匹配 `thread_id` / `root_id` / `parent_id`）：
     - 群聊触发检查：`trigger_mode === 'mention'` 时需 `@机器人`；`thread_auto` / `all` 或私聊则直接放行；
     - **指令分流**：
       - `/plan <补充>` / `/dev <补充>` → 若需把消息发给该卡对应的持久 Agent Session，按显式指令转发（若会话正忙则返回明确提示）；
       - `状态` → 返回该卡当前阶段、优先级、阻塞项、最近 Turn 摘要；
       - 其他普通回复（含图片/文件）→ **走现有卡片对话逻辑（复用 `/api/chat` 同一套 `chat.reply` 流程）**：写入 `messages`、应用结构化 `patch`（改优先级/状态/项目/备注）、收敛 `dev_gaps`，把模型回复直接回在该 Thread 下。
   - **Step B：未命中 Thread，先检查群聊触发门槛**：
     - 群聊若 `trigger_mode !== 'all'` 且未 `@机器人` → 忽略。
   - **Step C：全局/项目查询命令**（不建垃圾任务）：
     - `帮助` / `help` / `?` → 返回简洁用法说明（根据当前是私聊/项目群/管理群动态给出对应提示）；
     - `状态` / `status` → 项目群只统计本项目，私聊/管理群统计全局（待办/进行中/待澄清/待决/正在跑的 Agent）；
     - `待办` / `todo` → 列出前 10 条未完成任务（带短编号 `T-012`、优先级、状态）；
     - `待决` / `decisions` → 列出当前打开的「待你决策」与待验收交付单；
     - `T-012 <内容>`（显式短编号前缀）→ 精准路由到 `seq_no = 12` 的任务执行对话/修改，并将该消息绑定到 `T-012`。
   - **Step D：新建任务卡**：
     - 项目归属：
       - **项目群**：强制归属绑定的 `project_id`，`keepProject: true`（跳过判项目，但仍跑优先级/分类/缺口初判）；
       - **私聊 / 管理群**：允许前缀 `#项目名` 显式归项目，否则走现有自动分类队列（`queue.enqueue`）。
     - 写入 `source: 'feishu:' + role`（并在备注/元数据记下发起人标识），同步把 `(chat_id, thread_key, root_message_id) ↔ task_id` 写入 `feishu_threads`；
     - 立即在该消息下回复一张简洁确认消息（带短编号 `T-xxx`、归属项目、提示「直接回复本消息可继续补充/讨论」）；若分类结果判出 `dev_gaps`，分类完成回调自动再补发一条待澄清问题提示。

### 5.2 主动推送与交互卡片（2 期核心）

在 `core.mjs` / `server.mjs` / `autopilot.mjs` 暴露统一的轻量只读事件钩子（类似已有 `onTurnFinished`，监听器抛错不影响主流程）：
- `classifyDone`（发现 `dev_ready === false` 且有 `dev_gaps`）
- `decisionCreated`（方案审阅/实现审阅产生 `need_decision`，或人工创建决策卡）
- `planReviewed`（方案审阅通过停在「待拍板」或超轮次停下）
- `deliveryRecorded`（交付验收单落盘：`ready` / `changes_requested` / `test_failed`）

#### 目标群/私聊路由规则（避免重复刷屏）
1. 查任务所属 `project_id` 是否有 `role = 'project'` 且 `notify_enabled = 1` 的绑定群 → **优先推到该项目群**；
2. 否则，若该任务已有 `feishu_threads` 记录（例如从私聊或管理群发起）→ 推回原会话；
3. 否则，若 `dm_enabled && owner_open_id` → 推给默认私聊对象；
4. 若有 `role = 'admin'` 且 `notify_enabled = 1` 的管理群：
   - 异常/超轮次/阻塞类事件 → 抄送管理群（若前面已推同一 `chat_id` 则去重）；
   - 待决策类事件 → 当该管理群勾选 `notify_decisions = 1` 且任务未推送到同一群时抄送。
5. 若目标 `chat_id` 在 `feishu_threads` 已有该任务的根消息 → 用 `replyMessage` 回在原 Thread 内，保持上下文集中；否则直接发新消息并把返回的 `message_id` 写入 `feishu_threads`。

#### 2026-12-23 路由补充：重要事项同时私聊主人
- 不改变已有项目群、来源会话与管理群抄送规则；项目群仍只接收本项目任务，管理群仍依据原来的异常及决策抄送条件（正常待验收不新增管理群抄送）。
- 开启飞书推送（`notify_level: action/all`）且 `dm_enabled` 打开时，以下事件同时同步至配置的 **主人本人**：待澄清（无重复待决）、待决策、方案待拍板/阻塞、交付待验收/失败/待修订、阻塞或执行失败。必须已有主人 `open_id` 一致且启用通知的真实私聊绑定，且主人仍满足白名单/特权校验；不扩大至其他白名单用户或未核验私聊。
- 普通进度/会话日志不额外镜像；`all` 仍按原有群/来源会话发送普通进度；`off` 停止全部主动推送。关闭私聊全局开关或主人绑定通知均不镜像，不改用 `open_id` 绕过关闭设置。未核验私聊的群任务不会新增收件人；无项目/原会话的旧式兜底仍保留。
- 同一主人来源私聊与镜像去重；已有该任务的私聊卡优先 PATCH 原卡，失败时换卡，保留版本校验及原卡引用。若已有待决/拍板/验收卡，阻塞另发文字，不覆盖待处理按钮。按事件与主人身份去重，独立发生的同文案阻塞继续提醒。排队发送前重新检查通知开关、当前绑定、主人授权与任务范围。
- 已有卡片更新采用 Lark PATCH，是否触发移动端的额外系统推送由飞书客户端决定；本规则保证私聊收到/更新卡片，而不保证每次 PATCH 都有独立系统通知。

#### 3 类标准交互卡片（JSON 卡片，点击后原地置为「已处理」态）
1. **待你决策卡（`decision`）**
   - 展示：任务短号+标题、所属项目、决策问题、推荐意见、关键证据摘要；
   - 按钮：对应 `decision.options` 选项按钮（payload 含 `{ kind: 'decision_resolve', decisionId, optionId, taskId }`），另附「暂缓」按钮；
   - 点击回调：走与 `POST /api/decisions/:id/resolve` **完全一致的逻辑**（校验需求版本与 `context_version`、抢占 Handoff、启动目标 Session 续办）；若卡片已过期/已在桌面端处理，返回友好提示并将卡片刷新为最新状态。
2. **方案过审拍板卡（`plan_gate`）**
   - 展示：任务短号+标题、方案审阅结论（轮次/摘要/optional 建议）；
   - 按钮：「拍板并开始开发」（调用 `autopilot.dispatch(taskId, { role: 'dev', planTurnId })`）、「去应用内细看」（仅提示不阻塞）；
   - 点击后刷新卡片显示「已拍板，开发已启动」。
3. **交付验收卡（`delivery`）**
   - 展示：状态（通过 / 需修改 / 测试失败）、互搏轮次、测试结果摘要、改动文件数、`optional`/未决项；
   - 按钮：
     - `ready` 时：「确认验收签收」（走 `autopilot.signOff(taskId)`）、「留待应用内处理」；
     - `changes_requested` / `test_failed` 时：提示回复本话题补充意见，或提供「打回再修一轮」按钮（走 `autopilot.rework(taskId)`）。

---

## 6. HTTP API 与设置界面（`server.mjs` & `board.html`）

### 6.1 新增 HTTP 接口（均受现有本地 authToken 保护）

- `GET /api/feishu/status`：返回连接状态（`disabled` / `connecting` / `connected` / `error`）、机器人信息、最近错误、收发统计、当前已绑定的群列表。
- `POST /api/feishu/test`：用当前表单传入的（或已保存的）`app_id` + `app_secret` 实测连通并返回机器人名字与 `open_id`。
- `GET /api/feishu/chats`：调用飞书接口拉取机器人已加入的群列表，并与本地 `feishu_bindings` 合并返回。
- `PUT /api/feishu/bindings/:chatId`：设置某个群的角色（`project` / `admin` / `ignored`）、关联的 `project_id`、触发模式（`mention` / `thread_auto` / `all`）和推送开关。
- `DELETE /api/feishu/bindings/:chatId`：移除群绑定。
- 复用现有 `GET / POST /api/settings` 保存 `feishu` 配置，保存后自动触发 `feishuBridge.reload()` 热生效。

### 6.2 设置界面调整（严格遵守 `task-inbox/STYLE.md` 并通过 `style-audit.mjs`）

- **全局设置弹窗**新增「飞书接入」分节（默认折叠或紧凑排列，不撑爆原有设置页）：
  1. 顶部主开关「启用飞书机器人」+ 实时连接状态徽章（未启用 / 已连接 / 连接失败及原因）；
  2. 凭据区：`App ID`、`App Secret`（密码框，已保存时显示占位，留空不覆盖）、域名（飞书 / Lark）、按钮「测试连接」与折叠式「开放平台权限清单」；
  3. 通信选项：私聊开关、推送级别下拉（仅需人介入 / 全流程 / 关闭）、高级折叠项（可选操作者白名单 `open_id`）；
  4. **群绑定列表**：点击「刷新群列表」拉取机器人所在群，每行展示群名 + 角色下拉（`忽略` / `项目群` / `管理群`）+ 项目选择下拉（仅项目群显示）+ 触发方式（`@机器人` / `话题内免@` / `全部消息`）+ 推送开关。
- **项目设置抽屉/行**同步展示该项目的「绑定飞书群」只读徽标或快捷跳转入口，避免项目视角看不到群关系。

---

## 7. 实施拆分建议（供 OpenCode 按序落地）

1. **切片 1：依赖、Schema v28 与 `core.mjs` 数据层**
   - `package.json` 引入 `@larksuiteoapi/node-sdk`；
   - `storage.mjs` 升至 v28（3 张表 + 幂等迁移）；
   - `core.mjs` 实现 `feishu` 设置归一化、脱敏辅助、`feishu_bindings` / `feishu_threads` / `feishu_events` CRUD 与清理。
2. **切片 2：Transport 与 Bridge（1 期：收发、群路由、查询命令、附件）**
   - `task-inbox/feishu-transport.mjs`（SDK 封装 + 连接状态 + 附件下载 + 重试）；
   - `task-inbox/feishu-bridge.mjs`（消息去重、三种角色路由、群触发门槛、建卡、Thread 绑定、查询命令、热重载）；
   - `server.mjs` & `runtime.mjs` 接入启停、热重载和 `/api/feishu/*` 接口。
3. **切片 3：双向协作与交互卡片（2 期：Thread 对话 + 决策/拍板/验收卡）**
   - 提取 `/api/chat` 与 `/api/decisions/:id/resolve` 公共服务函数（避免 HTTP 路由与飞书桥写两份逻辑）；
   - 在 `core` / `server` / `autopilot` 补齐只读通知钩子；
   - 实现 3 类交互卡片构造、回调处理、版本校验与卡片原地置灰刷新。
4. **切片 4：设置页 UI 与全量测试验收**
   - `board.html` 补齐飞书设置与群绑定 UI，确保 `node task-inbox/style-audit.mjs` 0 error；
   - 补齐离线测试套件 `task-inbox/test-feishu.mjs` 并加入 `package.json` 的 `test:offline`。

---

## 8. 离线测试与实机验收清单

### 离线单测（`task-inbox/test-feishu.mjs`，假 Transport，零外网）
1. **关闭零侵入**：`feishu.enabled = false` 时不调用 `transport.start()`；开启后热重载启动，再关闭立即 `stop()`。
2. **脱敏与密钥保留**：保存 `app_secret` 后读取返回掩码；二次保存不改密码框不覆盖原密钥。
3. **三种角色与触发规则**：
   - 未绑定群消息静默忽略；
   - 项目群默认 `mention` 模式：未 `@` 忽略；**任意群成员** `@机器人` 均能建卡且自动归入绑定项目（`keepProject`）；
   - 私聊免 `@` 直接建卡并记住首个 `owner_open_id`；
   - 管理群查询 `状态` / `待决` 返回跨项目汇总，不建任务。
4. **Thread 续聊与附件**：回复已绑定的任务消息路由到 `chat.mjs` 并应用补丁更新 `dev_gaps`；图片/文件下载落盘并挂进任务/消息附件。
5. **交互卡片与幂等**：
   - `decision` / `plan_gate` / `delivery` 卡片按路由规则不重复推同一群；
   - 点击决策选项推进状态并原地更新卡片去掉按钮；
   - 同一 `event_id` / `message_id` 重推与连续点击只生效一次；旧版本/已在桌面端决定的卡片拒绝重复执行并刷新卡片现状。
6. **可选白名单**：默认空数组放行所有人；填入 `allowed_open_ids` 后非白名单消息与卡片点击被拦截。

### 实机冒烟（配置真实测试飞书机器人后）
- 设置页填 `App ID` + `App Secret` → 测试连接通过 → 拉取群列表并绑定 1 个项目群 + 1 个管理群；
- 项目群内同事或自己 `@机器人` 提一条需求（带截图）→ Cabinet 看板立刻出现归属该项目的任务卡且附件可见；
- 在飞书同一回复串补充澄清 → 卡片对话同步记录；
- 桌面端跑完规划/审阅产生决策卡或交付单 → 飞书对应群收到卡片 → 点按钮完成拍板/签收 → 卡片原地变为「已处理」，桌面端状态同步更新。
