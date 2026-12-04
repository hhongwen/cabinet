// summary.mjs —— Turn 结束后的自动摘要
//
// 只依据这一轮的用户输入、结果、错误和当前 TaskContext 写四段：
// 做了什么 / 验证了什么 / 风险与未决 / 下一步。
// 原始 result_text 和事件不动；摘要失败只落 failed，可重试。
//
// 摘要不是验收：Agent 自述「通过」不能直接写成已验证。

import { createBackend } from './backend.mjs';

const SYSTEM = `你是 Cabinet 的一轮工作总结员。只根据给出的这一轮输入、结果、错误和当前共识写摘要。
用中文，按四段输出，不要客套，不要 markdown 代码块：
## 做了什么
## 验证了什么
## 风险与未决
## 下一步

规则：
- 不要把 Agent 自述当成已经验证；没有命令输出/测试结果就写「未验证」。
- 不编造未出现的文件、命令、结论或数字。
- 结果为空或失败时，如实写失败/未知，不要补写成成功。
- 最多 400 字。`;

function clip(text, n) {
  const s = String(text || '').trim();
  return s.length > n ? s.slice(0, n) + '\n[已截断]' : s;
}

export function buildSummaryInput({ turn, task, context }) {
  const lines = ['任务：' + String(task?.title || '')];
  if (task?.project) lines.push('项目：' + task.project);
  if (context?.body) lines.push('当前共识 v' + context.version + '：\n' + clip(context.body, 6000));
  lines.push('这一轮用户输入：\n' + clip(turn?.user_text, 4000));
  const resultText = clip(turn?.result_text, 12000);
  lines.push('这一轮结果：\n' + (resultText || '（空）'));
  if (turn?.error) lines.push('错误：\n' + clip(turn.error, 3000));
  if (turn?.exit_code !== null && turn?.exit_code !== undefined) {
    lines.push('退出码：' + turn.exit_code);
  }
  lines.push('这一轮状态：' + String(turn?.status || ''));
  return lines.join('\n\n');
}

export function createTurnSummarizer(opts = {}) {
  const core = opts.core;
  if (!core) throw new Error('createTurnSummarizer 需要 core');
  const backend = opts.backend || createBackend({
    mode: core.loadSettings().backend,
    model: core.loadSettings().model
  });
  const inFlight = new Map();

  async function run(turnId) {
    const turn = core.getTurn(turnId);
    if (!turn) throw new Error('Turn 不存在: ' + turnId);
    const session = core.getSession(turn.session_id);
    const task = session ? core.getTask(session.task_id) : null;
    const context = task ? core.getTaskContext(task.id) : null;
    core.setTurnSummary(turnId, { state: 'running' });
    try {
      const r = await backend.chat({
        system: SYSTEM,
        text: buildSummaryInput({ turn, task, context })
      });
      const summary = String(r.text || '').trim().slice(0, 20000);
      if (!summary) throw new Error('模型没有返回摘要');
      return core.setTurnSummary(turnId, {
        state: 'done', summary, model: r.model || backend.name || ''
      });
    } catch (e) {
      return core.setTurnSummary(turnId, {
        state: 'failed', error: String(e.message || e).slice(0, 2000)
      });
    }
  }

  function summarize(turnId, options = {}) {
    const turn = core.getTurn(turnId);
    if (!turn) return Promise.reject(new Error('Turn 不存在: ' + turnId));
    if (!options.force && ['done', 'running'].includes(turn.summary_state)) {
      return Promise.resolve(turn);
    }
    if (inFlight.has(turnId)) return inFlight.get(turnId);
    const p = run(turnId).finally(() => inFlight.delete(turnId));
    inFlight.set(turnId, p);
    return p;
  }

  return { summarize, backend };
}
