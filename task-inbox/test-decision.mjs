// test-decision.mjs —— 1C-2 决策卡生命周期、确定选项与续办
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';
import { buildDecisionMaterial } from './collaboration.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-decision-'));
const core = createCore(tmp); core.init();
const task = core.add({ title: '决策卡测试', project: 'Cabinet' });
const session = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
core.saveTaskContext(task.id, { body: '目标：选 A 或 B', expectedVersion: 0 });

function makeDecision(extra = {}) {
  return core.createDecision({
    taskId: task.id, question: '选 A 还是 B？',
    options: [{ id: 'a', label: 'A', impact: '快' }, { id: 'b', label: 'B', impact: '稳' }],
    evidence: { artifact_ids: ['art1'] }, recommendation: '建议 A',
    targetSessionId: session.id, ...extra
  });
}

console.log('\n=== 1. 创建与选项 ===');
{
  const d = makeDecision();
  eq('初始 pending', d.status, 'pending');
  eq('选项数', d.options.length, 2);
  eq('绑定共识版本', d.context_version, 1);
  ok('目标 Session 保留', d.target_session_id === session.id);
  let bad = null;
  try { core.createDecision({ taskId: task.id, question: '缺选项', options: [] }); } catch (e) { bad = e.message; }
  ok('少于两个选项被拒', /两个选项/.test(String(bad)));
}

console.log('\n=== 2. 生命周期 ===');
{
  const d = makeDecision();
  eq('缺证据', core.transitionDecision(d.id, 'needs_evidence', '需要日志').status, 'needs_evidence');
  eq('重开', core.transitionDecision(d.id, 'reopen').status, 'pending');
  eq('暂缓', core.transitionDecision(d.id, 'defer', '等排期').status, 'deferred');
  eq('再重开', core.transitionDecision(d.id, 'reopen').status, 'pending');
  eq('取消', core.transitionDecision(d.id, 'cancel', '不做了').status, 'cancelled');
  let terminal = null;
  try { core.transitionDecision(d.id, 'reopen'); } catch (e) { terminal = e.message; }
  ok('终态不可再开', /已结束/.test(String(terminal)));
}

console.log('\n=== 3. 共识变化使旧卡过期 ===');
{
  const d = makeDecision();
  core.saveTaskContext(task.id, { body: '目标改为 C', expectedVersion: 1 });
  eq('旧决策自动 superseded', core.getDecision(d.id).status, 'superseded');
  ok('过期时间已记录', !!core.getDecision(d.id).superseded_at);
}

console.log('\n=== 4. 确认选项与续办材料 ===');
{
  const d = makeDecision();
  const resolved = core.resolveDecision(d.id, {
    optionId: 'a', note: '按 A 做', handoffId: 'ho_test'
  });
  eq('确认后 resolved', resolved.status, 'resolved');
  eq('选择 A', resolved.selected_option_id, 'a');
  eq('关联 Handoff', resolved.handoff_id, 'ho_test');
  ok('确认时间已填', !!resolved.decided_at);
  eq('重复确认幂等', core.resolveDecision(d.id, { optionId: 'b' }).selected_option_id, 'a');
  const material = buildDecisionMaterial({ task, decision: resolved });
  ok('续办材料带问题', material.body.includes('选 A 还是 B'));
  ok('续办材料带选择', material.body.includes('A'));
  ok('续办材料带依据', material.body.includes('按 A 做'));
  ok('材料 hash 稳定', material.hash === buildDecisionMaterial({ task, decision: resolved }).hash);
}

console.log('\n=== 5. 确认+共识+待发送原子落盘，目标固定 ===');
{
  const d = makeDecision();
  const other = core.createSession({ taskId: task.id, role: 'review', agent: 'opencode', workingDirectory: tmp });
  let err = null;
  try { core.confirmDecision(d.id, { optionId: 'a', targetSessionId: other.id }); } catch (e) { err = e.message; }
  ok('不能改用另一个 Session', /原目标 Session/.test(String(err)), String(err));
  eq('被拒后决策仍 pending', core.getDecision(d.id).status, 'pending');
  eq('被拒后共识未推进', core.getTaskContext(task.id).version, 2);
  eq('被拒后没有交接记录', core.listHandoffs(task.id).length, 0);

  const r = core.confirmDecision(d.id, { optionId: 'a', note: '按 A 做' });
  eq('原子确认后 resolved', r.decision.status, 'resolved');
  eq('共识只推进一次', r.context.version, 3);
  eq('待发送记录绑定目标', r.handoff.target_session_id, session.id);
  eq('待发送记录为 created', r.handoff.status, 'created');
  ok('待发送记录带材料', String(r.handoff.body).includes('选 A 还是 B'));
  eq('决策关联交接', r.decision.handoff_id, r.handoff.id);

  const again = core.confirmDecision(d.id, { optionId: 'b' });
  eq('重复确认幂等', again.handoff.id, r.handoff.id);
  eq('重复确认不再推进共识', core.getTaskContext(task.id).version, 3);
  eq('重复确认选 A', again.decision.selected_option_id, 'a');
  eq('同一任务没有重复交接', core.listHandoffs(task.id).length, 1);

  const stale = makeDecision();
  core.saveTaskContext(task.id, { body: '目标改为 D', expectedVersion: 3 });
  let staleErr = null;
  try { core.confirmDecision(stale.id, { optionId: 'a' }); } catch (e) { staleErr = e.message; }
  ok('共识变化后确认被拒', /依据已变化/.test(String(staleErr)), String(staleErr));
  eq('旧卡仍是 superseded', core.getDecision(stale.id).status, 'superseded');

  const req = makeDecision({ requirementHash: 'expected-hash' });
  let reqErr = null;
  try {
    core.confirmDecision(req.id, { optionId: 'a', requirementHash: 'other-hash' });
  } catch (e) { reqErr = e; }
  eq('需求变化错误码', reqErr && reqErr.code, 'ECONFLICT');
  eq('需求变化未误确认', core.getDecision(req.id).status, 'pending');
}

console.log('\n=== 6. 无 Session 也能建 / 确认决策（只写共识） ===');
{
  const d = core.createDecision({
    taskId: task.id, question: '没有会话时选哪个？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  eq('创建时可以不绑会话', d.target_session_id, null);
  const before = core.getTaskContext(task.id).version;
  const r = core.confirmDecision(d.id, { optionId: 'a', note: '只写共识' });
  eq('确认成功', r.decision.status, 'resolved');
  eq('不生成交接记录', r.handoff, null);
  ok('共识推进一版', r.context.version === before + 1);
  ok('共识里记录决定', String(core.getTaskContext(task.id).body).includes('只写共识'));
  eq('不需要后续投递', core.listHandoffs(task.id).length, 1);   // 只有第 5 节那条
  const again = core.confirmDecision(d.id, { optionId: 'b' });
  eq('重复确认幂等', again.decision.selected_option_id, 'a');
  eq('重复确认不再推进共识', again.context.version, r.context.version);
}

console.log('\n=== 7. 投递给 plan 会话，role 跟随目标 ===');
{
  const plan = core.createSession({ taskId: task.id, role: 'plan', agent: 'opencode', workingDirectory: tmp });
  const d = core.createDecision({
    taskId: task.id, question: '规划会话怎么推进？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    targetSessionId: plan.id
  });
  const r = core.confirmDecision(d.id, { optionId: 'a' });
  eq('交接角色是 plan', r.handoff.role, 'plan');
  eq('交接目标正确', r.handoff.target_session_id, plan.id);
  ok('规划会话材料带问题', String(r.handoff.body).includes('规划会话怎么推进'));
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
