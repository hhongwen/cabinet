# 待修问题与待完善功能

> 每条都标了**证据**（文件 + 函数 + 实测数字），不凭印象。
> 行号会随代码变化漂移，所以引用都写成「文件 : 函数名」加特征字符串。
>
> 优先级：**P0** 会丢数据或已经坏掉 / **P1** 明显影响使用 / **P2** 该补但不急 / **P3** 可以不做
>
> 产品顺序见[路线图](../ROADMAP.md)。1B / 1C 开展时，优先处理本清单中会导致数据丢失或阻塞证据、交接与恢复验收的缺陷。其他条目按实际影响排期。

---

## 协作审理前置问题（2026-12-02）

静态评审基线：[97ca256](https://github.com/hhongwen/cabinet/commit/97ca256b53b95ab014e5e919c7290505b8629f85)。本节均待实施/复现，不是修复记录。优先级指对安全、证据一致性和真实协作验收的影响；不改变下方历史编号。设计见[协作架构](../docs/architecture/collaboration-governance.md)、[交付计划](../docs/plans/2026-12-02-collaboration-delivery.md)。

| ID | 优先级 | 问题与代码依据 | 修复验收 |
|---|---|---|---|
| CG-01 | P0 | verification.mjs shouldVerify 只判目录和类别；storage.mjs projects 无查证 opt-in；server.mjs 自动和手动入口未见显式授权边界。路径过滤不能发现源码内密钥。 | 老项目默认关闭，自动/手动均验证授权与模型，撤销/目录越界/敏感内容负向测试；无权不降级到通用执行。 |
| CG-02 | P0 | requirementHash 仅项目/目录/原文/URL/附件路径；prepare 以 hash 去重；server.mjs Brief 使用 latestVerification(id) 不匹配当前版本；异步结果可能过期。 | 需求/附件/正式补充及仓库快照双版本；V1 晚返回只进历史；dirty 变化使旧依据失效；生成 Brief 期间用户手改不被覆盖。 |
| CG-03 | P0 | parseVerificationOutput 以 claim/path 过滤；runOne 用 parsed.ok 决定 done/partial，未充分核对底层执行终态；临时快照默认清理。 | 真实文件/引用/快照核验；CLI 非成功或缺终态不得标成功；假路径、错行、截断和失败保存原始记录及未核实状态。 |
| CG-04 | P1（1B/1C 前置） | runtime.stop 关闭 server/runner/core，verifyQueue 未见 close/drain；运行中退出可能导致子进程、事件和 DB 生命周期竞争。静态风险，待复现。 | 隔离库覆盖排队/在途关闭、取消、等待落盘、重启状态、无受控孤儿进程；失败不阻断安全重试。 |
| CG-05 | P1 | 查证新发现业务取舍不会自动影响 dev_ready；现有首轮 seed 也不更新已发送的任务上下文。 | 区分初判、确认、阻塞问题与跳过；版本化材料发送、过期提示与人工复核，不让模型随意覆盖用户决定。 |

2026-12-02 工作区实现记录：CG-01～CG-05 已有 V0-1～V0-5 的代码与隔离测试；1B-1 的 E1 Artifact、E2 TaskContext、E3 自动摘要与 Context 注入、E4 证据包备份/恢复与删除清理也已落地；1B-2 的 C0 协议、C1 能力/角色版本、C2 材料预览、C3 协作动态、C4 独立复述已有代码与测试；1C-1 的 H1 Codex Adapter、H2 Handoff、H3 真实双向交接、H4 崩溃窗口恢复、H5 D1B 联合验收、1C-2 决策闭环、2A 最小受控审理、2B 全局待决定/接管及隔离副本上的最终本地验收均已落地；Paperclip 对照因环境缺失仍阻塞，尚未提交/推送，原始问题仍待外部评审与真实业务验收；P0/P1 修复证据见下节及[交付计划第 13、14 节](../docs/plans/2026-12-02-collaboration-delivery.md#13-1b-0-门禁实现记录2026-12-02待评审)。

### 2026-12-02 评审 P0/P1 修复记录

本轮只读评审提出的 P0/P1 已修复并在隔离测试中回归；原始 CG 条目仍保留，因为真实业务验收和外部评审尚未完成。

| 问题 | 修复与证据 |
|---|---|
| P0 审理旧证据/失败日志误结案 | schema v23 Artifact `meta`；Diff 必须 checked 且晚于当前共识；测试证据必须有命令和 `exitCode=0`；人工 approve 前重算需求 hash、重跑规则并确认引用证据仍存在。`test-review.mjs` 32/32 |
| P0 Handoff 版本漂移与假 delivered | 发送绑定 `previewId`，材料 hash 变化返回 409；发送前原子抢占，避免并发重复投递；接收 Agent 不可用/无回执保持 failed/unknown。`test-agent-http.mjs` 162/162、`test-handoff.mjs` 13/13 |
| P0 决策确认半写/会话错绑 | `core.confirmDecision` 在同一事务写 resolved、新共识和待发送 Handoff；只接受创建时保存的原目标 Session；失败可重试同一决策。`test-decision.mjs` 40/40 |
| P0 查证撤权后在途结果仍生效 | 收尾重读项目授权与需求/来源 hash，撤权后标 superseded；决定接口拒绝过期/失败结果，旧回包不能改 `dev_ready`。`test-verification.mjs` 96/96 |
| P1 端口回退 Host/Origin 校验错误 | 实际监听端口写回 handler；回退后旧端口 Host 不放行。`test-auth.mjs` 17/17 |
| P1 锁竞争偶发多实例成功 | 临时文件写全量后用 `link` 原子发布；连续 3 轮 × 6 进程仅一个成功。`test-lock.mjs` 15/15 |
| H3/最终本地脚本遗漏测试退出码 | 两者成功条件均加入 `testCode === 0` |

全量：`npm test` 全绿，Playwright 31/31，H5 17/17；`npm run test:final-local` 通过（最终测试 38/38、`testCode === 0`、原 OpenCode 外部 ID 不变、测试证据绑定最新 Diff、自动审理 `closed/approved`）；`npm run test:desktop-real` 通过（Electron 入口、真实双 Agent、界面交接/测试证据/审理、人工决策、完成态重启）；DMG 内 `Cabinet.app` 重跑通过（测试 41/0、审理 closed、决策 delivered、运行中 Turn 重启后 unknown 并在外部轮结束后继续完成）。未重跑真实 H3 脚本，未做签名/公证；手工切换计时与 Paperclip 对照仍阻塞，操作路径对照见[安装版与手工切换对照](../docs/plans/2026-12-02-installed-vs-manual.md)。

### 2026-12-02 交接/决策/测试证据收口

| 项 | 修复与证据 |
|---|---|
| 普通交接必须用预览 | 缺 `previewId` 400，预览 hash 漂移 409；桌面和 H3/final-local 脚本都先生成预览。真实 final-local 通过 |
| 决策续办可恢复 | 决策卡分开展示已确认与续办状态；失败且未建 Turn 时可重试原 Session；刷新后仍可操作。Playwright 决策重试用例通过 |
| 真实测试结果进入结案 | `recordTestEvidence` + `POST /api/tasks/:id/test-evidence`；命令、退出码、日志绑定最新 Diff 的 id+sha；更新 Diff 后旧测试失效。HTTP 与 Playwright 覆盖，final-local 自动审理结案 |
| 过期锁竞争 | 连续 3 轮 6 进程抢空锁 + 6 进程抢同一把过期锁，均只有一个成功。`test-lock.mjs` 18/18 |
| 同名证据隔离 | `addArtifact` 查询补 `task_id`，不同任务同名路径不再返回彼此记录。`test-sqlite.mjs` 527/527 |
| 桌面输入 | Electron 不支持 `window.prompt`；改为页面内 dialog，测试结果/审理授权/人工决定/查证跳过都可用 |
| 全局审理入口 | `GET /api/reviews/open` + 「待决定」弹窗聚合审理待确认；接管区显示仍在执行的会话/Turn |
| 桌面真实闭环 | `npm run test:desktop-real` 通过：真实双 Agent、界面交接、测试证据、审理结案、人工决策、重启复验；DMG 内应用同样通过 |
| 手工基线 | `npm run test:manual-baseline` 实测 CLI 墙钟 135.8s；2 次转发/4 次切换/1 次确认/3 步证据为建模计数，不是真人埋点；中断探针退出检测 44ms、恢复约 36.5s |
| 固定自动送审 | schema v23 + `runAutoReview`；有效 dev Turn（completed + Diff）自动送固定 **Codex 只读** review Session，人工退回/结案保留。`test:auto-review` 3/3、HTTP 自动送审、Playwright 配置均通过。真实试跑：第一次 OpenCode 完成并自动生成 Codex Handoff，但 Codex 停在 sending/空事件；第二次 OpenCode 首响应约 15m44s，Cabinet 等待提前结束。固定小 Diff 的 Codex 单独探针已通过（4.0s thread.started、16.1s 首正文、54.2s delivered）；OpenCode 小任务探针 8.0s 首事件、16.3s 完成；端到端 `test:auto-review-real` 已通过（一条 Handoff delivered、审阅 Turn completed、无重复） |


### 规划缺口（不是现有功能回归）

| ID | 阶段 | 缺口 | 验收 |
|---|---|---|---|
| CG-06 | 1B-1 | Artifact、版本化 TaskContext 与实际 dispatch 材料 | 可核验来源、历史版本、备份恢复、失败不丢原始结果 |
| CG-07 | 1B-2 | 角色 Prompt、能力登记、协作协议及动态 | 无效意图不执行；陌生 Session 能独立接手 |
| CG-08 | 1C-1 | Codex 持久 Adapter、Handoff、回执与去重 | A→B→原 A；unknown 不盲目重发 |
| CG-09 | 1C-2 | Decision 独立生命周期及续办 | 确认和共识一致；过期卡与重复点击安全 |
| CG-10 | 2A/2B | 规则审理、有限退回、全局待决与结案 | 自主结案与人工上报各一条真实路径；授权、预算、停止可检验 |

复现与实施记录应追加实际提交、测试命令、结果及未覆盖范围。不要因设计文档写完就勾选问题。

---

## P0 — 会丢数据或功能已经坏了

### ✅ P0-1 线上跑的是旧进程，改了代码没生效

> **已修**：`/api/ping` 和 `/api/state` 返回 `build`（version / pid / started_at / stale）。
> 进程启动时记一份磁盘代码的 stat 指纹，请求时再算一遍，不一致就是 `stale: true`，
> 页面顶部挂黄条提示重启。`install.cmd` 装完自动跑 `stop-service.ps1` 停旧进程
> （只杀命令行里带 task-inbox 的 node，不碰别的）。
> 验证：改磁盘文件 → stale 变 true；重启 → 恢复 false。

这是最隐蔽的一条：仓库里的代码是对的，但 `46001` 端口上跑的是**几分钟前启动的旧进程**。

实测（2026-11-23 16:35）：

```
仓库 server.mjs 的 readBody → 已经改成 Buffer.concat(chunks) 再解码
46001 上跑的进程（pid 59500）→ 还是 str += chunk 逐片 toString()
```

后果：`readBody` 那个中文分片修复**在线上没有生效**。实测写入 120KB 中文正文：

```
title 完整: true          ← 短字符串没跨分片
text 完整: false          ← 120KB 跨了多个分片，被切坏
含 U+FFFD: true           ← 数据真的损坏了
```

用新代码另起一个端口（46098）同样测试：

```
title 完整: true
text 完整: true           ✅
含 U+FFFD: false          ✅
```

**所以这不是代码 bug，是部署流程的缺口。** 改完代码必须重启，但没有任何机制保证这件事发生：

- `install.cmd` 会拷文件 + 通知 Alma 重载插件，但它不杀已经在跑的独立服务
- `serve.cmd` / `autostart.cmd` 起的进程没人管
- 前端不知道后端是哪一版

**修法（三选一，建议全做）**：

1. `/api/ping` 返回 `version` 和 `started_at`，前端启动时比对，不一致就在页面顶部挂一条黄条：「后端是旧版本，需要重启」
2. `install.cmd` 装完之后主动杀掉占用 46001 的进程（或者提示用户）
3. 把版本号写进 `manifest.json` 并在 `core` 里读出来一起返回

第 1 条最重要——它让问题自己暴露出来，而不是等人偶然发现数据错了。

---

### ✅ P0-2 「选项目」徽章永远不出现（功能从未生效）

> **已修**：`tasks` 表加 `needs_project`，`PATCHABLE` 放行，`rowToTask` 映射。
> schema 升到 v2，老库自动 `ALTER TABLE` 补列（P1-5 的迁移机制同时完成）。
> 验证：新建默认 false → PATCH true → 重读 true → PATCH 回 false，HTTP 层也测过。

`server.mjs` 的 `runOne()` 在判不出项目时会设置 `needs_project`，前端靠它显示橙色徽章。
但这个字段既不在数据库表里，也不在 `patch()` 的白名单里，两处都被静默丢弃。

```
server.mjs : runOne()        patch.needs_project = ...           ← 写
board.html : cardHTML()      t.needs_project                     ← 读
storage.mjs: CREATE TABLE    tasks 表里没有这一列                 ← 存不进去
core.mjs   : patch()         PATCHABLE 白名单里没有               ← 被过滤掉
```

实测：

```
PATCH {"needs_project": true} → 返回对象里有这个字段吗? false
```

**这不是 SQLite 改造引入的** —— 旧版 `core.mjs` 的白名单里同样没有这个字段，
从加上那天起就没通过。只是因为现有 12 条任务全部分类成功，一次都没走到失败分支。

**修法**：`storage.mjs` 加列 + `core.mjs` 的 `PATCHABLE` 加一项 + `rowToTask` 映射。
需要一次 `schema_version` 升到 2 的迁移（`ALTER TABLE tasks ADD COLUMN`）。
**顺便把 schema 版本迁移机制补上**（见 P1-5）。

---

### ✅ P0-3 删除任务后，附件和图片永久残留

> **已修**：`remove()` 先记下 `payload.images` / `payload.files` 的文件名，删库成功后再删文件
> （顺序不能反）。只删指向本目录且确实存在的文件，payload 里塞 `../../etc/passwd`
> 这种不会跟着删。接口返回 `attachments_removed` 数量。
> 验证：带 2 个附件的任务删掉 → 文件真没了；塞目录外路径 → 那个文件没被动。

`core.remove()` 只删数据库行，`images/` 和 `files/` 里的文件没人管。

```
core.mjs 里 unlink / rmSync 出现次数: 0
images/  实际文件 2 个，被任务引用的 0 个（已全是孤儿）
```

现在只有 2 个孤儿文件、268 KB，无所谓。但这条路只会越走越脏：
删一张带 3 张图的卡，就多 3 个永远没人再引用、也永远不会被清的文件。

**修法**：`remove()` 里读出 `payload.images` / `payload.files`，删库成功后
再删文件（顺序不能反 —— 先删文件后删库，库删失败就丢了引用）。
文件删失败只记日志，不回滚，因为库已经删了，回滚反而更糟。

---

### ✅ P0-4 超过 12 MB 的文件传不上去，报错是「fetch failed」

> **已修**：请求体上限提到 40 MB，跟 `saveFile` 的 25 MB 对得上；超限返回 413 + 一句人话。
>
> **踩了两次才做对**，记下来免得重蹈：
> - `destroy()` → 前端只看到 `fetch failed`
> - `pause()` → body 卡在 TCP 缓冲里，响应发完 Node 发 RST，前端 `ECONNRESET`
> - 正确做法：把剩余 body 读完丢弃，等 `end` 之后再 reject
>
> 验证：12 / 20 / 24 MB 附件全部 200；33 MB → 413 带文案；
> 26 / 28 MB → 「附件太大（>25MB）」，不再是网络错误。

三处限制互相矛盾：

```
server.mjs : readBody()     请求体上限  16 MB
core.mjs   : saveImage()    图片上限    12 MB
core.mjs   : saveFile()     附件上限    25 MB
```

`readBody` 检查的是 base64 **解码后**的字符串长度。base64 有 4/3 膨胀，
所以实际能传的二进制上限是 `16 / 1.33 ≈ 12 MB`。
**代码里写的 12 MB 图片和 25 MB 附件都几乎达不到。**

实测（本机，`POST /api/upload`）：

```
图片 11.9 MB (body 15.9MB) → HTTP 200  ✅
图片 12.1 MB (body 16.1MB) → fetch failed  ❌

附件 11.9 MB (body 15.9MB) → HTTP 200  ✅
附件 12.1 MB (body 16.1MB) → fetch failed  ❌  ← 用户看到的就是这个
附件 20.0 MB               → fetch failed  ❌
附件 24.0 MB               → fetch failed  ❌
```

问题在两处：

1. **`req.destroy()` 直接把连接掐了**（`readBody`），前端拿到的是
   `fetch failed`，完全看不出是「文件太大」。用户会以为是网络问题，反复重试。
2. **附件上限 25 MB 是句空话** —— 72% 的额度永远用不到。

**修法**：
- `readBody` 超限时不要 `destroy()`，改成 `req.pause()` + 返回 `413` 带明确文案
- 请求体上限提到 40 MB（这样 25 MB 附件才真的能用）
- 或者反过来：把代码里写的 25 MB 改成 12 MB，让文档和实际一致

两条路都行，**但必须一致**。现在的状态是文档说 25、实际 12、报错说「网络失败」。

---

## P1 — 明显影响使用

### ✅ P1-1 每 3 秒全量拉一次看板，2000 条任务时一天 26 GB

> **已修**：`/api/state` 返回 `revision`，轮询时带 `?since=`。库没变只回 150 字节
> （`{unchanged:true, revision, build}`），前端连 `render()` 都不跑，滚动位置不会被重置。
> 页面隐藏时不轮询，切回前台拉一次全量（不能用 since —— 后台期间库可能变过）。
>
> **第一版是错的**，记下来：用各表 `COUNT` + `MAX(updated_at)` 算指纹，
> 漏掉两种 —— 改状态只动 `status` 列（同毫秒内 `updated_at` 不变）、
> 改 `settings` 那张表根本没有时间戳列。两个都被测试抓到了。
> 现在用 `total_changes()`（本连接累计改动行数）+ `PRAGMA data_version`
> （别的连接提交时会变，实测 2→3），O(1) 不扫表。
>
> 实测 401 条任务：全量 254080 字节 → 不变时 150 字节，省 99.9%；
> 一天 8 小时轮询从 2.3 GB 降到几乎为 0。

**当时的实测数字**（修之前）：

| 数据量 | 每次轮询 | 耗时 | 一天流量（3 秒一次，8 小时） |
|---|---|---|---|
| 12 条 | 12 KB | ~1 ms | 350 MB |
| 401 条 | 254 KB | 11 ms | 2.3 GB |
| 2000 条 | 0.93 MB | 75 ms | **26 GB** |

而且 `render()` 是**全量重绘**：`board.innerHTML = COLS.map(...)`，每次轮询
重建整个看板 DOM。滚动容器 `.board-scroll` 的 `scrollTop` 没有恢复逻辑，
所以数据一多，正在滚动的列表每 3 秒跳一次。

**修完之后**：401 条任务时，库没变的轮询只回 **150 字节**（省 99.9%），
1ms 返回，且前端直接跳过 `render()`，滚动位置不受影响。

**为什么不用 304**：`fetch` 的 `res.ok` 对 304 是 `false`，前端得多写一个分支，
省下的字节远不值得多一处判断。

---

### ✅ P1-2 分类卡在 pending 后永不恢复

> **已修**：`core.init()` 调 `reviveStuckPending()`，把 `pending` 且 `updated_at` 超过
> 5 分钟的标成 `failed`，reason 写「上次判断被中断（进程退出）」。前端本来就有失败态。
> 验证：把一条的 `updated_at` 改成 2020 年 → init → 变 failed，刚建的 pending 不动。

`runOne()` 一开始就写 `classify_state='pending'`，然后 await 模型。
如果进程在这中间被杀（重启、崩溃、断电），这条任务就永远停在「判断中…」。

```
server.mjs : runOne()      core.patch(id, { classify_state: 'pending' })
core.mjs   : init()        启动时扫 pending 的逻辑: 没有
```

现有 12 条都是 `done`，没踩到。但这是迟早的事，而且**卡住之后没有任何入口能重试** ——
前端只有失败才显示「未判断」，`pending` 就显示「判断中…」一直转。

**修法**：`core.init()` 里加一次 —— 把 `pending` 且 `updated_at` 超过 5 分钟的
标成 `failed`，reason 写「进程中断」。前端本来就有失败态，不用改。

---

### ✅ P1-3 界面上没有删除任务的入口

> **已修**：抽屉右上角「删」按钮 + `confirm()`，文案带任务标题。
> 删完显示「已删除，同时清掉 N 个附件」。按钮平时灰、悬停才变红。

```
board.html 里 api('DELETE', ...) 只出现一次，删的是项目
cli.mjs 有 rm，但得开终端、手敲 id
```

界面上能删项目，不能删任务。误收一条之后只能在命令行删。

**修法**：抽屉底部加「删除」按钮 + `confirm()`（跟删项目的做法一致）。

---

### ✅ P1-4 没有备份 / 导出，误删不可恢复

> **已修**：`node cli.mjs export [文件]` 把整库导成老的 `tasks.json` 形状
> （正是 `migrateFromJson` 认识的格式，所以导出文件能原样倒回去）；
> `node cli.mjs backup [文件]` 用 `VACUUM INTO` 热备，服务在跑也能备。
> 不传路径就落在数据目录，文件名带时间戳。目标已存在时拒绝覆盖。
>
> 验证：导出 11 个任务 / 4 个项目 / 8 条消息；备份文件能独立打开且行数一致。


```
core.mjs / server.mjs / board.html 里 backup/export 的实现: 0
任务删除: 硬删，无软删除、无回收站
```

一次误删就是永久丢。而且库文件坏了没有任何恢复途径。

**修法（最小）**：
- `cli.mjs` 加 `export`，把全库导成 JSON（`migrateFromJson` 已经会读这个格式，等于双向可用）
- `cli.mjs` 加 `backup`，用 `VACUUM INTO` 热备（SQLite 原生，WAL 下安全，已验证可用）
- 界面上可以不做，命令行够

---

### ✅ P1-5 schema 版本号只是写进去，从来没读过

> **已修**：`applySchema()` 先读 `meta.schema_version`，小于 `SCHEMA_VERSION` 就按顺序跑
> `MIGRATIONS`（整个在一个事务里）。新库直接记版本号跳过；每个步骤自己检查列是否存在。
> 验证：把 v2 库降级成 v1 → 新代码打开 → 列补回来、版本升到 2、数据一条没丢。

```
storage.mjs : applySchema()   if (!cur) 就写入版本号
                              → 有版本号的情况下，没有任何比较逻辑
```

也就是说 `SCHEMA_VERSION` 现在是个装饰。将来加字段（比如 P0-2 要加的
`needs_project`）时，老库不会自动迁移，新代码读老库会直接缺列。

**修法**：`applySchema()` 里读当前版本，小于 `SCHEMA_VERSION` 就按顺序跑
迁移函数。P0-2 正好是这个机制的第一个使用者。

---

### ✅ P1-6 WAL 不主动 checkpoint

> **已修**：`core.close()` 里先 `PRAGMA wal_checkpoint(TRUNCATE)` 再关；
> 服务收到 SIGINT/SIGTERM 也会调 `core.close()`。
> 验证：写 500 条后 close，WAL 从 4032 KB 变 0 字节。

实测（写 N 条消息后看 WAL 大小）：

```
500 条   → WAL 3.93 MB   主库 120 KB
2000 条  → WAL 3.95 MB   主库 412 KB
```

SQLite 默认在 1000 页（约 4 MB）时自动 checkpoint，所以**它不会无限涨**，
这点是好的。但 4 MB 的 WAL 常驻，配合 72 KB 的真实库，看着不成比例。

单进程时 `close()` 会清 WAL，所以正常关停不会留下大文件。
如果进程被 kill（比如 P0-1 说的那种情况），就会留一个 4 MB 的 WAL 在那儿。

**修法（低优先）**：`close()` 前跑一次 `PRAGMA wal_checkpoint(TRUNCATE)`。
或者不改 —— 4 MB 是上限不是起点，不值得为它加代码。

---

### 🟡 P1-7 前端错误处理不均匀

> **部分已做**：首屏失败改成顶部横幅 + 「重试」按钮。其余 catch 保持原样 ——
> 轮询失败静默是对的，抖动不该弹窗。

```
board.html 里 catch 块 21 处，但风格不统一：
  · 有的 toast('失败：' + err.message)
  · 有的 catch { /* 忽略 */ } 只留一句注释
  · 轮询失败完全静默（refresh().catch(() => {})）
```

轮询失败静默是合理的（抖动不该弹窗）。

**已做的**：首屏失败改成顶部横幅 `.boot-bar` + 「重试」按钮（`showBootError()`），
不用再手动刷新。

**不打算做的**：其余 catch 保持现状。逐个统一成 toast 会让网络抖动变成弹窗雨，
比静默更难用。这条到此为止。

---

## UI — 界面（2026-11-23 20:40 复核任务单）

> 这批来自记在 Cabinet 里的四张卡片，逐条对照代码查过。原描述有四处问题：
> **一条前提就错**、**一条混装了两个层级的改动**、**两条其实是同一件事**、
> **四条都没有验收标准**（`brief` 全空）。
>
> 重写成 **UI-1…UI-4**，编号和任务卡一一对应：
> 原 1 + 原 3 合成 UI-1，原 2 拆成 UI-2 / UI-3，原 4 保留为 UI-4。
>
> 优先级：UI-1 / UI-2 / UI-3 都是 **P2**（不动数据、不阻塞主流程），
> UI-4 是 **P3**。**UI-3 要动 schema，必须单独排** —— 别和 UI-2 挤在一次改动里。

### UI-1 项目选择改自绘浮层，并补「新建项目」入口

**合并**：原「修复项目选择弹窗交互问题」+「添加菜单栏新建项目快捷入口」。
两条说的都是「项目创建入口缺失且不可发现」，分开做必然做出两套 UI。

**原描述的错**：Cabinet 是浏览器页面，**没有菜单栏**。`manifest.json` 只声明了
`contributes.components.statusBar` 和两个 command（`openBoard` / `openQuick`），
没有菜单栏这一项；而且 Alma 插件状态栏的点击本来就没接线
（见 task-inbox/README.md「已知缺口」第 1 条）。「加到菜单栏」这个位置不存在，
得先定它落在哪 —— 侧栏 projects 区，还是选择浮层里。

**现状证据**：

```
board.html : data-assign 的点击处理器    prompt('选项目（输入名字）…')
board.html : openProjectEditor           ← 唯一新建入口，藏在设置弹窗
board.html : #newProjectBtn              ← 要点 三次 才到
```

`prompt()` 是系统对话框：做不了下拉、做不了搜索、不能带计数、加不了按钮。
而且整个文件只剩这一处原生弹窗 —— `STYLE.md` 第一节规定「字要被人读的地方
不许是玻璃」、控件统一套底，这个对话框游离在所有规范之外。

**顺带两个真 bug**（不是设计问题，是坏了的）：

1. `board.html : data-assign` 里 `p.name === pick` **没有 `trim()`**。
   带一个尾随空格 → 匹配不到已有项目 → 走 `POST /api/projects` →
   `core.mjs : addProject` 抛「项目已存在」→ 卡片还挂在「选项目」上，
   用户只看到一句「失败：项目已存在」。
2. 项目别名被存成 `["Cabinet，AGENTS任务台"]` —— 一个元素、全角逗号。
   单说「AGENTS任务台」永远匹配不上。这是**数据**不是代码。
   > **已修（2026-11-23 20:47）**：改成
   > `["Cabinet","AGENTS任务台","任务台","task-inbox"]`，主目录补上 `primary: true`。
   > 但**代码里还是没有别名匹配的规范化** —— 大小写、全角半角、空白依旧不归一，
   > 所以这条只在「代码那半」还留着。

**要做的事**

1. 新写 `function projectPicker(taskId, { anchor })`：复用现有 `.sel-menu` /
   `.sel-opt` 的材质和键位（↑↓ / Enter / Esc），条目左侧项目名、右侧任务数，
   顶部一个输入框实时过滤。
2. 浮层底部常驻一行 `+ 新建「<当前输入>」`，回车即建并回填；同名已存在时
   这一行变灰并禁用，而不是发出去让后端报错。
3. 删掉 `data-assign` 里的 `prompt()`，改成打开浮层；比对前先 `trim()`，
   同时比 name 和 aliases（现在只比 name 和精确 aliases，大小写不敏感也没做）。
4. 侧栏 `section-title` 「projects」右侧加一个 `+`，指向已有的
   `openProjectEditor(null)` —— 不新增一套新建流程。
5. 抽屉里的项目下拉（`#drProj`）条目末尾也带任务数，避免重名误选。

**验收标准**

- 点徽章弹的是页面内浮层，不再出现系统对话框；`grep -c "prompt(" board.html` 为 **0**。
- 输入「Cabinet 」「 cabinet 」「CABINET」都能命中原项目，**不新建**。
- 输入不存在的名字回车 → 新项目落库、卡片立刻归过去、浮层关闭、卡片徽章消失。
- 输入已存在名字时「新建」行禁用，全程不出现「项目已存在」报错。
- 侧栏不打开设置也能新建项目，**最多两步**。
- 窗口 900px 宽时浮层不出屏、不遮住输入框。
- `node style-audit.mjs` 仍是 0 error（新组件不许写死颜色）。

**风险 / 待确认**

- 浮层是新控件，要按 `STYLE.md` 三层材质登记；做成玻璃层就得补 `@supports` 降级。
- 现在 6 个项目，20 个以上要滚动容器 —— 壳先留好。
- 任务数**不用新加接口**：`core.mjs : listProjects()` 已经有
  `(SELECT COUNT(*) FROM tasks ...) AS taskCount`，`GET /api/projects` 实测返回
  `[{name:"Cabinet", taskCount:9}, …]`。前端直接用，**不要再自己数一遍**。
  （这条差点写成「接口没带 count」—— 写之前先 curl 一下，别猜。）

### UI-2 卡片抽屉支持就地编辑标题和原文

**拆自**：原「修复卡片页编辑和发文件问题」的前半段。这是**纯前端**改动。

**现状证据**：

```
board.html : drRenderHead        $('#drTitle').textContent = …   ← 只读
board.html : drRenderHead        #drFields 只有 优先级/项目/状态 三个 select
board.html : contenteditable     0 处
core.mjs   : patch               fields.payload 支持深合并，但没人传
chat.mjs   : FIELD_LABEL         只有 title/priority/category/project/status/note
```

所以「改原文」现在唯一的办法是 `node cli.mjs rm <id>` 再重记一遍 ——
**附件和对话跟着一起没**。这不是「缺个功能」，是缺了就会丢东西。

**要做的事**

1. 标题点击变输入（`<input>` 或 `contenteditable`，**二选一，别混两套**），
   Enter 提交、Esc 取消、失焦提交。
2. 提交走 `PATCH /api/tasks/:id { title }`；空标题前端拦掉，不发请求。
3. 原文区加「编辑」按钮切成 `<textarea>`，保存走 `PATCH { payload: { text } }`
   （`core.mjs : patch` 已经支持，不用动存储层）。
4. `chat.mjs : FIELD_LABEL` **不加 `text`** —— 原文是用户抄进来的原始记录，
   不该让模型改写它。
5. 提交成功后就地更新 `store.tasks` 里那一条并 `render()`，不整页刷新。

**验收标准**

- 抽屉里改标题并回车 → 卡片上标题立刻变，刷新页面后仍是新标题。
- 空标题提交被前端拦下，有可见提示，**不落库**（刷新回旧值）。
- Esc 退出编辑态，值回滚到改之前，不产生 PATCH 请求。
- 原文改完刷新仍在；「原始描述」区原有的折叠状态不丢。
- 改标题 / 原文不动对话记录，`message_count` 前后一致。
- 这两个操作**不发 `/api/chat` 请求**（浏览器 Network 里可见）。

**风险 / 待确认**

- 卡片上的标题是两行截断的。原地编辑的输入框要不要跟卡片一样宽？
  还是卡片保持只读、只在抽屉里改？**建议后者**，但这得你定。
- `payload` 是整体深合并：同时改原文和追加图片时后写覆盖前写。
  单人单机问题不大，但语义要知道。
- 已验证（2026-11-23 20:52）：`core.patch(id, { payload: { text: 'X\nY' } })`
  确实只改 `payload.text`，`images` / `files` / `urls` 原样保留 ——
  存储层不用动，别被「深合并」这四个字吓到。

### UI-3 卡片对话支持发图片和文件

**拆自**：原「修复卡片页编辑和发文件问题」的后半段。这条**横跨四层**，
工作量比它的原优先级（P2）大得多。

**现状证据**：

```
storage.mjs : CREATE TABLE messages   只有 text / patch 两列，没有附件位
server.mjs  : /api/chat               只读 b.text
core.mjs    : pushMessage             只存 text
chat.mjs    : reply({ task, thread, userText, projects })   签名里没有附件
board.html  : #drInput                没挂 paste / drop（只有底栏 #text 挂了）
```

**但底座已经支持** —— 这是这条的关键：

```
backend.mjs : chat({ system, text, images = [], model })
  magpie  → content.push({ type:'image_url', image_url:{ url: dataUrlOf(img) } })
  alma    → 先 POST /api/attachments/image 换 url，再拼 message
```

也就是说 magpie 和 alma 两条通道**早就能看图**，缺的只是上层没把图递下去。
真正要动的只有 schema 和 UI 那两层。

**要做的事**

1. schema 升 **v3**：`messages` 加 `attachments TEXT`（JSON，形状同
   `tasks.payload` 的 images/files），走 drop-service 那套已有迁移机制。
2. `#drInput` 挂 paste / 拖入 / 附件按钮，复用底栏的 `uploadFile()` 和 `#fileInput`。
3. `/api/chat` 收 `images` / `files` → `pushMessage` 存进 `attachments` →
   `chat.reply` 透传给 `backend.chat`。
4. 抽屉消息气泡渲染缩略图（点开放大走现有 `#lightbox`）和文件链接。
5. `core.mjs : remove` 里的 `attachmentNames` 清理要**把 messages 里的也算上**，
   否则又回到 P0-3 那个「删任务留垃圾」。

**验收标准**

- 对话框 Ctrl+V 贴一张图 → 出现缩略图 → 发送后模型能说出图里的内容
  （magpie 通道实测，不是「应该能」）。
- 刷新页面后对话里的图还在，能点开放大。
- 拖一个 `.md` 进去 → 以文件名链接出现，点开能预览/下载。
- **纯文件、无文字**也能发送，不被 `说点什么` 那个 400 拦掉。
- 删掉带图对话的任务 → 对应文件从 `images/` 里真的消失。
- 老库升级到 v3 后原有对话一条不丢（`test-sqlite.mjs` 加一例）。

**风险 / 待确认**

- `MAX_MESSAGES_PER_TASK = 2000` 只管**条数**，不管体积。对话里的附件要不要
  也计入单卡片上限？
- codex / opencode 两条 CLI 通道**不支持图片** —— 但实测它们不是静默丢图，
  是**直接抛错**：`backend.mjs : makeCliBackend` 里
  `if (images.length) throw new Error(kind + ' 通道不支持图片，请用 magpie 或 alma')`。
  所以 UI 要做的是把这条错误话术原样显示在气泡里（现在会显示「模型调用失败：…」），
  不用另做降级逻辑。
- 这条别和 UI-2 一起做：一个纯前端，一个横跨四层，合在一张卡里 review 会失控。

### UI-4 快速筛选移到标题行右侧

**保留原样**，只补数据和坑。

**实测**（1280 视口，跑在 46001 的那个进程）：

```
.filters      300 × 34，margin-top 13px
.top-line     高 34（h1 + 计数 + spacer，右侧整段是空的）
header.top    padding 20px 24px 12px
```

标题行右边一大片空白，筛选条单独占一行 + 13px 间距，白扔约 **47px** 纵向空间。

**要做的事**

1. 把 `<div class="filters">` 从 `header.top` 的第二行挪到 `.top-line` 里
   `.spacer` 之后 —— 结构不用改，spacer 已经在位。
2. `.filters` 去掉 `margin-top:13px`。
3. `header.top` 的 `padding` 从 `20px 24px 12px` 收紧（建议 `16px 24px 12px`，实测再定）。
4. 加断点：**< 1100px** 时 `.filters` 换到第二行整行铺开，标题不被挤。
5. `h1` 设 `flex:0 0 auto` 不收缩，`.filters` 允许 `wrap`。

**验收标准**

- 1440 / 1280 宽：标题和筛选条同一行、垂直居中对齐，纵向少一行。
- 1024 / 900 宽：筛选条整行换到第二行，标题不换行、不被压缩。
- 任何宽度下**不出现横向滚动条**。
- 筛选条下拉弹层仍不被看板遮住（`header.top` 的 `z-index:5` 保持）。
- 拖到 700px 宽时「清空」按钮仍可点。
- `node style-audit.mjs` 0 error。

**风险 / 待确认**

- `.filters` 是玻璃层，挪进 `.top-line` 后父级高度从固定 34 变成自适应，
  扫描光斑/反光条的定位可能歪 —— 改完肉眼过一遍。
- 顶部黄条（`stale` 提示，P0-1 加的）和筛选条会不会抢同一条线？

### UI-5 设置按钮的图标是「太阳」，不是齿轮

**现状证据**：`board.html : #settingsBtn` 的内联 svg 是
`<circle r=3>` + 八根等长射线（`M12 2v3 / M12 19v3 / M2 12h3 …`）——
那是标准的「亮度/太阳」画法。旁边还写着「设置」两个字，所以语义没歧义，
但图标本身在说另一件事。

> 这不是我这次复核出来的，是 20:59 你自己记的一条卡（「左下角这个设置图标像太阳」）。
> 复核结论：**描述准确，不是错觉**。

**要做的事**

1. 换成标准齿轮：外圈带齿 + 内圆空心的 path。**必须自己画 path，不能用
   emoji `⚙`** —— P2-7 刚把主界面统一成内联 SVG，换回 emoji 是倒退。
2. 保持现有尺寸约定（`.sys-btn svg { width:13px; height:13px; stroke-width:1.6 }`），
   只换 `d`，不动 CSS。
3. 顺带检查有没有别处也用了同一个「太阳」path 偷懒 —— 全文件只有一个
   `#settingsBtn` 这么画，抽屉和设置弹窗里没有第二处。

**验收标准**

- 设置按钮的图标能一眼认出是齿轮，放大到 48px 仍可辨识（13px 时齿不能糊成一圈）。
- `.sys-btn svg` 的 width / height / stroke-width 三个值**没变**（对比 git diff）。
- 收起侧栏时（`.app.side-collapsed`）齿轮仍居中，不因为 path 变大而偏移。
- `node style-audit.mjs` 0 error（不许为此写死颜色，用 `currentColor`）。
- 文件里 `⚙` 出现次数仍是 **0**。

**风险 / 待确认**

- 13px 是齿轮能画清楚的极限。齿太密会糊，太疏像花 —— 建议 8 齿、齿高 2.5。
- 这条和 P2-7 是同一件事的尾巴，P2-7 已经写了「结论：不改」。要么在 P2-7 里
  补一句「设置按钮这个不是 emoji，是画错的 SVG，另立 UI-5」，要么这条落地后
  回去改 P2-7 的措辞 —— 别让两份文档互相打架。

---

## LIFE — 任务生命周期（2026-11-23 21:00 立案）

> 这两条是**同一个设计问题的两半**：现在整个系统只有一根轴 ——
> `status` 的 `todo / doing / done`。缺的两头都在这一根轴上：
> **进来的东西不够成熟直接当 todo**（待澄清），**结束的东西不退出看板**（归档）。
>
> 两半共用同一个决定，所以必须一起设计；但它们是两次可独立验收的改动，
> 所以拆成两张单。**别把「一起设计」理解成「一次提交」。**
>
> 落地时真正要按顺序读的是下面两个「共用判断」：
> **判断 1** 说加状态位、不加列；**判断 2** 说这几个状态位不是并列的维度，
> 是**一条有序的关卡链**（待澄清 → 未分配 → 看板 → 归档）。
> 判断 2 是 21:40 你纠正之后补的，改掉了上一版「两个维度」的错误。

### 共用判断：加「阶段」而不是加「列」

先说结论，因为这会决定后面所有细节：

现在 `STATUSES` 是 `['todo','doing','done']`，而它在 **7 处**硬编码：

```
core.mjs   : STATUSES                        ['todo','doing','done']
core.mjs   : applyStatus                     if (status === 'todo') …
core.mjs   : state()                         const counts = { todo:0, doing:0, done:0 }
board.html : COLS                            三列
board.html : STATUS_LABEL                    { todo:'未开始', … }
board.html : renderSidebar                   cntTodo / cntDoing / cntDone
board.html : 抽屉状态下拉 / 导航 map / navFilter   三处单列枚举
```

把 `draft` / `archived` 塞进 `status` = 看板变五列 + 上面 7 处全改 + 拖拽
目标多两个 + 计数语义重定义。而你自己在卡里写的是**「页签」**和**「入口」**，
不是第五列、第六列。

所以走另一条路：**两个状态位，各自成一个视图**。

| 需求 | 位置 | 表示 |
|---|---|---|
| 待澄清 | `todo` **之前** | `tasks.dev_ready` 0/1 |
| 归档 | `done` **之后** | `tasks.archived_at` 时间戳 |

看板还是三列，只是每列的内容被过滤。加两个页签/入口去切换视图。
`STATUSES` **一个字都不用改** —— 这是这套方案最大的好处。

**代价要说清楚**：进入「待澄清」的任务会**从看板上消失**（因为 `todo` 列
只显示 `dev_ready=1`）。这是你卡里要的效果，但第一次用时很容易以为东西丢了。
所以「待澄清」的计数必须一直挂在侧栏上，不能只在切过去时才知道有几条。

### 共用判断 2：一条流水线，不是两个维度（2026-11-23 21:40 修正）

我上一版写的是「待澄清和未分配是两个维度，一条任务可以同时在两处」。
**这条错了**，你当场纠了：一条任务**只有一个状态**，必须先澄清完，才轮到分项目。

所以这不是两个并列的维度，是**一条有序的关卡链**：

```
随手记
  │
  ├─ classify 初判 dev_ready = 0 ─→ 【待澄清】页签
  │                                   │ 用户点「确认可以开工」
  │                                   ↓
  └─ classify 初判 dev_ready = 1 ─→ 判项目了吗？
                                      ├─ project === '默认' ─→ 【未分配】（侧栏「默认」筐）
                                      │                          │ 点徽章归项目
                                      │                          ↓
                                      └─ 有项目 ───────────→ 【看板】未开始 / 进行中 / 已完成
```

**状态优先级（从上到下，命中即停）**：

| 顺序 | 条件 | 所在视图 |
|---|---|---|
| 1 | `archived_at IS NOT NULL` | 归档（已完成之后，与上面几条互斥） |
| 2 | `status === 'done'` | 已完成列 |
| 3 | `status === 'doing'` | 进行中列 |
| 4 | `dev_ready = 0` | **待澄清**（不管项目判没判出来） |
| 5 | `project` 指向「默认」 | **未分配**（不再出现在看板任何一列） |
| 6 | 其余 | 未开始列 |

第 4 条排在第 5 条前面，就是你说的「**先判断是否澄清**」。
一条任务在待澄清里时，它**不出现在「默认」筐里** —— 哪怕它的项目确实还是「默认」。
澄清完了才掉进筐里。

**这条决定的三个直接后果**（都写进下面的验收标准了）：

1. **「默认」筐的计数变小了**：之前是「所有 `project_id` 指向默认的任务」，
   现在只算 `dev_ready=1` 的那部分。所以 DEF-1 里那个「两段式计数
   `未分配 3 / 共 5`」**不做了** —— 一段就够，待澄清的在它自己的页签里数。
2. **待澄清页签的卡片**上**不显示**「选项目」徽章。它还没到那一步，
   显示出来会让人以为可以跳过澄清直接分项目。
3. **拖拽要拦**：`dev_ready=0` 的任务拖到 `doing` / `done` 一律不动，
   提示「先去待澄清确认」。你已经拍了「不能拖到进行中」，这条生效。

### LIFE-1 需求待澄清（页签，不是第四列）

**现状证据**：

```
classify.mjs : SYSTEM 的 JSON 契约    kind / priority / title / category / project / reason
                                      ← 没有「够不够开发」这个输出
core.mjs     : STATUSES               todo / doing / done
brief.mjs    : SYSTEM                 目标 / 背景 / 要做的事 / 验收标准 / 风险待确认
                                      ← 「风险 / 待确认」本来就是这个页签的原料
grep -c dev_ready / readiness         0（全项目）
```

现有 25 条任务里只有 **12 条**有 `brief`（今天这一批补进去的），而 `brief` 现在
**只是个展示物**：没有任何地方读它来做判断。也就是说「整理成需求」这一步的产出
目前不参与任何流程 —— 12 条写得再细，系统也不知道它们比另外 13 条"更成熟"。

**要做的事**

1. schema：`tasks` 加 `dev_ready INTEGER NOT NULL DEFAULT 1`。
   老任务默认 1（已经在看板上的就是已确认的），新任务由判定写入。
2. 判定**分两级**，这是这条最关键的设计：

   | 级别 | 在哪跑 | 输入 | 作用 |
   |---|---|---|---|
   | 初判（快） | 直接加进 `classify` 那一次调用 | 文字 + 图 | 给个 `dev_ready` **建议**，随手记完立刻能落到待澄清 |
   | 定案（准） | `brief` 生成完 / 用户点确认 | 原文 + 目录 + 对话 + 历史 | 真正置 `dev_ready=1` |

   你卡里说的是「**发生完随手记后先分析**」，所以初判必须跟着 classify 走 ——
   否则任务进来要等好几秒甚至几十秒（brief 要调模型 + 读目录）才决定去哪，
   中间那段它挂在哪？这是原方案我没想清的地方。

   但**只有初判是不够的**：它只看一段文字，判断「够不够开发」必然误判。
   所以初判只负责「先把它挡在待澄清里」，定案负责「放它进看板」。
   `classify.mjs : SYSTEM` 的 JSON 契约要多一个字段：
   `{"dev_ready": true|false, "dev_gaps": ["缺什么"]}` —— `dev_gaps`
   直接就是待澄清页签里显示的「还缺这些」。
3. 新页签 **「待澄清」**（名字已定，2026-11-23 21:16 你拍的）= `list({ dev_ready: 0 })`。
   侧栏常驻计数，点进去是一列卡片，点卡片照常开抽屉 —— 那里本来就有「生成需求」和对话。
4. 抽屉里加一个主按钮「确认可以开工」→ `PATCH { dev_ready: 1 }`。
   **按共用判断 2 的流水线走**，不是直接回 `todo` 列：
   - 项目已确定 → 回 `未开始` 列；
   - 项目是「默认」→ 进**未分配**筐（不出现看板），等用户点徽章归项目。
5. **待澄清页签的卡片上不显示「选项目」徽章**。它还没到那一步，
   显示出来会让人以为能跳过澄清直接分项目。
6. `dev_ready=0` 的任务**拖不动**：拖到 `doing` / `done` 一律不动，
   提示「先去待澄清确认」。已定（2026-11-23 21:40）。
7. 名字定了就别再改：`dev_ready` 这个列名、页签标题、按钮文案、`ISSUES.md`
   全用「待澄清」，**不要**在代码注释里写成 draft / pending / 待确认 ——
   这个项目已经因为「待办」「待确认」「未开始」三个词混用吃过一次亏。

**验收标准**

- 随手记一条信息不全的（例：「那个页面有点慢」）→ 不出现在 `未开始` 列，
  出现在「待澄清」页签，侧栏有数字。
- 那条任务**同时也不在「默认」筐里**（澄清优先于未分配）。
- 在抽屉里点「确认可以开工」：
  - 项目已确定 → 立刻出现在 `未开始` 列；
  - 项目是「默认」→ 落到未分配筐，**不出现看板**；
  - 两种情况下待澄清计数都 −1。
- 信息足够的任务（例：「把筛选条挪到标题行右侧」）**不经过**待澄清，
  直接进 `未开始`。
- 待澄清页签的卡片上**没有**「选项目」徽章。
- `dev_ready=0` 的任务拖到 `进行中` / `已完成` 无反应，出现提示。
- 刷新页面 / 换看板列来回拖，`dev_ready` 不被意外重置。
- `node test-sqlite.mjs` 加一例：老库升级后所有任务 `dev_ready=1`。

**判定标准谁说了算 —— 已定（2026-11-23 21:16）**：模型先给建议，用户可推翻。
落地就是第 2 步的两级：初判写 `dev_ready=0` 是「模型的建议」，抽屉里的
「确认可以开工」是「用户的推翻」。**不设第二种确认路径**（不许自动放行）。

**风险 / 待确认**

- 待澄清里的任务要不要有上限？堆到 50 条时和现在「未开始」堆 50 条是同一个问题。
- 和 P2-1 搜索的关系：待澄清里找一条旧记录，需要搜索。要不要一起做。
- 澄清完之后「项目仍是默认」的任务，用户会不会忘了去筐里分？
  侧栏「默认」那行的计数得够扎眼。

### LIFE-2 已完成自动归档

**现状证据**：

```
grep -c archive  core.mjs / storage.mjs / board.html / server.mjs   →  0 / 0 / 0 / 0
core.mjs   : state()      return 全部 tasks，counts 固定三个键
board.html : render()     已完成列 = store.tasks.filter(status==='done')，永不缩减
```

当前 **25 条任务 / 8 条已完成**，全部常驻 `/api/state` 的全量返回里。
这不只是"看着长"，它直接顶在 P1-1（轮询体积）和 P2-2（分页）上。

**要做的事**

1. schema：`tasks` 加 `archived_at TEXT`（NULL = 未归档）。**不要加 `archived` 布尔**，
   时间戳顺手能回答「什么时候归档的」。
2. `core.mjs : buildWhere` 加 `include_archived`；`list()` / `state()` 默认
   **排除已归档**，`counts` 自然就瘦下来了。
3. 自动触发：进程启动时扫一次 + 每次 `add()` 之后扫一次。
   **不要用 cron** —— 这是单机自用，多一个定时器就多一条故障线。
4. 规则默认 **`done` 超过 30 天自动归档**（2026-11-23 21:16 已定），写进 `settings` 表
   的 `archive_after_days`，页面上不做输入框，改就 `alma config` / 直接改库 ——
   这是个一年调一次的参数，给它做 UI 是浪费。
5. 侧栏 `已完成` 那行右侧加一个「归档」入口，点开是独立视图（`archived_at IS NOT NULL`）。
   归档视图里可以「取回」→ `archived_at = NULL`。
6. 归档**不删任何东西**：附件、对话、brief 全部保留。

**验收标准**

- 手动把一条 `done` 的 `done_at` 改成 31 天前 → 重启后它从 `/api/state` 消失，
  出现在归档视图，`needs_project` / 附件 / 对话都在。
- 归档视图里点「取回」→ 回到 `已完成` 列，`archived_at` 变 NULL。
- `/api/state` 返回体里已归档任务为 0 条（用 `?include_archived=1` 才出来）。
- `node cli.mjs export` 的导出**包含**归档任务（备份语义是全都要）。
- `node test-sqlite.mjs` 加一例：归档后 list 默认不含，显式要才含。

**风险 / 待确认**

- **阈值 30 天已定（2026-11-23 21:16），但要留一个观察点。** 已完成里周期性的事
  （「检查生产环境部署状态」这种）再发生时是**新任务**，不是旧任务复活，所以归档
  它们不会丢信息，只会丢「上次是怎么处理的」这个上下文。
  真正要看的指标是：**归档视图有没有人打开** —— 没人打开说明阈值合适，
  有人反复「取回」说明太短了。
- 自动归档能不能撤销？建议保留「取回」，但那样归档视图就不是只读的了。
- 归档任务要不要参与 `classify` 的上下文（判项目时参考历史）？**建议不参与**。

---

## DOCK / PICK / SIDE — 另三条（2026-11-23 21:00 复核）

### DOCK-1 随手记底栏：对齐问题 + 那个「P2 常规 · 工作」

**拆成两件事**，因为一件是 bug、一件是设计。

**（a）「P2 常规 · 工作」不是默认标签，是分类结果的回声**

你在卡里问「这个是做什么，如果没有用去掉」—— 它不是默认值，是
`watchClassify()` 跑完之后最后一条 `say()`：

```
board.html : submit()          say('已收下，正在判断…', 'ok')
board.html : watchClassify()   say((PRI_LABEL[now.priority]) + ' · ' + (now.category), 'ok')
board.html : say()             el.textContent = t;   ← 只写，从不自动清
```

所以它**只在判完之后出现**，而且**永远不消失**：`say()` 里没有任何
`setTimeout` 清除，全文件也没有别的 `#msg` 写入点。截图里那个孤零零的
「P2 常规 · 工作」就是上一次判断的回声，卡在那里到下次刷新为止。

它有用（确认「判成了 P2/工作」），但**不该永久驻留**。
建议：出现后 6 秒淡出；或者改成不占位的轻提示（右上角 toast）。

**（b）输入框和右侧按钮不平齐 —— 实测是「提示出现时才错位」**

1280 × 887 视口，跑在 46001 的进程上量出来的：

| 状态 | textarea 上边 | textarea 下边 | 按钮区上边 | 按钮区下边 |
|---|---|---|---|---|
| `#msg` 为空 | 849 | 887 | 855 | 887 |
| `#msg` 有字（14px 一行） | **830** | 868 | **855** | 887 |

差 19px —— 正好是你截图里看到的那个错位。原因三条叠在一起：

```
.dock            align-items:flex-end          ← 两边底对齐
.dock .grow      flex-direction:column          ← textarea + #msg 竖排
.dock textarea   padding:2px                    ← 只有 2px，一行字贴顶
```

`.grow` 因为多了一行提示变高，底对齐把 **textarea 顶上去**，而右侧按钮区
高度不变、还钉在底部 → 按钮看起来"沉下去了"。

**修法**：`#msg` 不进 `.grow`（挪到 `.dock` 下方当独立一行，或改成绝对定位覆盖），
textarea 自己不再因提示改变位置。`padding` 从 `2px` 改成 `8px 12px` ——
**实测算得下**：`20.15（一行）+ 8×2 + 1×2（边框）= 38.15`，正好等于现有的
`min-height:38px`，`box-sizing:border-box` 所以不会长高，上下一共差 0.15px，
视觉上就是居中。

**验收标准**

- 提示出现/消失时 textarea 的 `getBoundingClientRect().top` **不变**。
- 空状态下 `textarea.top` 与按钮区 `top` 差 ≤ 2px（现在差 6px）。
- 占位符在 38px 高度里上下留白相差 ≤ 1px（量 `padding` + `line-height`）。
- 提示 6 秒后自动消失，或改成不占位 toast —— 二选一，不要既占位又不消失。
- 高度涨到 140px（多行）时按钮仍垂直居中，不掉到底部。

**风险 / 待确认**

- 如果提示改成 toast，`cap-msg` 这个类就没用了，要一起清掉（`STYLE.md` 有
  不许留死代码的规矩）。
- 这条和 UI-4 都在动 `header/dock` 的纵向空间，**别在同一个提交里做**，
  否则看不出是谁把谁的像素挪了。

### PICK-1 选目录：不是「用错了 PowerShell」，是**没藏窗口**

**你卡里的判断需要修正一下**：`pickdir.ps1` 用的不是 `FolderBrowserDialog`，
是 `IFileOpenDialog` + `FOS_PICKFOLDERS` —— 那**就是** Win11 资源管理器那种
原生目录选择器（带地址栏、搜索、详细信息列表）。选型是对的。

真正的问题是**拉起了一个可见的 PowerShell 进程**：

```
server.mjs : pickDirWindows
  spawn('powershell.exe', args, { windowsHide: false, stdio: ['ignore','pipe','pipe'] })
                                  ↑ 这里
```

`windowsHide: false` 会让那个黑框控制台跟着对话框一起出现。改成 `true`
就只剩纯净的文件夹对话框 —— **一行改动**。这也解释了你的观感：
「拉起一个 powershell 打开文件夹」，语法上完全准确。

**「HTML 不就可以打开文件夹么」—— 这条要澄清，因为它是硬阻塞**：

`showDirectoryPicker()` 确实存在，但：

1. **只有 Chromium 系**支持（Firefox / Safari 没有）；
2. 返回的是 `FileSystemDirectoryHandle`，**拿不到真实路径字符串**。
   Cabinet 存的是 `D:/WorkFiles/code/...` 这种真路径，要喂给模型、给 CLI agent、
   给 `brief` 读目录内容 —— 浏览器 API 给不出来；
3. 需要 secure context（`127.0.0.1` 算，所以能跑），但它是**用户手势触发**的，
   不能在页面加载时调。

所以 `powershell + COM` 不是绕路，是**唯一能拿到真实路径的方案**。
已有的 `/api/browse` 逐层点选是兜底（Linux 就走它）。

**要做的事**

1. `windowsHide: false` → `true`。一行。
2. 对话框 5 分钟超时（`server.mjs` 里已有 `setTimeout`）够用，但用户取消时
   现在返回 `null`、错误时抛 `err` —— 检查前端把这两种都处理好了没。
3. 在 README 的跨平台表里补一句：**为什么不用 `showDirectoryPicker`**，
   免得以后再问一次。

**验收标准**

- 点「选文件夹」→ **只**弹系统文件夹对话框，**没有**黑色控制台窗口。
- 取消对话框 → 前端不报错、不写脏路径。
- 选完 → 路径正确回填到目录行，`D:\` 反斜杠没被转义坏。
- macOS 走 `osascript` 那条不变（本来就无窗口）。

**风险 / 待确认**

- `windowsHide:true` 在某些 PowerShell 版本下会不会让 COM 对话框也藏起来？
  **改完必须真机点一次**，不能只看代码。这是本条唯一的风险点。
- 你把这条记成 P3，我认同 —— 改成一行，但属于「用着别扭」不是「坏了」。

### SIDE-1 左侧项目列表拖拽排序

**现状证据**：

```
core.mjs   : listProjects()   ORDER BY p.created_at      ← 只能按创建顺序
storage.mjs: projects 表        id/name/aliases/dirs/created_at/updated_at
                                ← 没有 sort_order
board.html : renderSidebar()    按 store.projects 原样渲染
```

现在 **6 个项目**，截图里已经要滚动了。顺序固定为创建顺序，常用项目沉在下面。

**要做的事**

1. schema：`projects` 加 `sort_order INTEGER NOT NULL DEFAULT 0`，
   一次 `UPDATE ... SET sort_order = rowid` 回填，然后改成
   `ORDER BY sort_order, created_at`。
2. 侧栏项目行加 `draggable="true"`，复用看板卡片那套 `bindDrag()` 的写法
   （`dragstart` 塞 id、`dragover` 划落点、`drop` 提交）。
3. 新接口 `POST /api/projects/reorder { ids: [...] }` —— **一次提交整串**，
   不要在拖拽过程中逐条 PATCH（拖 6 个 = 6 次写库 + 6 次 revision 跳变）。
4. **「默认」固定在第一位、不可拖、不可删**（2026-11-23 21:16 已定）。
   它的语义是「**没判出项目的收件筐**」，是流水线上的**最后一道落点**
   （澄清完但项目仍是默认的，落在这），不是普通项目：

   - 排序时永远 `sort_order = 0`，其余项目从 1 开始；
   - `draggable=false`，拖它无反应，拖别的项目到它上面也无效（光标 `not-allowed`）；
   - **`core.mjs : deleteProject` 要加保护** —— 现在只判断「至少留一个项目」，
     项目多的时候「默认」是**能被删掉的**。这是本条最该先修的一处。

     实测（2026-11-23 21:24，在 `/tmp` 里新建一个空库跑的，没碰真数据）：

     ```
     初始            默认(1 条) + 测试项目A(0 条)
     deleteProject(默认)  → ❌ 成功，movedTo = "测试项目A"
                    ← 那条未分配的任务被"搬"进了一个真实项目，语义全错
     之后再收一条没有项目的任务 → project = "默认"，id = p_mwtarlj24w8ob
                    ← 当场重建了一个同名的「默认」，**id 和原来的完全不同**
     最终            测试项目A(1) | 默认(1)
     ```

     两张都叫「默认」的项目曾经同时存在过（旧的那个被删了所以只剩一张），
     而 `p_default` 这个稳定 id 再也回不来了。如果哪天要做跨库迁移、
     或者按 `project_id` 统计历史，这里就是一条断掉的引用。
5. 拖拽时给落点画一条 2px 插线，不要让整行换底 —— 项目行只有 30px 高，
   整块变色看不出插在哪。
6. 侧栏「默认」这一行加个视觉区分（淡一点的边框或标题后缀），
   让人一眼知道它不是普通项目 —— 否则它会看起来和「诺华-数据分析平台」平级。

**「默认」是收件筐这件事，现在只在代码里成立，界面上看不出来**：

```
core.mjs   : makeTask          project: String(input.project || '默认')   ← 兜底名
server.mjs : runOne()          patch.needs_project = !projectId && (… t.project === '默认')
core.mjs   : ensureProject     name 不存在就建一个
```

也就是说：模型判不出项目（实测三条模糊描述全返回 `null`）→ 任务落在「默认」+
`needs_project=true` → 卡片上出现橙色「选项目」徽章 → 点它输入名字归过去。
**这条链路是通的，P0-2 修的就是它。** 但界面上「默认」和别的项目长得一模一样，
用户不会知道「默认」= 「还没分配，来处理一下」。

**验收标准**

- 拖第 4 行到第 2 行 → 顺序立刻变，刷新页面后仍是新顺序。
- 拖「默认」不生效，且有视觉反馈（光标 `not-allowed`）；把别的项目拖到「默认」
  上方也不生效，它永远在最上面。
- 「默认」的删除入口不出现（或点了报错并说明原因），**删不掉**。
- 新建项目后它排在「默认」之后、按拖拽过的顺序排，不会插到第一位。
- 拖拽过程中**不主观测到闪烁/重排跳动**（用 `store.projects` 本地顺序先改，再提交）。
- 连续拖 5 次，`projects` 表的 `sort_order` 无重复值。
- `node test-sqlite.mjs` 加两例：reorder 后 `listProjects()` 顺序正确、
  非法 ids 被拒；`deleteProject('默认的id')` 被拒绝。
- `node style-audit.mjs` 0 error。

**风险 / 待确认**

- **schema 版本号撞车**：这条要 v3，UI-3（`messages.attachments`）也要 v3，
  LIFE-1/LIFE-2 也要 v3。三条**必须各占一个号**（v3 / v4 / v5），
  不许共用 —— 共用的话后落地的那条在老库上会被跳过，字段永远补不上。
  这是本批最容易被忽略的一点。
- 拖拽和「点一下筛选项目」是同一个元素上的两个手势。`mousedown` 之后
  移动超过 4px 才算拖拽，否则算点击 —— 不加这个阈值会点一下就触发排序。
- 移动端（手机上打开看板）没有 HTML5 drag。要不要支持？

### DEF-1 「默认」项目的语义：未分配收件筐

**2026-11-23 21:16 定下的用法**：「默认」不是普通项目，是**模型判不出项目时的收件筐**。
从它里面挑任务、逐个归到真项目 —— 这是设计意图，不是退路。

**这条链路现在通不通？分两段看。**

第一段（落筐）**已经是通的**，P0-2 修的就是它：

```
core.mjs   : makeTask      project: String(input.project || '默认')        ← 兜底名
server.mjs : runOne()      patch.needs_project = !projectId && (… === '默认')
board.html : cardHTML()    needs_project → 橙色「选项目」徽章
board.html : data-assign   点徽章 → prompt 输入名字 → 归过去     ← 就是 UI-1 要换掉的那个
```

实测（2026-11-23 21:20，直接调 `classify.mjs` 不写库）：三条模糊描述
「优化一下那个功能」「这个页面有点慢」「整理一下相关文档」**全部返回 `project: null`**，
不会硬塞一个项目。所以「判不出就进默认」这个行为是真的，不是设想。

第二段（出筐）**在界面上是断的**，三个缺口：

| 缺口 | 证据 | 影响 |
|---|---|---|
| 看不出「默认」是收件筐 | 侧栏 `renderSidebar()` 里它和其他项目同一套模板 | 用户以为它是个普通项目，不会想去清理 |
| 计数混在一起 | `p.taskCount` = 所有 `project_id` 指向它的任务 | 分不清「真属于默认」和「还没分配的」 |
| 卡片上不一定有入口 | 徽章只在 `needs_project=true` 时出现；模型**明确**选了「默认」时是 `false` | 那两条（「清理 C 盘」「迁移到 Mac」）就没有徽章，只能点开抽屉改 |

**要做的事**（都归到 SIDE-1 的落地里做，不单开一张卡）

1. 「默认」行加视觉区分：图标换成收件筐（不是文件夹）、名字后面淡写「未分配」。
2. **计数只算 `dev_ready=1` 的那部分** —— 待澄清的在它自己的页签里数
   （见「共用判断 2」）。所以**不做**上一版提的 `未分配 3 / 共 5` 两段式。
3. 「默认」里的任务**不进看板任何一列**（这是新增的过滤，之前它们混在
   `未开始` 里）。点侧栏「默认」才看到这一筐。
4. 卡片上：`needs_project=true` 用现在的橙色「选项目」徽章；
   `project==='默认'` 但 `needs_project=false` 时，徽章改成灰色「默认」
   也可以点 —— 让两个入口在同一个位置上，别一个有一个没有。
5. `deleteProject` 拒删「默认」（见 SIDE-1 第 4 条，那是同一个 bug 的两面）。
6. **不要给「默认」加自动清空**：留着未分配的堆在那不是故障，是提醒。

**验收标准**

- 侧栏「默认」行看起来明显不是普通项目，一眼能认出它是收件筐。
- 「默认」里的任务**不出现在看板三列**，只在点侧栏「默认」时可见。
- 「默认」的计数不含待澄清的任务（把一条任务的 `dev_ready` 置 0 →
  这个数 −1，待澄清 +1）。
- 「默认」里任何一条任务，**卡片上**都有把项目改掉的入口（不用点开抽屉）。
- 删不掉「默认」；如果项目多到只剩它，也不会被删。
- 把「默认」里最后一条任务分走之后，它仍在侧栏第一位（不因为空了就消失）。

**风险 / 待确认**

- **和待澄清的先后顺序已定（2026-11-23 21:40）**：澄清优先。一条任务在待澄清里时
  不出现「默认」筐，哪怕它的项目确实是默认。所以这两个视图的内容**永远不重叠**，
  用户不会点进去发现是同一批东西。
- 看板上过滤掉「默认」的任务之后，这些任务**没有「未开始」这个落点了** ——
  它们属于「还没进流水线」。要确认这符合你的预期：随手记完一条、模型判不出项目、
  信息又够开发，它会直接消失进筐里，看板上看不到。
- 要不要在「默认」空的时候也显示「0 条未分配」？我倾向显示 ——
  它的存在本身就是提示「这里有个筐」。

---

## P2 — 该补但不急

### P2-1 搜索

```
core.mjs 里 search / FTS 出现次数: 0
```

12 条时能一眼扫完，200 条就得靠浏览器 Ctrl+F（而 Ctrl+F 搜不到抽屉里的内容）。
SQLite 加 `LIKE` 查询半天就能做，加 FTS5 一天。

**触发条件**：任务数过 100 条，或者你自己开始"我记得记过一条关于 X 的"。

### P2-2 分页

`/api/state` 一次全量返回，`list()` 不支持 offset。跟 P1-1 是同一件事的两面。

**触发条件**：跟 P2-1 一起做，或者轮询优化之后还是慢。

### ✅ P2-3 非存储层的测试

> **已修**：`node test-parsers.mjs` → 65 项，注入假 backend，不碰真模型。
> 覆盖 classify 的畸形输出（code fence、前后夹废话、非法枚举、缺标题、
> 无信息量标题、完全不返回 JSON）、chat 的 patch 白名单（拒 `id` / `claimed_by` /
> `created_at`）、以及两个模块的 prompt 拼装。
>
> 最后一项值得留着：断言 `FIELD_LABEL` 里每个字段都能真的通过 `core.patch` 写进去。
> `needs_project` 那个 bug 就属于这一类 —— 模型给得出、前端读得到、库里存不下。


```
test-sqlite.mjs   60 项，全绿，只覆盖存储层
classify / chat / brief / backend   一行测试都没有
```

归档版有 18 个测试文件在 `archive/examples/`，思路可以直接借。
最该补的是 `classify` 的字段解析和 `chat` 的 patch 白名单 ——
这两个都是「模型返回不规范就会炸」的地方。

### ✅ P2-4 分类失败不重试（实际比 P2 严重）

> **已修**。查的时候发现比「不重试」糟得多 —— 是**失败之后完全没救**：
>
> 1. 前端从不调用 `/api/classify`（`grep -c` 结果是 0），接口写好了没人用
> 2. `classify_state` 在 `PATCHABLE` 里，所以能被 PATCH 成 `pending`，
>    但 PATCH 只写库不触发分类 —— 实测卡片会永远停在「判断中…」，没有东西在跑
>
> 也就是说：判失败一次，只能删了重记。
>
> **修法**：
> - 新增 `POST /api/tasks/:id/reclassify`，走队列重判，已经在跑的直接返回 `queued:false`
> - PATCH 剥掉 `classify_*` 三个引擎字段（只剥这几个，同一请求里其它字段照常生效）
> - 抽屉头部在 `failed` / `pending` 时显示一个可点的「未判断 · 重试」胶囊
>
> 顺带修了路由：`/^\/api\/tasks\/([^/]+)(\/move)?$/` 原来只认 `move`，
> 加 `reclassify` 之后 `m[2] && POST` 会把两个路径都塞进 move handler。
> 改成 `(\/(?:move|reclassify))?` 加显式分支，带子路径时 PATCH/DELETE 一律 405。

### ✅ P2-5 分类队列用 `setInterval` 轮询等位

> **已修**。换成显式等待队列 + `pump()`：跑满就 wake 下一个，零定时器。
> 顺带把水位暴露出来：`GET /api/backend` 现在带 `queue: {running, waiting}`。
>
> 实测一次提交 10 条 → `{running:2, waiting:8}`，判完自动清空。

### ❌ P2-6 桌面快捷方式没装 —— 这条是误报

> **已确认装在位**，是写这条时没核实：
>
> ```
> C:\Users\hongwen.han\Desktop\任务看板.url   11-23 14:04
> C:\Users\hongwen.han\Desktop\随手记.url     11-23 14:04
>
> 内容：URL=http://127.0.0.1:46001/
>       IconFile=...\icons\cabinet-light.ico
> ```
>
> `mklinks.cmd` 早就跑过了，图标也带上了。

### 🟡 P2-7 界面图标是文字符号 —— 主界面已换掉，目录选择器还是 emoji

> **上一版这条写错了**：说 `📎` `📁` `⚙` 一个都不剩、`grep` 无命中。
> 实际复查（2026-11-23 20:05）还有 **6 个 emoji**：
>
> ```
> board.html:1999  📎  卡片附件数徽章
> board.html:2887  💽  盘符列表
> board.html:2893  📂  目录浏览的"当前目录"
> board.html:2897  📁  目录浏览的子目录
> board.html:2951  📁  「浏览目录」按钮
> board.html:2979  📁  选完后回填按钮
> ```
>
> 真的被换掉的只有一个：`⚙` → 内联 `<svg>`（`#settingsBtn`）。
> 文件里现在有 13 个内联 `<svg>`，主界面（顶栏、侧栏、卡片、抽屉）确实都是 SVG。
>
> **剩下的都集中在两处**：卡片底部的附件计数，以及整个「目录选择」流程
> （自定义 picker，不是系统对话框）。这两个地方没参与上一轮图标替换。
>
> 另外三处单字符几何符号是对的：`✕`（关闭/移除，5 处）、`↑`（上一层）、
> `▶`（折叠箭头）。它们不是 emoji，跨平台渲染一致，`✕` 还是排版学里
> 正确的关闭符号。
>
> **结论：不改**。6 个 emoji 都在辅助位置，不影响主流程可读性；
> 真要统一，等下次动目录选择器时顺手换 SVG，不值得单开一次改动。
>
> **补一刀（2026-11-23 21:10）**：上面数的是**emoji**。设置按钮那朵「太阳」
> 不属于 emoji —— 它是内联 SVG，只是形状画错了。已另立 **UI-5**，
> 别把两件事混在这条里。

---

## P3 — 可以不做

| 项 | 为什么不做 |
|---|---|
| WebSocket 推送 | 3 秒轮询优化一下就够了，加推送是给自用工具增加复杂度 |
| 软删除 / 回收站 | P1-4 的 backup + export 解决 90% 的需求，回收站是另一套状态机 |
| 多用户 / 权限 | 一个人用 |
| SSR / 前端框架 | 单文件 `board.html` 现在 4214 行（CSS 约 1350），还在可控范围 |
| 深色模式 | 视觉语言已经定了，加主题是纯工作量 |
| 手机上拖拽排序 | **已用另一个办法绕过**（2026-11-24）：HTML5 拖拽在触屏上整个不工作，所以设置弹窗的项目列表加了 ↑/↓ 一次挪一位 —— 那是手机上唯一能改顺序的入口，桌面端也留着（挪一位比拖拽更准）。**看板卡片的跨列拖拽仍然只有桌面能拖**，手机端靠抽屉里改状态下拉，功能不缺只是不顺手。 |

---

## 侧栏收敛（2026-11-24，样式轮）

用户反馈：「左侧列表选择过多时会有滑动框，冗余内容太多」。
**这不是样式问题，是三个结构问题叠在一起**，按 §「先分类」拆开看：

| 用户看到的 | 真正的原因 | 证据 |
|---|---|---|
| 列表一多就出现滚动条 | `.sidebar` 整条 `overflow:auto`，品牌/项目/底部共用一条滚动 | `board.html:129` 原文 `overflow:auto` |
| 滚起来后找不到设置 | 齿轮在滚动内容的最底部，项目多就被推出屏幕 | 同上，`.sidebar-bottom` 在流里 |
| 冗余 | 左下角 150px 卡重复了导航行里的数字 | 「6 待办 · 2 进行中」= `cntTodo`/`cntDoing` |

### 改了什么

1. **三段式**：`overflow:hidden` + `.side-scroll{flex:1;min-height:0;overflow-y:auto}`。
   现在滚的只有中间那条，品牌和底部齿轮钉住。
   → 必须写 `min-height:0`，否则 flex 子项按内容撑开，`overflow:auto` 不生效
   （同一个坑见 `STYLE.md` 第八节第 5 条）。
2. **底部卡 → 一条 `.sysbar`**：状态灯 + 一句话 + 22px 齿轮。
   删掉七段进度条（13 条任务时只有 2 段亮着）、大号文案、模型名占行。
   模型名挪到 `.sys-sum` 的 `title`，信息没丢、也不再挤占行宽。
   侧栏因此多出 ~110px 给项目列表。
3. **`section-title` 右侧常驻 `+`**（`#sideNewProj`）→ 复用
   `openProjectEditor(null)`。UI-1 第 4 条要求的入口，这里落地了。
4. **字号下限 10px**：原来散着 8.5 / 9 / 9.5px 若干档，中文在 1080p 100%
   缩放下是糊的。`style-audit.mjs` 加了 `min-font-size` 检查拦新增。
5. **文字对比度**：`--text-3` `#7b878b`→`#667277`、`--text-4` `#8f9b9f`→`#7f8b8f`，
   同时侧栏底色提亮成 `--side-top/mid/bot`（`#f0f3f3`→`#dde3e5`）。
   原来最暗端 `#cbd2d4` 上 `--text-3` 只有 **2.41:1**，"未分配"和计数读不清。

### 验证

```
26 个假项目探针（/d/tmp/probe，用完已删）  中间滚动、品牌与齿轮不动 ✓
1280×700（用户截图的尺寸）                  无溢出、无滚动条 ✓
1440×860                                    三列齐、侧栏 236px ✓
880×700（自动窄轨）                         46px 行内不再露出半截「归档」字 ✓
node style-audit.mjs                        0 error ✓
node test-sqlite.mjs                        302/302 ✓
node test-parsers.mjs                       86/86 ✓
内联脚本 node --check                         OK ✓
```

### 顺带发现（**未改**，需要人决策）

侧栏「全部任务 26」和面包屑下「23 条」对不上：前者是 `store.total`
（含归档 + 收件筐里的 2 条），后者是当前视图可见数。
数字都有出处，但**同一个页面两个"总数"没有解释**，用户只会认为算错了。
要改得先定「全部任务」到底含不含收件筐 —— 这条归到 DEF-1 的语义里去定，
不在这轮样式改动里顺手改。

---

## 项目筛选根本没接上（2026-11-24）

用户两次反馈「切换项目不好用」，第一次我按样式问题去看了，**错了**。

真因：`inView()` 里**根本没有按项目过滤那一行**。

```js
if (isInbox(navProject)) return inbox;   // 只看「默认」这一种情况
if (inbox) return false;
return true;                             // ← 其余的永远是 true
```

于是点任何项目，改变的只有三样：**高亮、标题、面包屑**。
卡片始终是全部任务的 —— 点「诺华」看到 23 张卡、标题写着「诺华-数据分析平台」，
看起来就是筛选坏了。

`git log -S"project !== navProject"` 查过：这行从来没存在过，
不是哪次改动弄丢的。

### 改法

1. `inView(t, opt)` 支持传 `{view, project}` —— 不传就用全局状态。
2. 补上真正的项目过滤：`if (proj && t.project !== proj) return false;`
3. 新增 `sidebarCounts()`：五个数字全部内部调用 `inView()`，
   不再各自写过滤条件。选了项目就只数这个项目。
4. `renderSidebar()` / `refreshSystemBox()` 改用 `sidebarCounts()`，
   不再读后端的 `store.counts` —— 同一屏两套口径正是上一轮那个 bug 的成因。

### 实测（46001，1440 宽）

```
初始           全部 23  未开始 2 / 进行中 5 / 已完成 16   列头 2/5/16
点「诺华」      全部 7   未开始 0 / 进行中 3 / 已完成 4    列头 0/3/4   卡片 7 张
再点一次        全部 23  卡片 23 张
```

底部汇总跟着变（「3 进行中」），面包屑 `ROOT / WORKSPACE / 诺华-数据分析平台`。

---

## 计数口径统一（2026-11-24）

用户反馈：「侧栏写 9 待办，列头写 2，点击菜单筛选的结果也不对」。
这不是筛选坏了，是**两处用了两套口径**。

| 数字 | 谁算的 | 排除了什么 |
|---|---|---|
| 看板列头 2 / 5 / 16 | `board.html` 的 `inView()` | 归档、合并、待澄清、收件筐 |
| 侧栏 9 / 5 / 17 | `core.state()` 的 counts | 只排了归档、合并 |
| 全部任务 32 | `core.state()` 的 total = `tasks.length` | 什么也没排 |
| 诺华 13 | 前端按 project 过滤 | 只排了归档 |

于是 9 条「未开始」里有 6 条是待澄清、1 条在收件筐，列里只剩 2 条。
用户没法知道差在哪 —— 这两个数字同屏出现时，看起来就是算错了。

### 改法：一个定义，四处引用

「任务数」= **点进去能看到的卡片数**，即排除 `archived_at` / `merged_into` /
`dev_ready = 0` / 收件筐。`core.state()` 的 counts 与 total、`listProjects()`
的 taskCount、前端项目行计数，全部改成这一条。

- `total` 从 `tasks.length` 改成 `counts.todo + counts.doing + counts.done`，
  于是侧栏「全部任务 23」和标题「23 条」不再是两个数。
- 收件筐（默认）依然是**流水线之外的一筐**，它的计数单独显示（「未分配 2」），
  不计进 23。这是 DEF-1 的既定语义，没有改。

### 回归测试

`test-sqlite.mjs` 第 21 节：加一条可见任务 + 一条待澄清 + 一条收件筐 + 一条归档，
断言 counts.todo 只 +1、counts.done 不 +、total 等于三列之和。
把修复临时撤掉 → 4 条断言失败；恢复 → 370/370 全绿。

（顺带修了第 7 节一条取错基准的断言：它拿 `state().total` 跟 `count()` 比，
那两个数本来就不是一回事。）

---

## 五条界面反馈的处理（2026-11-24，样式轮 2）

用户给了五项，其中**两项是代码 bug、不是样式**。按「先分类」拆：

| 反馈 | 归类 | 真正的原因 |
|---|---|---|
| 左下角「26 条任务 / SQLite」多余 | 冗余 | 条数与「全部任务」重复，存储类型是实现细节 |
| 表格的页头和表格本身样式冲突 | **布局溢出** | 外框 `width:100%` + 表格 `min-width:1040px` |
| 新建项目弹窗有横向滚动条 | **布局溢出** | 目录行一行挤五个控件，最小宽 430 > 可用 394 |
| 目录行的输入框高度不一致 | 尺寸 | 目录行 25.6px vs 字段 38px |
| 那个「上下箭头」点开什么也没有 | **真 bug** | `dirRow()` 调了 `buildSels()` 但没调 `selSync()` |
| 删除按钮想换成图标 | 视觉 | ✕ 和「收起菜单」的叉同形，指代不清 |
| 抽屉不能横向拉宽 | 缺功能 | 只有「开预览栏」能变宽，没有独立抓手 |
| 抽屉里项目/状态/等级改不了 | **真 bug（后端）** | `patch()` 只收到 project 名时把旧 project_id 又套回去了 |

### 1. 左下角 → 只留版本号

`store.build.version` 已经在 `/api/state` 里，前端直接显示 `v0.2.0`。
任务条数在「全部任务」那行是同一个数字；`SQLite / WAL` 是给开发者看的。

### 2. 表格漏出外框

`.tbl-wrap{width:100%}` 装 `.tbl{min-width:1040px}`：表格按内容撑到
1107px、外框 1100px，右端那一列压在白框外，还各带一条边框。
改成 `.tbl-wrap{width:max-content;min-width:100%}`，`min-width` 挪进 `.tbl`。
实测 `table.right - wrap.right = 0`。

**为什么不给 `.tbl-wrap` 加 `overflow`**：那会让它变成滚动容器，
里面的 sticky 表头改成相对它定位，于是永远不粘（第 2 条同类坑）。
横向滚动留在外层 `.board-scroll`。

### 3. 新建项目弹窗

- 目录行拆成**两行**：路径独占一行，说明 + 主副 + 删除一行。
  实测 `dlg.scrollWidth - clientWidth = 0`（原来 452 vs 438）。
- 输入框/选目录按钮统一 **38px**，和上面两个字段一致。
- 删除换成**垃圾桶 SVG**；「主/副」改成「主要目录/副目录」并带 `title`，
  那个"上下箭头"就是它的下拉箭头。

### 4. 两个真 bug

**(a) 目录行的下拉是空菜单** —— `buildSels()` 只套壳不填内容，`dirRow()`
漏了 `selSync()`。同一个坑 `STYLE.md` 第八节第 6 条早写过，这是第二次犯。

**(b) 抽屉里换项目没反应** —— `core.patch()`：

```js
// 只收到 project:'知识库' 时，nextProjectId 仍是旧项目的 id
ensureProject('知识库', 旧id)   // → 按 id 命中「原项目」→ 把名字改回去
```

表现是 PATCH 返回 200、`project` 字段没变。修法：只给名字时把
`nextProjectId` 置空。**回归测试**（`test-sqlite.mjs`）：
把修复临时撤掉 → 2 条失败；恢复 → 365/365 全绿。测试确实抓得住。

状态和优先级本来就是好的（实测 PATCH 能落库），用户觉得"三项都不能改"
是因为其中一项坏了、另外两项跟着看起来也像坏了。

### 5. 抽屉加宽

新增 `.dr-grip`（左边缘 9px 热区）+ `--dr-w`，拖动时写变量、松手存
`localStorage`，下次打开沿用。两个细节：

- 拖动期间 `body.col-resizing .drawer{transition:none}` —— 留着 0.22s 的
  `width` 过渡，每一帧都在追上一帧的目标，抽屉会像橡皮筋一样滞后。
- 视口变窄时把宽度夹回 `drWidthMax()`，否则拖出来的 800px 在 700px
  窗口里会出屏。

### 验证

```
node test-sqlite.mjs   365/365（新增 3 条换项目用例）
node test-parsers.mjs   86/86
node style-audit.mjs    0 error
内联脚本 node --check    OK
1024×730 实测            footer=v0.2.0 · 表格溢出 0px · 弹窗横向滚动 0
                        三处高度均 38px · 下拉 2 项 · 垃圾桶图标 ✓
                        抽屉 480 → 798（拖动中即时生效，已记忆）✓
```

---

## 遗留三件（2026-11-24 处理完）

第六批交付时留了三条尾巴，这里记一下各自的处理方式和**为什么那样处理**。

### ✅ L-1 `/api/state` 的 `since` 短路没区分视图参数

**原来的问题**：`revision()` 只把 `total_changes + data_version` 哈希进去，
和请求带了什么参数无关。所以 `?include_archived=1` 和 `?dev_ready=0` 会拿到
**同一个指纹**，前端做完短路就把 A 视图的缓存当成 B 视图的数据用。
不丢数据，但显示的是另一套过滤结果 —— 比没缓存更糟，因为看起来"就是这样的"。

**没让它成为真问题的原因**：前端目前只发一条请求（`include_archived=1` 全量、
视图全在本地过滤），所以两个视图不会同时轮询。

**修法**（还是修了，因为它是埋伏）：`revision(scope)` 加一个可选参数，
指纹里带上视图参数。`/api/state` 里把两个查询参数先归一成同一份字符串，
**revision 和 core.state 用同一个值** —— 否则会出现「指纹按一种理解算、
数据按另一种理解查」。

实测（2026-11-24 00:25，线上 46001）：

```
全量 rev = 9thas5 | dev_ready=0 rev = 10viw81 | 不同: true
跨视图短路命中? false（应为 false）| 返回条数: 0
同视图短路命中? true（应为 true）
```

### ✅ L-2 Alma 工具 `task_list` 拿不到流水线阶段

**原来的问题**：`main.mjs` 里 `task_list` 的参数只有 project / status / category /
limit，没有 `dev_ready` 也没有 `include_archived`。所以你在对话里问
「有哪些待澄清的」，工具层根本表达不出来 —— 只能拿到看板上的那些。

**修法**：加 `stage` 枚举（`clarify` / `inbox` / `archived` / `active`），
在工具里翻译成 `core.list` 认识的过滤参数，并且**按流水线互斥**：

- `active`（默认）= `dev_ready && project !== '默认'`
- `clarify` = `dev_ready === 0`
- `inbox` = 项目是「默认」**且** `dev_ready`（待澄清的归上一道关卡）
- `archived` = `archived_at` 非空

`core.list` 没有「只要归档」这个谓词（`include_archived` 是"连归档一起要"），
所以 archived 这一档在工具层自己再收一次。实测四档条数加起来正好等于总数
（24 + 0 + 2 + 0 = 26），不重不漏。

**顺带**：`task_list` 的返回里，待澄清的任务会带上 `还缺：…`，
这样对话里也能直接看到缺什么，不用点开抽屉。

### 🟡 L-3 手机端没有拖拽

**结论：不修，用两个箭头按钮绕开。** 理由：

1. HTML5 drag 在触屏上**根本没有事件**，不是"体验差"，是"不存在"。
   要支持得自己实现一套 `touchstart/move/end`，等于手写一遍拖拽库。
2. 而真正需要排序的只有「项目列表」，那是 6 行、挪一位就够的场景 ——
   拖拽在这个尺寸上本来就过度设计。
3. 所以在设置弹窗的项目列表里加了 ↑/↓，一次挪一位，走同一个
   `/api/projects/reorder`。**「默认」没有这两个按钮**（它钉死在第一位）。

**没绕开的那部分**：看板卡片从「未开始」拖到「进行中」仍然需要鼠标。
手机端的替代路径是抽屉里的状态下拉 —— 功能不缺，只是多两步。
真到要在手机上频繁操作的那天再补触摸拖拽。

**顺带修的一件事**：`renderProjList()` 里那个删除按钮的说明也更新了 ——
「默认」在设置弹窗里同样没有上下移按钮，和侧栏保持一致。

---

## 抽屉页签（2026-11-25）

用户反馈：卡片详情页太乱；希望状态栏下面有 sheet 页签，第一个「需求整理」、
第二个「挂载 AGENTS」，以后再加「Agents 工作群」；关系夹在原始描述和整理后的
需求中间，位置也要调整。

### 改了什么

1. 字段行下面加 **需求整理 / 挂载 AGENTS** 两个页签，页签固定，内容区各自滚动；
   页签上带会话数和忙碌点。
2. **需求整理**顺序改为：原始描述 → 图片/附件 → 整理后的需求 → 关系。
   关系不再夹在原文和需求之间。
3. **讨论并入需求整理页底部，默认折叠**；展开后显示 Cabinet 对话和输入框。
   不再单独占一个页签，也不常驻底部。
4. **底部只保留一个输入框**：需求整理（讨论展开时）是 Cabinet 模式，
   挂载 AGENTS 是 Agent 模式；两种草稿分开保存，切换页签不串。
5. Agent 页不再有自己的第二个输入框；会话列表、结果、停止/核对/删除都留在页签里，
   发消息统一走底部输入框。
6. 需求整理页不再限制 44vh，整块高度给需求和关系；聊天面板展开时占 34vh，
   关闭后整块让回需求。
7. 未来「Agents 工作群」只需在 `#drTabs` 里加一个 `data-dr-tab` 按钮和对应内容容器，
   当前不先放空页签。

### 验证

- `node style-audit.mjs` 0 error；内联脚本 `node --check` OK。
- 浏览器 1280×700 实测：页签切换、关系在需求之后、讨论展开/收起、AGENTS 页输入框、
  草稿跨页签保留、讨论计数、Agent 计数/忙碌点。
- 纯前端改动，未改 schema / API / 测试。

## 进度

```
第一批（P0）        ✅ 2026-11-23
  P0-1  版本可见 + 装完重启
  P0-2  needs_project（P1-5 的迁移机制一并完成）
  P0-4  上传上限统一
  P0-3  删任务清附件

第二批（P1）        ✅ 2026-11-23
  P1-1  轮询：不可见不轮询 + ?since= 短轮询
  P1-2  启动清 pending
  P1-3  界面删任务
  P1-6  WAL 关库时截断
  P1-7  首屏失败给重试
  P1-4  导出 / 热备份

第三批（P2）        ✅ 2026-11-23
  P2-3  classify / chat 的解析层测试
  P2-4  分类失败后能重试（顺手堵掉「PATCH 造出卡死态」）
  P2-5  分类队列换显式等待队列，暴露水位
  P2-6  误报，桌面快捷方式早就装了
  P2-7  主界面已换 SVG，剩 6 处 emoji 在目录选择器，不改

第四批（文档对齐）  ✅ 2026-11-23
  修 P2-7 的错误结论（上版说「一个 emoji 都不剩」，实际还有 6 个）
  P3 行数 2500 → 3246（CSS 约 1200）
  P1-7 catch 12 处 → 21 处，并明确「其余不打算改」
  侧栏底部「本地 JSON」→「SQLite」（存储早就换了，界面还在说旧话）
  /api/classify 加注释标记 legacy，指引改用 /reclassify
  README 的 `⚙` 引用改成「侧栏底部的设置按钮」；📁 的描述补上回退路径
  ROADMAP §7 快照刷新到 17 条任务

第八批（卡片关系第 2~4 步）  ✅ 2026-11-24 13:25
  规格和踩坑见 docs/relations-and-table.md 第八节。

  第 2 步 依赖
    schema v6：tasks.link_warn（前置断开时给下游留一句提示）
    环检测抽成 reachable(kind) + ACYCLIC 登记表，merge_parent / depends_on 共用
      但各自只爬自己的链 —— 否则「A 依赖 B、B 合并自 C」会被误判成环
    拦截在 applyStatus（不是前端）：doing/done 时算 blockedBy，被拦就抛错
      todo 永远放行；前置被合并视为已完成（否则下游永久卡住且无入口解开）
      删/合并前置时写 link_warn，写入必须在 DELETE 之前
    接口 GET /api/tasks/:id/blocked、POST|DELETE /api/tasks/:id/depends

  第 3 步 层级
    schema v7：tasks.parent_id + idx_tasks_parent
    recomputeStatus() 从改动点沿 parentMap() 往上爬，循环不递归（≤5 层）
      deriveStatus：全 done→done；任一 doing→doing；否则 todo
      直接 UPDATE 不走 applyStatus（要 skipBlock），但 done_at 必须照写
        —— archiveStale 只认 done_at，派生 done 不写时间戳就永远不归档
    有子项的卡 status 只读（前后端都拦）；深度上限 5 层
    看板不做缩进树（三列会跨列），改成卡片下面就展开子清单
    接口 GET /api/tasks/:id/children、POST|DELETE /api/tasks/:id/parent

  第 4 步 表格
    schema v8：seq_no / plan_start_at / plan_end_at / owner /
      estimate_hours / actual_hours（doing_at/done_at 不动，那是事实）
    同一份数据的第二种渲染：visibleTasks() / 筛选 / 项目 / 抽屉全部复用
    11 列，5 列行内编辑；归一化在后端（'' / 'abc' / 负数 → NULL，
      2026-02-31 也拒 —— JS 的 new Date() 会顺手滚成 3/3，等于替用户改数据）
    表头 sticky；.tbl-wrap 刻意不加 overflow:hidden（会把 sticky 弄失效）

  实现时修掉的三个坑
    recomputeStatus 的快照陷阱：childIndex() 是进函数时拍的，往上爬时上一级
      读的还是它 —— 不同步就出现「叶子→中间 done，→祖父永远 todo」
    idx_tasks_parent 不能写进 SCHEMA 常量：它引用 v7 才有的列，而
      db.exec(SCHEMA) 在迁移之前跑，会让 v6 老库升级卡在 no such column
    表格折叠是纯装饰：tableRows 里被折叠的子孙没记进 seen，末尾那个
      「成环兜底」把它们当孤儿行重新平铺，折叠箭头点了没反应

  前端
    卡片【等 N】徽章 + waiting 浮层；抽屉「等这些做完 / 挡住谁」+ 加前置 + 取消
    卡片「▾ 子项 2/5」就地展开子清单；抽屉「上级 / 子项」+ 挂到父卡下 + 解除
    有子项的卡状态下拉禁用并注明「状态由 3 个子项决定」
    看板 / 表格切换（localStorage.ti.viewMode）；表格缩进 + 折叠 + 排序 + 行内编辑

  测试    220 → 302（依赖 50 条 + 层级 32 条）→ 362（表格 60 条）
  style-audit 0 error（.rel-x / .tbl-sort 加进按钮豁免并写明理由）

第九批（阶段 1A：持久 Agent Session）  ✅ 2026-11-24
  schema v9
    agent_sessions / session_turns（同一会话部分唯一索引只允许一轮未结束）
    projects.default_agent / default_model / archived_at
  core
    createSession / bindExternalSession / startTurn / markTurnRunning / finishTurn
    recoverOpenTurns（重启把 queued/running 收成 unknown，不冒充完成）
    setSessionStatus（reconcile 用外部导出的状态，不能从本地 Turn 推导）
    TASK_SELECT 带 agent_session_count / agent_status；删任务清 sessions/<turn>.jsonl
  adapter
    opencode-agent.mjs：run --format json --auto --session、stdin 送 prompt
    一次 run 可能有多个 step（tool-calls → 新 step）；只认最后一个 step_finish.reason
    session export 核对 outcome / busy-idle / 每条 message 的 completed
  runner
    agent.mjs：同会话串行、30 分钟超时、事件落盘、interrupt、reconcile、recover
    退出 0 但没有 step_finish → unknown；导出核对不到 → 保持 unknown
  http
    /api/agents、/api/tasks/:id/sessions、/api/sessions/:id/turns、reconcile、
    /api/turns/:id/interrupt；同会话并发发送 409
  ui
    抽屉「Agent 会话」区（和 Cabinet 对话分开）、发送/停止/核对、2 秒轮询
    卡片「Agent 运行中 / Agent 待核对 / Agent N」徽标
    项目默认 Agent/模型、项目归档/恢复；新会话继承项目配置
  复核后修
    stdin EPIPE：subprocess 提前退出时 child.stdin 的错误会杀主进程；加监听并落 failed
    运行中删除：任务 / 会话先返回 409，不让外部 Agent 失去停止入口
    deleteSession：删除会话连同 Turn 和 sessions/<turn>.jsonl；运行中拒绝
    单实例锁：同一数据目录写 server.lock，第二个实例（含回退端口）拒绝启动
    恢复归属：Turn 恢复从 core.init 移到 server start，cli init 不再抢正在跑的 Turn
    reconcile：只有 external_ref 命中才改终态；找不到保持 unknown，不覆盖半截结果
    工作目录：必须是绝对路径；目录被删后发送失败，会话保持 idle
    轮询：重新打开运行中的卡会自动继续；核对后仍忙会恢复轮询
    归档项目：抽屉项目下拉显示「X（已归档）」，不再看起来像「默认」
    PATH：裸 `opencode` 命令用 spawnSync --version 探测，Homebrew / bun / 自定义 prefix 不再误判不可用
    顺手修：resolveCliBin 优先 @opencode/cli 的真身（opencode-ai 是 479 字节壳）
    events_file 统一用 sessions/<turn>.jsonl（POSIX 分隔符，Windows 库换到 macOS 仍能清理）
  验收
    真实 OpenCode 两轮复用同一 ses_...；重启后同一外部 Session 继续可用
    手工置 running 后重启：Turn/Session 变 unknown，任务状态仍是 todo
    浏览器实测：重新打开运行中的卡会自动轮询到结果；归档项目下拉显示已归档
    有活跃任务的项目归档被拒；空项目归档后侧栏消失、设置里可恢复
  测试
    test-sqlite 412 / test-agent 89 / test-agent-http 47 / test-parsers 86
    style-audit 0 error（1 个历史遗留 warning）

1A 补丁：任务上下文随首轮发送（2026-11-25）  ✅
  起因
    1A 只把输入框文本交给 OpenCode，任务卡的标题 / 原文 / brief 没带过去，
    Agent 看到的是一句孤立指令，用户还得在输入框里重抄需求。
  改动
    schema v10：agent_sessions.context_seeded_at
    agent.mjs：buildTaskContext 拼标题 / 编号 / 项目 / 角色 / 工作目录 / 原始描述 / brief
    首轮或未 seed 的 Session 自动带上；step_start 后才标记，早退/参数错误下一轮会补
    已有 Session（补丁前创建、context_seeded_at 为空）下一条消息自动补一次
    UI：会话区显示「下一条会自动带任务需求 / 已随某一轮发送」
  测试
    新增上下文截断、首轮带、第二轮不带、老会话补一次、HTTP 首轮/第二轮断言
    test-sqlite 412 / test-agent 89 / test-agent-http 47 / test-parsers 86
  已知
    brief 改了不会自动重发；需要重新挂会话（1B TaskContext 解决持续更新）
  已知限制
    只有 OpenCode；Agent 会话不支持图片/文件附件；不做自动选下游和自动交接
    UI 暂不暴露显式绑定已有 ses_ 和 force:true 新建第二条（API 支持 force）

第七批（卡片关系第 1 步）  ✅ 2026-11-24 10:25
  规格见 docs/relations-and-table.md —— 合并 / 拆分 / 层级 / 依赖 是四种语义，
  但共用一张 links 边表（kind 区分），别建三张。
  schema  v5：links 表 + tasks.merged_into / tasks.split_state（后者占位）
  core    linkTasks / unlinkTasks / deleteLink / listLinks
          mergeTasks（新建一张卡，旧卡标 merged_into，不删不归档，对话附件不搬）
          splitTask（原卡 done + 备注记子项，不引入第五种状态）
          revertMerge（删边 + 解锁旧卡 + 新卡归档，不删除）
          patch() 拦「被合并的卡改字段」；remove() 清悬空 merged_into
  接口    /api/tasks/:id/links、/api/tasks/merge、/:id/split、/:id/unmerge、
          /api/links、DELETE /api/links/:id
  前端    【合】【拆】徽章（可点）+ 关系浮层；抽屉「关系」区 + 合并/拆分入口 + 撤销合并；
          被合并的卡只读（标题不可改、状态下拉禁用、头部灰字说明）
  顺手    inView() 排除被合并的卡（否则合并完旧卡还占着列，等于没合并）
          state counts / list total 同步排除，避免「侧栏写 3、列里 1 条」
          revision(scope) 带上 include_merged（两种请求返回体不同，不能共用指纹）
          relSection 空态也渲染 —— 否则新卡看不到「合并」入口，第一次无从下手
  测试    176 → 220（v4→v5 迁移、合并、拆分、只读、撤销、级联删除）

第六批（落地）      ✅ 2026-11-23 23:55
  数据层  storage.mjs schema v3（dev_ready / archived_at / messages.attachments /
          projects.sort_order）+ v4（dev_gaps）；core 加 archiveStale / reorderProjects，
          deleteProject 拒删「默认」，list/state 排除归档
  接口    /api/state、/api/tasks 透传 include_archived / dev_ready；
          POST /api/projects/reorder；/api/chat 收 images/files（纯文件也能发）
  判定    classify 契约多 dev_ready / dev_gaps；runOne 两个一起落库
  前端    navView(board|clarify|archived) 四级流水线；侧栏「待澄清」+「归档」入口；
          「默认」收件筐图标 + 未分配后缀 + 只算已澄清的计数；项目拖拽排序；
          卡片就地编辑标题/原文；「确认可以开工」；对话框贴图/拖文件
  顺手    UI-4 筛选条进标题行（省 47px）、UI-5 齿轮图标、DOCK-1 底栏对齐 + 分类回声 6 秒消失、
          PICK-1 windowsHide:true、picker 层级提到 72 并登记进 STYLE.md
  测试    163 → 173（sqlite）、65 → 86（parsers）、style-audit 0 error

第五批（UI + 生命周期，已全部落地，见上）  ✅ 2026-11-23
  UI-1  项目选择改自绘浮层 + 新建入口   ← 原卡 1 + 原卡 3 合并
  UI-2  抽屉就地编辑标题 / 原文         ← 原卡 2 拆出的纯前端那半
  UI-3  对话支持图片和文件              ← 原卡 2 拆出的跨层那半
  UI-4  快速筛选移到标题行右侧          ← 原卡 4，只补了实测数字
  UI-5  设置按钮的太阳图标换齿轮         ← 20:59 新记的一条，描述准确
  LIFE-1  「待澄清」页签 → 名字定死，且是流水线第一道关卡
  LIFE-2  已完成自动归档 → 阈值定为 30 天
  DOCK-1  随手记底栏：对齐 + 那个「P2 常规 · 工作」  ← 一 bug 一设计，已拆清
  PICK-1  选目录：不是选错方案，是没藏窗口（一行）
  SIDE-1  左侧项目列表拖拽排序          ← 要 schema v+1
  DEF-1   「默认」= 未分配收件筐         ← 并入 SIDE-1 落地，不单开卡

2026-11-23 21:16 已拍板的四个决定
  页签名        待澄清（不是「待确认」）
  谁判         模型先给建议，用户可推翻
  归档阈值      30 天，放 settings.archive_after_days，不做 UI
  「默认」位置   固定第一位、不可拖、不可删

2026-11-23 21:40 追加的两个决定（改掉了上一版的错）
  顺序         待澄清 → 未分配 → 看板 → 归档，一条有序关卡链，不是并列维度
  拖拽         dev_ready=0 的任务拖不到「进行中」/「已完成」

schema 版本号分配（三条都要动表，不许共用版本号）
  UI-3   messages.attachments
  LIFE-1 tasks.dev_ready
  LIFE-2 tasks.archived_at
  SIDE-1 projects.sort_order
  → 落地顺序定下来之后再连号，先做的那条拿 v3

还留着（都要等规模上来才值得做）
  P2-1  搜索        ← 任务过 100 条再说
  P2-2  分页        ← 跟搜索一起做

之后
  → 先把现有功能用起来，再进 ROADMAP 的阶段 1
```

### 第五批为什么合并又拆分

四张卡是 20:24 前后随手记进来的，对着代码查完发现**没有一张能直接派**：

| 原卡 | 问题 | 处理 |
|---|---|---|
| 1 项目选择弹窗 | 描述准确，但没写「为什么」也没写验收 | 与卡 3 合并成 UI-1 |
| 2 编辑 + 发文件 | **两个不同层级**的改动塞一张卡：纯前端 vs 横跨四层 | 拆成 UI-2 / UI-3 |
| 3 菜单栏新建项目 | **前提就错** —— 浏览器页面没有菜单栏 | 并入 UI-1，位置待定 |
| 4 筛选移位置 | 干净、准确、就该是 P3 | 保留为 UI-4，只补实测数字 |

四条共同的问题：`brief` **全是空的**。没有验收标准的需求派给 agent，
就是让它自己拍板 —— 而 ROADMAP 下一步正要挂 Session，这批卡是最好的试点，
不能带着这个缺陷进去。

**UI-3 要单独排**：它要动 `messages` 表结构（schema v3）。和 UI-2 挤在
一次改动里，review 时看不出是「前端没接」还是「库里没存」。

**任务卡已同步（2026-11-23 20:47）**：库里那四张卡已经改成和上面一致 ——

| 卡 | 动作 | 结果 |
|---|---|---|
| 项目选择弹窗 | 改标题 + 补 brief | `项目选择改自绘浮层，并补「新建项目」入口`，1472 字 |
| 编辑 + 发文件 | 改标题 + 补 brief | `卡片抽屉支持就地编辑标题和原文`，969 字 |
| 菜单栏新建项目 | **删除** | 已并入上一条，原文留了一行说明 |
| 卡片对话发文件 | **新建** | `卡片对话支持发图片和文件`，1258 字 |
| 筛选移位置 | 补 brief | `将任务快速筛选移至标题行右侧`，834 字 |

同时修了数据：Cabinet 项目别名从 `["Cabinet，AGENTS任务台"]`（单元素、全角逗号）
改成 `["Cabinet","AGENTS任务台","任务台","task-inbox"]`，主目录标了 `primary`。

改之前跑了 `node cli.mjs backup`（`~/.config/alma/task-inbox/backup-2026-11-23T12-41-34.db`）。
改完三套检查复跑：`test-sqlite` 100/100、`test-parsers` 65/65、`style-audit` 0 error。

### 第四批为什么先做

不是因为功能有问题，是因为**文档里有假结论**。P2-7 那条写着
「emoji 一个都不剩（`grep` 无命中）」，实际还有 6 个 —— 写的时候没跑 grep。

下一批要做阶段 1A（Session），而 Session 的设计判断全靠这几份文档。
已经混进一条假结论了，再往上堆会让后面的人（包括三个月后的自己）
继续基于错误前提做决策。**先把「说的」和「做的」对上，再往上盖。**

### 验收记录（2026-11-23）

**自动化测试**：两套，都不碰真模型。

| 脚本 | 覆盖 | 结果 |
|---|---|---|
| `node test-sqlite.mjs` | 迁移、增删改、项目、级联删除、排序过滤、批量 id、revision、导出备份、schema 升级 | **100 / 100** |
| `node test-parsers.mjs` | classify 的畸形模型输出、chat 的 patch 白名单、prompt 拼装、字段一致性、分类队列与路由 | **65 / 65** |
| `node style-audit.mjs` | 样式规范 | 0 error / 1 warning（历史遗留 63 处写死颜色） |

**HTTP 层实测**：

| 项 | 结果 |
|---|---|
| `GET /api/ping` | 带 `version` / `pid` / `started_at` / `stale` / `node` |
| 改磁盘文件后 `stale` | `false` → `true`；重启后回 `false` |
| `?since=` 库没变 | `150` 字节，`unchanged: true` |
| `?since=` 过期值 | 走全量，正常返回 |
| 改 status / 改 settings 后 | revision 确实变了（第一版方案在这两处漏判） |
| 附件 12 / 20 / 24 MB | 全部 200 |
| 附件 26 / 28 MB | 「附件太大（>25MB）」 |
| 请求体 44 MB | `413` + 可读文案（不再是 `fetch failed`） |
| 删带 1 张图的任务 | `attachments_removed: 1`，文件真的没了 |
| `export` / `backup` | 11 任务 / 4 项目 / 8 消息；备份能独立打开且行数一致 |

**线上数据**：schema 已迁到 v2，11 条任务一条没丢，`needs_project` 列已补上。

**第四批（文档对齐）**：

| 项 | 结果 |
|---|---|
| emoji 复查 | `node` 扫全文件 → `📎`×1 `💽`×1 `📂`×1 `📁`×3，共 6 个（上一版说 0 个） |
| 内联 `<svg>` | 13 个，主界面（顶栏/侧栏/卡片/抽屉）确实都是 SVG |
| `board.html` 行数 | 3246（上一版说 2500） |
| catch 块 | 21 处（上一版说 12 处），无纯空 catch |
| 侧栏底部文案 | 浏览器实测 `16 条任务 / 本地 JSON` → 修后 `N 条任务 / SQLite` |
| 三套检查 | `test-sqlite` 100/100、`test-parsers` 65/65、`style-audit` 0 error |

### 为什么这个顺序

**P0-1 排第一**：它让「改了没生效」这件事自己暴露出来。不做它，
后面每一条修完之后你都没法确认到底装上没有 —— 记录里那个中文分片 bug
就是这样：代码修了，线上还坏着，不主动测就发现不了。

**不先做 Session**：这批都是"已经坏了"或"马上会坏"的东西。
带着 P0-2 那种「字段写不进去也没人发现」的问题去做 Session，
只会让同一个坑重复三次。

---

*2026-11-23*
