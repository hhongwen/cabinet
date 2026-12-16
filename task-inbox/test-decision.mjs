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

console.log('\n=== 8. 任务结案原子取消开放决策，保留原因历史 ===');
let doneTask = null;
let resolvedDecision = null;
let deferredDecision = null;
{
  const t = core.add({ title: '结案取消决策', project: 'Cabinet' });
  const deferred = core.createDecision({
    taskId: t.id, question: '暂缓的取舍？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  core.transitionDecision(deferred.id, 'defer', '原说明：等排期');
  const needing = core.createDecision({
    taskId: t.id, question: '缺证据的取舍？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  core.transitionDecision(needing.id, 'needs_evidence', '原说明：缺少日志');
  const pending = core.createDecision({
    taskId: t.id, question: '还在等的取舍？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  const resolved = core.createDecision({
    taskId: t.id, question: '已经拍板的取舍？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  core.resolveDecision(resolved.id, { optionId: 'a', note: '已定方案' });

  core.move(t.id, 'done');
  eq('任务已结案', core.getTask(t.id).status, 'done');
  eq('暂缓决策被取消', core.getDecision(deferred.id).status, 'cancelled');
  eq('缺证据决策被取消', core.getDecision(needing.id).status, 'cancelled');
  eq('待决定决策被取消', core.getDecision(pending.id).status, 'cancelled');
  eq('已确认决策保持 resolved', core.getDecision(resolved.id).status, 'resolved');
  ok('取消原因追加而保留原说明',
    /原说明：等排期/.test(core.getDecision(deferred.id).decision_note)
    && /任务已完成/.test(core.getDecision(deferred.id).decision_note),
    core.getDecision(deferred.id).decision_note);
  ok('缺证据决策也保留原因',
    /原说明：缺少日志/.test(core.getDecision(needing.id).decision_note));
  ok('全局待决定不再出现已结案任务',
    !core.listOpenDecisions().some((x) => x.task_id === t.id));
  eq('历史记录仍完整保留', core.listDecisions(t.id, 200).length, 4);
  doneTask = t;
  resolvedDecision = core.getDecision(resolved.id);
  deferredDecision = core.getDecision(deferred.id);
}

console.log('\n=== 9. 派生完成同样原子取消父卡决策 ===');
{
  const parent = core.add({ title: '派生父卡', project: 'Cabinet' });
  const childA = core.add({ title: '子卡 A', project: 'Cabinet' });
  const childB = core.add({ title: '子卡 B', project: 'Cabinet' });
  core.linkTasks(childA.id, parent.id, 'parent');
  core.linkTasks(childB.id, parent.id, 'parent');
  const parentDecision = core.createDecision({
    taskId: parent.id, question: '父卡还要拍板吗？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  const childDecision = core.createDecision({
    taskId: childA.id, question: '子卡自己的取舍？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });

  core.move(childA.id, 'done');
  eq('子卡结案', core.getTask(childA.id).status, 'done');
  eq('子卡决策随子卡结案取消', core.getDecision(childDecision.id).status, 'cancelled');
  eq('父卡尚未全完成', core.getTask(parent.id).status, 'todo');
  eq('父卡决策仍待决定', core.getDecision(parentDecision.id).status, 'pending');

  core.move(childB.id, 'done');
  eq('父卡派生完成', core.getTask(parent.id).status, 'done');
  eq('父卡决策随派生完成取消', core.getDecision(parentDecision.id).status, 'cancelled');
  ok('派生完成原因可追溯',
    /全部子项已完成/.test(core.getDecision(parentDecision.id).decision_note),
    core.getDecision(parentDecision.id).decision_note);
}

console.log('\n=== 10. done 任务禁止新建 / 确认 / 续办旧决策 ===');
{
  let created = null;
  try {
    core.createDecision({
      taskId: doneTask.id, question: '结案后还能新建吗？',
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
    });
  } catch (e) { created = e; }
  eq('新建被拒错误码', created && created.code, 'ETASKDONE');
  ok('拒绝提示要求重新打开任务', /重新打开任务/.test(String(created && created.message)));

  let confirmed = null;
  try { core.confirmDecision(resolvedDecision.id, { optionId: 'a' }); } catch (e) { confirmed = e; }
  eq('确认已确认的旧决策也被拒', confirmed && confirmed.code, 'ETASKDONE');

  let resolvedAgain = null;
  try { core.resolveDecision(resolvedDecision.id, { optionId: 'a' }); } catch (e) { resolvedAgain = e; }
  eq('直接确认旧决策被拒', resolvedAgain && resolvedAgain.code, 'ETASKDONE');

  let reopened = null;
  try { core.transitionDecision(deferredDecision.id, 'reopen'); } catch (e) { reopened = e; }
  ok('已结束的决策不能借 reopen 复活', /已结束/.test(String(reopened && reopened.message)));
}

console.log('\n=== 11. 显式重开任务后才能新建，旧取消记录不复活 ===');
{
  core.move(doneTask.id, 'doing');
  const fresh = core.createDecision({
    taskId: doneTask.id, question: '重开后新的取舍？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  eq('重开后允许新建', fresh.status, 'pending');
  eq('旧的暂缓决策仍是 cancelled', core.getDecision(deferredDecision.id).status, 'cancelled');
  eq('旧的已确认决策仍是 resolved', core.getDecision(resolvedDecision.id).status, 'resolved');

  core.move(doneTask.id, 'done');
  eq('再次结案取消新决策', core.getDecision(fresh.id).status, 'cancelled');
  eq('再次结案不改写已确认历史',
    core.getDecision(resolvedDecision.id).status, 'resolved');
}

console.log('\n=== 12. 拆分结案取消原卡开放决策 ===');
{
  const source = core.add({ title: '待拆分卡', project: 'Cabinet' });
  const d = core.createDecision({
    taskId: source.id, question: '拆分前还等什么？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  core.transitionDecision(d.id, 'defer', '拆分前暂缓');
  const r = core.splitTask(source.id, [{ title: '拆分子 1' }, { title: '拆分子 2' }]);
  eq('原卡拆分后 done', r.source.status, 'done');
  eq('拆分结案取消决策', core.getDecision(d.id).status, 'cancelled');
  ok('拆分原因写入决策历史',
    /拆分/.test(core.getDecision(d.id).decision_note),
    core.getDecision(d.id).decision_note);
}

console.log('\n=== 13. 旧库已结案任务不改写历史，重开时清理 ===');
{
  const legacy = core.add({ title: '旧库已结案卡', project: 'Cabinet' });
  const d = core.createDecision({
    taskId: legacy.id, question: '旧库里遗留的取舍？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  // 模拟升级前直接写成 done、没有走取消逻辑的旧数据。
  core.conn().run(
    "UPDATE tasks SET status = 'done', done_at = ? WHERE id = ?",
    [new Date().toISOString(), legacy.id]
  );
  core.init();
  eq('启动不改写历史', core.getDecision(d.id).status, 'pending');
  ok('不进入待办', !core.listOpenDecisions().some(x => x.id === d.id));
  core.move(legacy.id, 'doing');
  eq('重开时清理旧决定', core.getDecision(d.id).status, 'cancelled');
}

console.log('确认时才选定会话，结案后不能再发出已创建的交接');
{
  const late = core.add({title:'补选去向',project:'Cabinet'});
  const session = core.createSession({taskId:late.id,role:'dev',agent:'opencode',workingDirectory:tmp});
  const d = core.createDecision({taskId:late.id,question:'怎么继续？',options:['甲','乙']});
  const result = core.confirmDecision(d.id,{optionId:d.options[1].id,targetSessionId:session.id});
  eq('补选会话写入决策',result.decision.target_session_id,session.id);
  eq('补选会话与交接目标一致',result.handoff.target_session_id,session.id);
  core.move(late.id,'done');
  eq('未发出的决定结案后不能抢占',core.claimHandoff(result.handoff.id),false);
}

console.log('\n=== 14. 自定义决定（__custom__）与预设项补充说明 ===');
{
  const customTask = core.add({ title: '自定义口径', project: 'Cabinet' });
  const session = core.createSession({ taskId: customTask.id, role: 'plan', agent: 'opencode', workingDirectory: tmp });
  const d1 = core.createDecision({
    taskId: customTask.id, question: '历史折算规则如何处理？',
    options: [{ id: 'a', label: '全按税前' }, { id: 'b', label: '全按税后' }],
    targetSessionId: session.id
  });
  let emptyCustomErr = null;
  try { core.confirmDecision(d1.id, { optionId: '__custom__', note: '   ' }); } catch (e) { emptyCustomErr = e; }
  ok('选其他但未填说明被拒绝', !!emptyCustomErr && /补充说明/.test(emptyCustomErr.message));
  eq('拒绝后仍为 pending', core.getDecision(d1.id).status, 'pending');

  const r1 = core.confirmDecision(d1.id, { optionId: '__custom__', note: '2025 年前按原逻辑，2026 年起按财务新表' });
  eq('自定义确认写入 __custom__', r1.decision.selected_option_id, '__custom__');
  eq('自定义内容落 decision_note', r1.decision.decision_note, '2025 年前按原逻辑，2026 年起按财务新表');
  ok('自定义内容进入共识', r1.context.body.includes('- 选择：2025 年前按原逻辑，2026 年起按财务新表'));
  ok('交接材料包含自定义方案与依据',
    r1.handoff.body.includes('其他（自行说明）') && r1.handoff.body.includes('2025 年前按原逻辑，2026 年起按财务新表'));

  const d2 = core.createDecision({
    taskId: customTask.id, question: '导出文件名格式？',
    options: [{ id: 'a', label: '按月' }, { id: 'b', label: '按季度' }]
  });
  const r2 = core.confirmDecision(d2.id, { optionId: 'a', note: '附带渠道编码后缀' });
  eq('预设项补充说明落库', r2.decision.decision_note, '附带渠道编码后缀');
  ok('预设项与补充说明均写入共识',
    r2.context.body.includes('- 选择：按月') && r2.context.body.includes('- 依据：附带渠道编码后缀'));

  // 同轮多项集中确认：支持预设+补充 与 自定义混用
  const batchTask = core.add({ title: '同轮自定义批量确认', project: 'Cabinet' });
  const ctx = core.saveTaskContext(batchTask.id, { body: '初始需求', source: 'test' });
  const reviewArt = core.addArtifact({
    taskId: batchTask.id, sourceKind: 'turn', sourceId: 'turn_rev_custom', kind: 'plan_review',
    path: (() => {
      const rel = 'artifacts/plan_review_custom.json';
      fs.mkdirSync(path.join(tmp, 'artifacts'), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), '{}');
      return rel;
    })(),
    mediaType: 'application/json',
    meta: { state: 'needs_decision', context_version: ctx.version, requirement_hash: 'h_custom' }
  });
  const b1 = core.createDecision({
    taskId: batchTask.id, question: '问题一', options: [{ id: 'a', label: '方案一' }, { id: 'b', label: '备选一' }],
    evidence: { plan_review_artifact_id: reviewArt.id }, requirementHash: 'h_custom'
  });
  const b2 = core.createDecision({
    taskId: batchTask.id, question: '问题二', options: [{ id: 'a', label: '方案二' }, { id: 'b', label: '备选二' }],
    evidence: { plan_review_artifact_id: reviewArt.id }, requirementHash: 'h_custom'
  });
  let batchEmptyErr = null;
  try {
    core.confirmPlanChoices(batchTask.id, reviewArt.id, [
      { id: b1.id, optionId: 'a', note: '优先兼容老数据' },
      { id: b2.id, optionId: '__custom__', note: '' }
    ]);
  } catch (e) { batchEmptyErr = e; }
  ok('批量确认选其他未填说明被拒绝', !!batchEmptyErr && /自定义说明/.test(batchEmptyErr.message));
  eq('批量失败整事务回滚', core.getDecision(b1.id).status, 'pending');

  const batchCtx = core.confirmPlanChoices(batchTask.id, reviewArt.id, [
    { id: b1.id, optionId: 'a', note: '优先兼容老数据' },
    { id: b2.id, optionId: '__custom__', note: '按客户主数据口径单独汇总' }
  ]);
  ok('批量确认写入预设补充说明', batchCtx.body.includes('- 问题一：方案一（补充：优先兼容老数据）'));
  ok('批量确认写入自定义决定', batchCtx.body.includes('- 问题二：按客户主数据口径单独汇总'));
  eq('批量确认保存 b1 note', core.getDecision(b1.id).decision_note, '优先兼容老数据');
  eq('批量确认保存 b2 custom', core.getDecision(b2.id).selected_option_id, '__custom__');
  eq('批量确认保存 b2 note', core.getDecision(b2.id).decision_note, '按客户主数据口径单独汇总');
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
