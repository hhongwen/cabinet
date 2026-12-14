# 飞书持久对话会话、增量群历史与无话题交互改造方案（2026-12-10）

> v33 实现补充见[飞书会话升级](../../task-inbox/README.md#飞书会话升级数据库-v33)。群聊水位和会话种子在成功回复后写入，群历史拉取失败时保留水位。话题内被 @ 时还读取当前话题最近的回复。

> 背景：实机验证发现两个核心体验痛点：
> 1. 机器人每次回复带 `reply_in_thread: true`，导致飞书左侧主会话列表不断冒出绿圈「话题」，迅速混乱；
> 2. 飞书除固定关键词外全部直接建任务卡，无法像正常助手一样聊天、问进度、讨论方案，发一句「测试」也会建成垃圾任务。
>
> 目标：
> - **取消私聊与普通群的话题回复**（仅飞书「话题群」`chat_mode === 'topic'` 使用话题），并支持**单任务卡片原地 `patchCard` 刷新**；
> - **不在 Cabinet 中自建记忆系统**：每个飞书入口（私聊 / 每个项目群 / 每个管理群）绑定一个可配置的外部持久 **只读 Agent Session**（OpenCode / Codex），在 Cabinet 设置中可为每个入口单独配置 Agent、模型、档位并支持随时重置会话；
> - **群聊按需增量拉取历史**：平时群聊完全静默，被 `@机器人` 时仅拉取上次水位线之后的新增群聊（及显式引用消息与近期截图）喂给持久 Session；
> - **安全受控的 Cabinet 动作桥**：外部对话 Session 强制只读（不碰代码写操作、不直接写 SQLite），需要建卡/改卡/删卡/派工时通过结构化动作块由 Cabinet 主进程校验范围后执行。

---

## 1. 无话题交互与单卡原地刷新

### 1.1 回复策略（彻底消除左侧绿圈话题）
- **私聊（`p2p`）**：统一走普通消息回复（`replyMessage` 时 `replyInThread: false`，或主动推送走 `sendMessage`），绝不触发 `reply_in_thread: true`。
- **普通群（`chat_mode === 'group'`）**：统一走普通引用回复（`replyInThread: false`）。普通引用回复仍携带 `parent_id` / `root_id`，用户右键「回复」某条任务消息或卡片时，仍可精准定位到 `task_id`。
- **话题群（`chat_mode === 'topic'`）**：保持 `replyInThread: true`（飞书话题群的话题折叠在群内，不会污染主会话列表）。

### 1.2 单任务卡片原地刷新（防群聊刷屏）
- `feishu_threads` 增加 `card_message_id` 字段，记录某张任务卡在该 `chat_id` 下的主状态卡片消息 ID。
- 同一张任务在同一个 `chat_id` 推送阶段更新/待决策/方案拍板/交付验收卡片时：
  - 若已有 `card_message_id` 且本条属于同一任务的卡片状态推进，优先调用 `patchCard` **原地更新原卡片**（并在需要强提醒如「待拍板 / 待验收 / 阻塞」时可选仅对新事件发一条极简提示或首次发卡后持续原地刷新；若 `patchCard` 失败则优雅降级发新卡并更新 `card_message_id`）。
  - 建卡成功回执也可直接是一张紧凑卡片（含 `T-xxx`、项目、状态），后续分类待澄清、方案审阅、交付验收都在同一张卡上原地演进。

---

## 2. 持久只读对话 Session（复用外部 Agent，不自建记忆）

### 2.1 数据模型升级（`storage.mjs`：`SCHEMA_VERSION` 28 → 29）

1. **`feishu_bindings` 新增列（幂等迁移）**：
   - `chat_agent TEXT NOT NULL DEFAULT ''`：`''`（继承全局默认） | `'opencode'` | `'codex'`
   - `chat_model TEXT NOT NULL DEFAULT ''`：`''`（继承全局默认/CLI 默认）或具体模型 ID
   - `chat_effort TEXT NOT NULL DEFAULT ''`：`''` | `'low'` | `'medium'` | `'high'` | `'max'` | `'xhigh'`
   - `external_session_id TEXT NOT NULL DEFAULT ''`：当前绑定的外部持久 Session ID（OpenCode `ses_xxx` / Codex `thread_id`）
   - `session_agent TEXT NOT NULL DEFAULT ''`：该 `external_session_id` 创建时对应的 Agent（切换 Agent 时自动清空重建）
   - `session_seeded_at TEXT`：首轮系统角色与协议是否已注入
   - `last_cursor_ms INTEGER NOT NULL DEFAULT 0`：群聊历史增量拉取水位线（毫秒 epoch）
2. **`feishu_threads` 新增列**：
   - `card_message_id TEXT NOT NULL DEFAULT ''`：该任务在此群的主状态卡 `message_id`
3. **`settings.feishu` 新增全局对话默认项（零表迁移）**：
   - `chat_agent`: `'' | 'opencode' | 'codex'`（默认 `'codex'`，可配）
   - `chat_model`: `''`（如 `'gpt-6.2-sol'` 或 `'magpie/codex/gpt-6.2-sol'`）
   - `chat_effort`: `''`（如 `'medium'` / `'high'`）
   - 私聊同样落一条 `feishu_bindings`（`role = 'personal', chat_mode = 'p2p'`，首次私聊或设置页自动维护，或用固定占位键 `'__dm__'` 在无 `chat_id` 时先保存配置并在首个私聊绑定后继承），让**私聊、每个项目群、每个管理群**使用完全一致的持久 Session 配置界面。

### 2.2 强制只读与工作目录规则（安全底线）
- **所有飞书对话 Session 强制 `read_only = true`**，复用现有 `opencode-agent.mjs` 与 `codex-agent.mjs` 适配器（在 `agent.mjs` 暴露通用的 `runStandaloneReadOnlyTurn({ agent, model, effort, externalSessionId, workingDirectory, text, signal })` 方法，直接复跑原有适配器与测试夹具，**不复制整仓快照，也不占 `workspaceWriters` 写锁**）：
  - **OpenCode**：使用 `--standalone --archived --agent cabinet-readonly --session <ses_id>` + `OPENCODE_CONFIG` 只读权限文件，直接指向工作目录并持久化复用 `<ses_id>`；
  - **Codex**：使用 `exec --json -s read-only -c approval_policy="never" -C <dir> [resume <thread_id>] -`，天然只读持久续接。
- **工作目录确定规则**：
  - **项目群（`role = 'project'`）**：使用所绑项目的 `primary` 源目录（或首个有效目录）；若项目未配置目录，回退到 `<dataDir>/feishu-workspace` 空安全目录（并标注只读无源码）。
  - **私聊 / 管理群（`role = 'personal' | 'admin'`）**：使用 `<dataDir>/feishu-workspace` 独立空安全目录（确保无法误扫任意磁盘或改 Cabinet 自身代码）。
- **换 Agent / 重置会话**：
  - 当配置的 `chat_agent` 与 `session_agent` 不一致，或用户触发 `/new` / `/reset`（或设置页点「重置会话」），清空 `external_session_id`、`session_agent`、`session_seeded_at`，下一轮自动开一个全新持久 Session。
  - 同一 Agent 仅切换 `chat_model` / `chat_effort` 时，继续沿用原 `external_session_id`（OpenCode 与 Codex `resume` 均支持按轮指定模型/档位）。

---

## 3. 群聊历史增量拉取与上下文拼装

### 3.1 `feishu-transport.mjs` 新增能力
1. `listMessages({ chatId, startTimeSec, endTimeSec, pageSize = 25 })`：调用 `client.im.v1.message.list`（`container_id_type: 'chat'`, `sort_type: 'ByCreateTimeDesc'`），拉取最近新增消息并按时间正序返回；若遇到缺权限（`im:message.group_msg` 未开）或接口错误，返回 `{ ok: false, reason }` 让上层**优雅降级，不中断回复**。
2. `getMessage({ messageId })`：调用 `client.im.v1.message.get`，用于拉取用户显式引用回复（`parent_id`）的更早消息正文。
3. `addReaction({ messageId, emojiType = 'EYES' })` / `deleteReaction({ messageId, reactionId })`：收到进入长对话 Session 的消息时立即贴 👀 表情表示正在处理，完成后移除（失败静默忽略）。
4. `replyMessage` 默认 `replyInThread = false`。

### 3.2 增量水位线与拼装规则（防重复灌入、不丢上下文）
- 群聊平时大家聊天：**完全静默，不回复、不调 Agent、不建卡**。
- 当有人在群里 `@机器人`（或私聊发普通消息）时：
  1. 按 `chat_id` 串行排队，并立即给当前消息贴 👀；
  2. **拉取增量群聊历史**（仅群聊 `chat_mode !== 'p2p'`）：
     - 以 `startTimeSec = Math.floor(last_cursor_ms / 1000)` 拉取最多 **20 条**新消息；
     - 过滤掉机器人自己发出的系统状态卡片和当前正在处理的这条消息本身；
     - 若存在超过 20 条的省略，标注「此前还有更早消息已省略」；
     - 若本条消息引用了 `parent_id` 且该消息不在增量窗口内，用 `getMessage` 单独补拉这条被引用消息原文；
     - 增量中若有用户发的图片（最多取最近 2 张）且当前消息涉及图片讨论，按现有 12MB 限制下载到 `<dataDir>/feishu-tmp/`（或任务附件）并在 prompt 中附上本地文件路径供只读 Agent 查看。
  3. **拼装本轮 Prompt**：
     - **首轮（`!session_seeded_at`）**：注入简洁的「Cabinet 飞书助手角色说明 + 当前会话归属（私聊/项目群/管理群）+ 只读边界 + 可选 `<cabinet-actions>` 结构化动作协议」；
     - **每轮实时台账摘要**（仅 15～30 行，不臃肿）：当前可见范围的任务统计 + 活跃任务清单（`T-xxx` / 优先级 / 状态 / 标题 / 阻塞或待澄清提示）+ 打开的待决策/待验收清单；若用户提到某个 `T-xxx`，顺手附该卡的详细 brief、最新 Turn 摘要、审阅结论与待决问题；
     - **群聊新增记录**（如有）：按 `[HH:MM 发言人] 正文` 排列；
     - **当前用户发言**（含本条附带的图片/文件本地路径）。
  4. 本轮成功发起后，推进该群的 `last_cursor_ms` 到当前消息创建时间（避免下次重复灌入）。

---

## 4. 快慢路径分流与安全动作协议

### 4.1 快路径（< 1 秒直出，不进外部 Agent）
1. **交互卡片按钮回调（`card.action.trigger`）**：决策选择/暂缓、方案拍板、交付签收/打回，沿用现有确定性校验与原地刷新。
2. **显式快捷指令**：
   - `/new` / `/reset`：重置当前会话绑定的持久外部 Session（返回「已开启新对话，旧上下文已清空」）；
   - `/task <内容>`（或私聊/管理群 `#项目名 <内容>`）：跳过聊天直接建任务卡（保留极速录卡入口）；
   - `状态` / `status`、`待办` / `todo`、`待决` / `decisions`、`帮助` / `help` / `?`：保持 0.1 秒直出；
   - 引用回复某张任务卡消息 + `/plan <内容>` 或 `/dev <内容>`：沿用现有直接转发给任务卡持久会话的能力。

### 4.2 对话路径（自然语言 → 持久只读 Agent Session）
- 除上述显式快路径外，**所有日常聊天、提问、查任务、讨论方案、口头要求建/改/删任务，以及引用回复任务消息的日常沟通**，均进入该入口绑定的持久只读 Agent Session：
  - **默认只回复人话，绝不擅自建卡**（例如发「测试」「现在有多少任务」「诺华那个冷启动查得怎么样」只会得到自然回复，不会再建垃圾卡）。
  - **结构化动作协议**：当用户明确要求创建/修改/删除/归档/补充某张任务卡，或要求为某张卡启动规划/开发时，Agent 在自然回复末尾附一个可选代码块：
    ````
    ```cabinet-actions
    [
      { "action": "create_task", "title": "...", "text": "...", "project": "...", "priority": "p1" },
      { "action": "update_task", "task_no": "T-006", "priority": "p0", "status": "doing", "note": "..." },
      { "action": "delete_task", "task_no": "T-006" },
      { "action": "reply_task", "task_no": "T-007", "text": "..." },
      { "action": "dispatch_task", "task_no": "T-008", "role": "plan" }
    ]
    ```
    ````
  - **Cabinet 主进程解析与校验**：
    - 剥离 `cabinet-actions` 块后，把干净的人话正文发回飞书（普通回复，不弹话题）；
    - 对每条动作做严格校验（项目群只能操作绑定项目内的任务；`create_task` 在项目群强制锁定 `project_id`；`delete_task` 拒绝删除正在运行 Agent 的任务；`dispatch_task` 复用现有 `autopilot.dispatch` 前置检查）；
    - 动作执行成功后，附上简洁回执（新任务发紧凑任务卡并绑定 `feishu_threads`，修改/删除附一行执行结果）；动作校验失败时明示失败原因。
- **降级兜底**：
  - 若当前会话未配置可用 Agent，或外部 CLI 不可用/超时，**绝不偷偷建任务卡**，直接清晰回复错误原因并提示可使用 `状态`/`待办`/`待决` 或 `/task 内容`。

---

## 5. HTTP 接口与设置 UI（`server.mjs` & `board.html`）

### 5.1 新增/扩展 HTTP 接口
- `PUT /api/feishu/bindings/:chatId`：支持更新 `chat_agent`、`chat_model`、`chat_effort`（切换 `chat_agent` 与当前 `session_agent` 不一致时自动清空旧 `external_session_id`）。
- `POST /api/feishu/bindings/:chatId/reset-session`：一键重置该私聊/群的外部持久 Session（清空 `external_session_id`、`session_agent`、`session_seeded_at`）。
- `GET /api/feishu/status` / `GET /api/feishu/chats`：返回每个绑定（含私聊默认项）的 `chat_agent`、`chat_model`、`chat_effort`、`external_session_id`（展示缩略状态）与 `last_cursor_ms`。

### 5.2 设置弹窗 UI（严格遵守 `task-inbox/STYLE.md` 并通过 `style-audit.mjs`）
- 飞书接入设置区新增：
  1. **默认对话 Agent / 模型 / 档位**（沿用现有 `/api/models` 分 Agent 模型下拉 + 档位选择）；
  2. **私聊（个人）会话配置行**：与群绑定列表保持统一形态，可单独覆盖 Agent / 模型 / 档位、查看当前 Session 状态并一键「重置会话」；
  3. **已绑定群列表（项目群 / 管理群）**：每行补充展开或紧凑控件，支持按群覆盖 Agent / 模型 / 档位与「重置会话」；
  4. **权限提示清单**补充说明 `im:message.group_msg`（可选，用于被 `@` 时读取群历史；未开通时自动降级）。

---

## 6. 离线测试与验收标准

更新并扩展 `task-inbox/test-feishu.mjs`（全离线、注入假 Transport 与假 Agent Adapter，零外网），必须覆盖：
1. **无话题回归**：私聊与普通群调用 `replyMessage` 时 `replyInThread === false`；仅 `chat_mode === 'topic'` 话题群为 `true`；单任务连续推送卡片复用 `card_message_id` 走 `patchCard` 原地刷新。
2. **持久只读对话与不误建卡**：
   - 发「测试」「还有多少任务」进持久只读 Session，**任务数不增加**，返回人话回复；
   - 连续两轮私聊复用同一个 `external_session_id`，首轮注入角色协议，第二轮不重复注入；
   - 校验传入适配器的 `session.read_only === true`，项目群工作目录等于该项目源目录，私聊/管理群使用安全目录。
3. **群聊增量历史与降级**：
   - 群里被 `@` 时调用 `listMessages` 拉取 `last_cursor_ms` 之后的新消息并推进水位线，第二次被 `@` 不重复灌入旧消息；
   - 显式引用旧消息时补拉 `getMessage(parent_id)`；
   - `listMessages` 返回缺权限错误时优雅降级继续正常回答，不报错崩溃；
   - 收到消息立即贴 👀 reaction，同群并发两条消息按顺序串行执行不撞锁。
4. **结构化动作协议与范围隔离**：
   - Agent 输出带 `cabinet-actions` 时：回复给飞书的正文剥离代码块；`create_task` / `update_task` / `delete_task` 真正落库；
   - 项目群内试图越权修改/删除其他项目任务被明确拒绝。
5. **会话重置与切换模型/Agent**：
   - 飞书发 `/new` 或调 `POST /api/feishu/bindings/:chatId/reset-session` 后，下一轮创建全新 `external_session_id`；
   - 切换 `chat_agent` 自动清空旧 Session ID；同 Agent 换模型沿用原 Session ID；
   - 仍保留 `/task`、`状态`/`待办`/`待决` 快路径及全部原有卡片回调与白名单测试全绿。
6. 全量回归：`npm run test:offline`、`npm run test:http`、`node task-inbox/style-audit.mjs`、`TASK_INBOX_DATA=/tmp/cabinet-feishu-smoke npm run desktop:smoke` 全绿通过。
