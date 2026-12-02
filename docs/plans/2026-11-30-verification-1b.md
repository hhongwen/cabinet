# 1B 需求查证：只读 PoC 与首个真实样本

> 状态：只读边界与 1B 需求查证已实现并本地验证（2026-11-30）。
> 1B 的证据交接、1C 双向交接和阶段 2 受控审理仍未开始。
> 本轮没有改真实业务仓库，也没有写生产配置。

## 一、为什么先做只读 PoC

「先查仓库，再问人」的前提不是模型能读代码，而是**读代码不会改代码、不会把密钥带进上下文**。
所以顺序固定为：先证明只读边界，再接需求整理。

### 实测发现

1. **只靠 `read` 的 deny 挡不住 `grep`。**
   OpenCode 的 `grep` 权限资源是正则，不是路径；即使 `read .env` 被拒绝，`grep SECRET` 仍能读出 `.env` 内容。
2. **只加 `--agent` 不够，还要 `--standalone`。**
   不加私有 server 时，CLI 连的是后台共享 server，`OPENCODE_CONFIG` 里的专用 Agent 不会被加载，报 `Agent not found`。
3. **`spawn` 的 `cwd` 不会自动改 `PWD`。**
   OpenCode 判定项目位置时会看 `PWD`；只设 `cwd` 时，分析快照变成了分析 Cabinet 自己的仓库（实测）。
4. **`--auto` 不会覆盖显式 deny。**
   专用 Agent 以 `*: deny` 开头，只放行 `read/glob/grep`，edit、shell、webfetch 等工具直接不存在。

### 采用的边界

不是把真实仓库交给 Agent，而是先做一份干净快照：

- Git 仓库只复制 `git ls-files` 的工作区内容；未跟踪文件默认不进快照。
- 非 Git 工作区复制顶层文件，并把直接子目录里的 Git 仓库分别快照。
- 统一排除 `.git`、`.env`、`config.env`、`secrets/`、密钥、日志、数据库、依赖目录、构建产物和符号链接。
- 快照文件设为只读；版本信息（branch / HEAD / dirty）由 Cabinet 先采集。
- 专用只读 Agent 默认拒绝全部动作，只放行 `read/glob/grep`，并拒绝外部目录。
- 分析会话用 `--standalone` 私有 server、`--archived`，不挤进正常会话列表。

## 二、1B 的数据与流程

```
收任务 → 文字初判（分类）
      → 开发/运维类 + 项目有目录：自动进入查证队列
      → 只读快照 + 独立 Session 查仓库
      → facts / suggestions / questions / unverified
      → 抽屉显示「仓库已回答 / 建议方案 / 仍需确认 / 运行环境未核实」
      → 生成 Brief 时把事实带进背景，建议不写成验收目标
```

- 触发不再依赖 `dev_gaps`：真实样本初判 `dev_ready=1`、`dev_gaps=[]`，按旧规则永远不会查仓库。
- 需求版本 = 项目 + 目录 + 原文 + 链接 + 附件名；同版本重复触发去重，`force` 才新建一条，旧结果保留。
- 查证状态：`pending / running / done / partial / failed`。失败保留原需求和缺口，不把未知写成已确认。
- Cabinet 重启时，未完成的查证收成 `failed`，避免 `pending` 永远挡住同版本重试。
- Brief 记录 `brief_source`：手改稿不会被后台查证覆盖；自动稿如果比最新查证旧，会带着事实重生成。
- 查证发现新的业务取舍时只进入「仍需确认」，**不会自动把 `dev_ready` 降成 0**。
  这是有意保留用户已确认的开工决定；是否阻断开工需要单独做，不和模型结论绑死。
- 事实必须带 `path`；没有出处的结论放到 `unverified`。建议和待确认分开，避免模型替用户拍板。

### 涉及文件

| 文件 | 作用 |
|---|---|
| `task-inbox/readonly-workspace.mjs` | 干净快照、敏感路径过滤、只读 Agent 配置 |
| `task-inbox/readonly-analysis.mjs` | 只读分析编排、事件落盘 |
| `task-inbox/readonly-poc.mjs` | 手动跑一次只读分析的 CLI |
| `task-inbox/verification.mjs` | 需求版本、提示词、结果解析、查证队列 |
| `task-inbox/opencode-agent.mjs` | `read_only` 参数、`--standalone`、`PWD`、`OPENCODE_CONFIG` |
| `task-inbox/core.mjs` / `storage.mjs` | `verifications` 表、v11 迁移、恢复与查询 |
| `task-inbox/server.mjs` | 自动触发、手动接口、Brief 注入 |
| `task-inbox/board.html` | 抽屉「仓库查证」区、三组展示、轮询 |
| `task-inbox/test-readonly.mjs` | 快照、权限、真实 Agent 负向验收 |
| `task-inbox/test-verification.mjs` | 解析、去重、失败、Brief、自动触发 |
| `tests/e2e/verification.spec.mjs` | 三组展示与进行态 |

## 三、首个真实样本

任务：**优化诺华轮询扫描凌晨通知频率**（项目目录 `~/Projects/work/novartis/nvrp-adm`）。

只读查证得到的核心事实与待确认：

- 计划任务 `NVRP-PROD-Monitor` 每 10 分钟触发，入口 `scripts/install-prod-monitor.ps1:17`。
- 扫描和投递在同一次运行内顺序执行：`src/nvrp/jobs/monitor.py:1497` 在检查末尾无条件 `deliver()`。
- 已有按渠道聚合、pending 台账和 incident 去重：`monitor.py:499-546`、`481-497`。
- 没有任何静默时段/延迟发送配置；`09:00` 只是批次截止口径，不是发送时间。
- 真正需要用户拍板的是：**0–9 点是否只抑制投递、失败/超时是否穿透、扫描频率是否保持不变、07:00 HeadCount 如何并窗**。
- 生产 `monitor.json`、实际计划任务状态、台账和通知量属于运行环境，标为未核实。

这验证了查证的价值：它没有直接给出「少扫几次」的答案，而是把问题改写成了更准确的投递窗口取舍。

## 四、已验证

| 验证 | 结果 |
|---|---|
| `npm test` | 全绿（含 SQLite v11 迁移、查证队列、只读快照） |
| `npm run test:e2e` | 19/19 |
| `CABINET_READONLY_LIVE=1 node task-inbox/test-readonly.mjs` | 59/59；密钥未进入事件流、源仓库无新增文件、无 shell/edit/webfetch、外部路径未成功读取 |
| 真实仓库只读分析 | 643 个文件 / 5.7MB 快照；给出 6 条事实、4 条建议、4 个待确认、6 项未核实 |

## 五、仍然存在的风险

1. **已提交在源码里的密钥**不会被路径过滤发现；当前边界是「不复制敏感路径」，不是内容脱敏。
2. 未跟踪但有意义的文件不会进入快照；需要时只能先提交或显式加入。
3. 非 Git 工作区只复制顶层文件和一层普通目录，深层代码可能漏掉；普通目录里如果是业务数据，也可能被带进快照。项目目录应尽量指向仓库根，而不是整个数据盘。
4. 模型仍可能给出错误行号或把推测写成事实；目前靠 `path` 必填、原文引用和「未核实」分隔来降低风险，还没有逐条人工复核。
5. 每个开发/运维任务自动跑一次只读 Agent，有模型成本；当前队列一次只跑一个。
6. 生产配置、台账和实际通知量不在仓库里，结论必须保留「运行环境未核实」。
7. 同一需求版本的补充讨论目前按结果去重，不走「复用上一条分析 Session」；强制重跑会新建会话。会话复用要等快照生命周期和「工作目录变了怎么办」一起定。

## 六、下一步

按路线图进入 **1B 证据交接**：把查证结果、当前需求和验收条件整理成可追溯的交接材料，再用一个未参与的 Session 验证它能否复述现状、依据和待核实问题。


## 七、2026-12-02 复核补充（待实施）

保留本报告原有本地验收结论；静态复核基线 97ca256 没有重新运行测试。当前只读 PoC 是已验证的特定工具/快照边界，不是 OS 沙箱或全量内容脱敏。当前自动触发仅检查目录与类别，不能宣称已有项目 opt-in。

- CG-01：增加显式授权、目录与模型范围，旧项目默认不自动查证。
- CG-02：需求与实际快照双版本、异步回包失效、Brief 有效依据与手改保护。
- CG-03：核对实际执行终态、文件/行号/引用；保留必要可回查证据，失败不标已验证。
- CG-04：Runtime stop/drain 与恢复核对、取消和在途去重。
- CG-05：阻塞性取舍与非阻塞建议分离，开工依据由用户确认或明确授权。

实施顺序与验收见[1B-0 门禁](2026-12-02-collaboration-delivery.md#3-1b-0查证门禁已存在-poc以下未完成)、[协作架构](../architecture/collaboration-governance.md)、[问题清单](../../task-inbox/ISSUES.md#协作审理前置问题2026-12-02)。本节不追溯宣称历史测试覆盖这些新增门禁。
