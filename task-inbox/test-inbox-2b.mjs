// test-inbox-2b.mjs —— 2B 全局待决定、去重、接管/暂停/恢复
import { buildDecisionInbox } from './collaboration.mjs';
import { createAgentRunner } from './agent.mjs';
import { createSuite, fakeAdapter, openCore } from './test-helpers.mjs';

const { ok, eq, throws, section, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-2b-');
const task = core.add({ title: '2B 待决定任务', project: 'Cabinet', priority: 'p1' });
core.saveTaskContext(task.id, { body: '目标 A', expectedVersion: 0 });
const session = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
const mk = (q = '选 A 还是 B？') => core.createDecision({
  taskId: task.id, question: q, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], targetSessionId: session.id
});

section('1. 全局待决定与去重');
const [a, b] = [mk(), mk(), mk('另一个问题？')];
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

section('2. 非 pending 不进全局');
const d = mk('可过期问题？');
core.resolveDecision(d.id, { optionId: 'a' });
ok('已 resolved 不在列表', !core.listOpenDecisions().some((x) => x.id === d.id));
const e = mk('补证问题？');
core.transitionDecision(e.id, 'needs_evidence', '缺日志');
ok('needs_evidence 在列表', core.listOpenDecisions().some((x) => x.id === e.id));

section('3. 暂停 / 接管 / 恢复');
eq('默认 active', core.getTask(task.id).runtime_state, 'active');
eq('暂停', core.setTaskRuntimeState(task.id, 'paused', '等我处理').runtime_state, 'paused');
const runner = createAgentRunner({
  core, dataDir: tmp, timeoutMs: 1000,
  adapters: [fakeAdapter({ runTurn() { throw new Error('不该跑'); }, exportSession() { throw new Error('no'); } })]
});
throws('暂停后 Agent 拒绝新消息', () => runner.start({ sessionId: session.id, text: '继续' }), /暂停/);
eq('接管', core.setTaskRuntimeState(task.id, 'taken_over', '人工处理').runtime_state, 'taken_over');
eq('恢复', core.setTaskRuntimeState(task.id, 'active').runtime_state, 'active');
runner.close();

section('4. 审理上报与用量记录');
const p = core.createReviewPolicy({ taskId: task.id, acceptance: '通过', autoClose: false });
const c = core.createReviewCase({ taskId: task.id, policyId: p.id, status: 'waiting_decision' });
const r = core.reportReviewCase(c.id, { reported: true, note: '已上报', usage: { input_tokens: 10 } });
eq('上报标记', r.reported, true);
eq('上报备注', r.report_note, '已上报');
eq('用量记录', r.usage.input_tokens, 10);
eq('待审理任务号匹配任务', core.listOpenReviewCases().find(x => x.id === c.id)?.task_no, task.no);

done(cleanup);
