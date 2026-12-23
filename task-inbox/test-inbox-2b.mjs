// test-inbox-2b.mjs —— 2B 全局待决定、去重、接管/暂停/恢复
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';
import { buildDecisionInbox } from './collaboration.mjs';
import { createAgentRunner } from './agent.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-2b-'));
const core = createCore(tmp); core.init();
const task = core.add({ title: '2B 待决定任务', project: 'Cabinet', priority: 'p1' });
core.saveTaskContext(task.id, { body: '目标 A', expectedVersion: 0 });
const session = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
function mk(q = '选 A 还是 B？') {
  return core.createDecision({
    taskId: task.id, question: q,
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    targetSessionId: session.id
  });
}

console.log('\n=== 1. 全局待决定与去重 ===');
{
  const a = mk();
  const b = mk();
  const c = mk('另一个问题？');
  const open = core.listOpenDecisions();
  eq('打开决策 3 条', open.length, 3);
  const inbox = buildDecisionInbox(open);
  eq('同问题去重成 2 条', inbox.length, 2);
  const dup = inbox.find((x) => x.question === '选 A 还是 B？');
  eq('重复计数', dup.duplicate_count, 2);
  ok('保留来源 ID', dup.source_ids.includes(a.id) && dup.source_ids.includes(b.id));
  eq('下一步可读', dup.next_action, '选择选项并确认');
  eq('任务标题带入', dup.task_title, '2B 待决定任务');
  eq('去重保留后端短任务号', dup.task_no, task.no);
  eq('优先级带入', dup.priority, 'p1');
}

console.log('\n=== 2. 非 pending 不进全局 ===');
{
  const d = mk('可过期问题？');
  core.resolveDecision(d.id, { optionId: 'a' });
  const open = core.listOpenDecisions();
  ok('已 resolved 不在列表', !open.some((x) => x.id === d.id));
  const e = mk('补证问题？');
  core.transitionDecision(e.id, 'needs_evidence', '缺日志');
  ok('needs_evidence 在列表', core.listOpenDecisions().some((x) => x.id === e.id));
}

console.log('\n=== 3. 暂停 / 接管 / 恢复 ===');
{
  eq('默认 active', core.getTask(task.id).runtime_state, 'active');
  eq('暂停', core.setTaskRuntimeState(task.id, 'paused', '等我处理').runtime_state, 'paused');
  let err = null;
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [{
    kind: 'opencode', async available() { return true; },
    async ensureSession() { return { externalSessionId: 'ses_2b', created: true }; },
    async runTurn() { throw new Error('不该跑'); }, async exportSession() { throw new Error('no'); }
  }], timeoutMs: 1000 });
  try { runner.start({ sessionId: session.id, text: '继续' }); } catch (e) { err = e.message; }
  ok('暂停后 Agent 拒绝新消息', /暂停/.test(String(err)), String(err));
  eq('接管', core.setTaskRuntimeState(task.id, 'taken_over', '人工处理').runtime_state, 'taken_over');
  eq('恢复', core.setTaskRuntimeState(task.id, 'active').runtime_state, 'active');
  runner.close();
}

console.log('\n=== 4. 审理上报与用量记录 ===');
{
  const p = core.createReviewPolicy({ taskId: task.id, acceptance: '通过', autoClose: false });
  const c = core.createReviewCase({ taskId: task.id, policyId: p.id, status: 'waiting_decision' });
  const r = core.reportReviewCase(c.id, { reported: true, note: '已上报', usage: { input_tokens: 10 } });
  eq('上报标记', r.reported, true);
  eq('上报备注', r.report_note, '已上报');
  eq('用量记录', r.usage.input_tokens, 10);
  eq('待审理任务号匹配任务', core.listOpenReviewCases().find(x => x.id === c.id)?.task_no, task.no);
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
