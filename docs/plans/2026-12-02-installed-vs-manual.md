# 安装版闭环与手工切换对照（2026-12-02）

> 目的：记录「Cabinet 安装包入口跑完一件事务」与「人在终端/聊天窗口间手工切换 OpenCode、Codex」的差异，决定下一批自动化范围。
>
> 边界：本机没有用户手工切换的原始计时；下表把**可观测的 Cabinet 数据**与**手工流程的操作步骤**分开，不把推断写成实测，也不据此宣称 Cabinet 更快。

## 1. Cabinet 安装包入口实测

运行命令：

```bash
CABINET_DESKTOP_EXECUTABLE="/Volumes/Cabinet 0.2.0-arm64/Cabinet.app/Contents/MacOS/Cabinet" \
  node task-inbox/test-desktop-real.mjs
```

入口证据：

```json
{"installed":true,"version":"0.2.0","stale":false}
```

同一隔离事务的结果：

| 项 | 结果 |
|---|---|
| 真实 Agent | OpenCode 开发 → Codex 只读审阅 → 原 OpenCode 修订 → 原 OpenCode 处理决策 |
| 开发外部 Session | `ses_mx5z8q14wdrgrc`，前后不变 |
| review handoff | `ho_mx5z9lgkbrp57`，delivered |
| 回头 handoff | `ho_mx5zb3qegpsn7`，delivered |
| 真实测试 | 41 通过、0 失败，退出码 0 |
| 测试证据 | `art_mx5zbyxnk4yih`，绑定 Diff `art_mx5zbymejzbsf` + sha256 |
| 审理 | `rcase_mx5zbzv6myaht`，closed / approved |
| 人工取舍 | `dec_mx5zc0prn0zfx`，handoff `ho_mx5zc1aqourv0` delivered |
| 中途退出 | 运行中的 Turn 重启后 `unknown`，恢复检测耗时 **677 ms** |
| 继续 | 外部轮结束后新 Turn `turn_mx5zcyr23gijx` completed |
| 总耗时 | 约 **207 秒**（含 25 秒等待外部轮结束） |

产品行为：

- 人工复制/转发：**0 次**
- 必要业务决定：**1 次**（是否保留新增回归测试）
- 最终运行意外人工介入：**0 次**
- 从结果回查证据：测试证据 → Diff id/sha → 审理记录 → 决策/handoff，4 步都能在任务里点开
- 重启后：决策仍显示已确认/已送达，handoff 仍 delivered

## 2. 手工切换流程（实测）

执行：

```bash
npm run test:manual-baseline
```

脚本直接调用 `opencode run --session … -`，把结果 Diff 作为“人工复制”的内容传给
`codex exec -s read-only -`，再把 review 正文作为“人工粘贴”的内容传回原
OpenCode Session，最后手工运行测试。没有经过 Cabinet Runtime。

同一任务的实测结果：

```json
{
  "mode": "manual-cli",
  "totalMs": 135810,
  "devMs": 56189,
  "reviewMs": 53180,
  "reviseMs": 26106,
  "testMs": 106,
  "manualCopies": 2,
  "windowSwitches": 4,
  "necessaryConfirmations": 1,
  "failureRecoveryMs": null,
  "evidenceSteps": 3,
  "testCode": 0,
  "devExternalSession": "ses_manual_mx5zj0y9",
  "changedFiles": ["task-inbox/test-collaboration.mjs"]
}
```

- 手工总耗时约 **135.8 秒**（开发 56.2s、审阅 53.2s、修订 26.1s、测试 0.1s）。这是 **CLI 墙钟**，不含真人输入、窗口切换和阅读时间。
- 跨工具复制/转发 **2 次**、窗口/会话切换 **4 次**、必要确认 **1 次**、证据整理 **3 步**：这些是脚本按操作顺序建模的固定计数，**不是真人行为埋点**；脚本输出里标为 `countsModeled: true`。
- 本轮没有失败，所以 `failureRecoveryMs` 保持 `null`，不把 0 写成恢复成本。

另做了一次手工中断恢复探针：

```bash
node task-inbox/test-manual-failure.mjs
```

```text
MANUAL_FAILURE_KILLED  {"code":143,"detectMs":44}
MANUAL_FAILURE_RESUME  {"code":0,"resumeMs":36529,"totalMs":59530,"text":"继续成功。"}
```

即：杀掉 CLI 客户端后约 **44 ms** 就能发现进程退出，但人工等待外部轮结束并重开同一会话，实际恢复一轮要 **36.5 秒**，总计约 **59.5 秒**。

注意起止点：`44 ms` 是“发现 CLI 进程退出”的延迟，不是“恢复完成”；`36.5 秒` 是“重开同一会话到下一轮完成”。Cabinet 的 `677 ms` 是“重启后观察到 Turn=unknown”的延迟，也不是恢复完成。两者不能放在同一个口径上比较。

## 3. 判断

| 维度 | Cabinet 安装版 | 手工切换 |
|---|---|---|
| 跨工具材料转发 | 固定 Handoff，0 次人工复制 | 至少 2 次复制/粘贴 |
| 原会话连续性 | 外部 Session ID 前后不变 | 取决于人是否记得 resume 原会话 |
| 真实测试进入结案 | 命令/退出码/日志绑定 Diff，规则校验 | 依赖人整理，容易漏退出码或关联旧 Diff |
| 人工决定 | 决策卡保留问题、选项、原 Session 和回执 | 通常散落在聊天记录 |
| 中途退出 | 标 unknown（检测 677 ms），人工核对后继续；不自动重发 | CLI 退出 44 ms 可发现；重开并等外部轮结束约 36.5 s |
| 配置成本 | 需要先建项目/会话/授权 | 几乎零配置，但要手工切换 |
| 总耗时 | 安装版本轮约 207 秒（含决策续办、重启和 25 秒恢复等待） | CLI 基线约 135.8 秒（不含真人输入/切换和中途恢复探针） |

## 4. 结果解读

手工 CLI 这一轮更快（135.8s 对 207s），但两端起止点不同：手工基线不含真人输入/切换、决策续办和恢复探针；安装版包含 25 秒恢复等待、UI 回执刷新和证据绑定。**不能用这组数字宣称 Cabinet 更快**，下一轮应分别记录“无故障闭环”和“故障恢复”两组时间。Cabinet 确定减少的是：

- 跨工具复制/转发从 2 次降到 0 次；
- 原 Session、Handoff 回执、测试命令/退出码/日志和 Diff 绑定都在任务里；
- 中途退出后由 Cabinet 标 unknown，不自动重发，恢复路径可复查。

下一批自动化只接管规则明确的重复动作：**有效开发结果固定送同一只读审阅角色**。自动退回、自动结案继续保留人工确认，直到真实使用中条件稳定。

Paperclip 对照仍阻塞：本机没有可用环境、等价授权和同一事务的操作入口，不能宣称优越性。
