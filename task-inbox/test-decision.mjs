// test-decision.mjs —— 1C-2 决策卡生命周期、确定选项与续办
import { buildDecisionMaterial } from './collaboration.mjs';
import { createSuite, openCore, writeFiles } from './test-helpers.mjs';

const { ok, eq, throws, section, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-decision-');
const task = core.add({ title: '决策卡测试', project: 'Cabinet' });
const session = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
core.saveTaskContext(task.id, { body: '目标：选 A 或 B', expectedVersion: 0 });

const AB = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
const mk = (taskId, question, extra = {}) => core.createDecision({ taskId, question, options: AB, ...extra });
const makeDecision = (extra = {}) => core.createDecision({
  taskId: task.id, question: '选 A 还是 B？',
  options: [{ id: 'a', label: 'A', impact: '快' }, { id: 'b', label: 'B', impact: '稳' }],
  evidence: { artifact_ids: ['art1'] }, recommendation: '建议 A',
  targetSessionId: session.id, ...extra
});

section('1. 创建与选项');
{
  const d = makeDecision();
  eq('初始 pending', d.status, 'pending');
  eq('选项数', d.options.length, 2);
  eq('绑定共识版本', d.context_version, 1);
  ok('目标 Session 保留', d.target_session_id === session.id);
  throws('少于两个选项被拒', () => core.createDecision({ taskId: task.id, question: '缺选项', options: [] }), /两个选项/);
}

section('2. 生命周期');
{
  const d = makeDecision();
  for (const [label, action, note, expected] of [
    ['缺证据', 'needs_evidence', '需要日志', 'needs_evidence'],
    ['重开', 'reopen', undefined, 'pending'],
    ['暂缓', 'defer', '等排期', 'deferred'],
    ['再重开', 'reopen', undefined, 'pending'],
    ['取消', 'cancel', '不做了', 'cancelled']
  ]) eq(label, core.transitionDecision(d.id, action, note).status, expected);
  throws('终态不可再开', () => core.transitionDecision(d.id, 'reopen'), /已结束/);
}

section('3. 共识变化使旧卡过期');
{
  const d = makeDecision();
  core.saveTaskContext(task.id, { body: '目标改为 C', expectedVersion: 1 });
  eq('旧决策自动 superseded', core.getDecision(d.id).status, 'superseded');
  ok('过期时间已记录', !!core.getDecision(d.id).superseded_at);
}

section('4. 确认选项与续办材料');
{
  const d = makeDecision();
  const resolved = core.resolveDecision(d.id, { optionId: 'a', note: '按 A 做', handoffId: 'ho_test' });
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

section('5. 确认+共识+待发送原子落盘，目标固定');
{
  const d = makeDecision();
  const other = core.createSession({ taskId: task.id, role: 'review', agent: 'opencode', workingDirectory: tmp });
  throws('不能改用另一个 Session', () => core.confirmDecision(d.id, { optionId: 'a', targetSessionId: other.id }), /原目标 Session/);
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
  throws('共识变化后确认被拒', () => core.confirmDecision(stale.id, { optionId: 'a' }), /依据已变化/);
  eq('旧卡仍是 superseded', core.getDecision(stale.id).status, 'superseded');

  const req = makeDecision({ requirementHash: 'expected-hash' });
  const reqErr = throws('需求变化被拒', () => core.confirmDecision(req.id, { optionId: 'a', requirementHash: 'other-hash' }));
  eq('需求变化错误码', reqErr?.code, 'ECONFLICT');
  eq('需求变化未误确认', core.getDecision(req.id).status, 'pending');
}

section('6. 无 Session 也能建 / 确认决策（只写共识）');
{
  const d = mk(task.id, '没有会话时选哪个？');
  eq('创建时可以不绑会话', d.target_session_id, null);
  const before = core.getTaskContext(task.id).version;
  const r = core.confirmDecision(d.id, { optionId: 'a', note: '只写共识' });
  eq('确认成功', r.decision.status, 'resolved');
  eq('不生成交接记录', r.handoff, null);
  ok('共识推进一版', r.context.version === before + 1);
  ok('共识里记录决定', String(core.getTaskContext(task.id).body).includes('只写共识'));
  eq('不需要后续投递', core.listHandoffs(task.id).length, 1);
  const again = core.confirmDecision(d.id, { optionId: 'b' });
  eq('重复确认幂等', again.decision.selected_option_id, 'a');
  eq('重复确认不再推进共识', again.context.version, r.context.version);
}

section('7. 投递给 plan 会话，role 跟随目标');
{
  const plan = core.createSession({ taskId: task.id, role: 'plan', agent: 'opencode', workingDirectory: tmp });
  const d = mk(task.id, '规划会话怎么推进？', { targetSessionId: plan.id });
  const r = core.confirmDecision(d.id, { optionId: 'a' });
  eq('交接角色是 plan', r.handoff.role, 'plan');
  eq('交接目标正确', r.handoff.target_session_id, plan.id);
  ok('规划会话材料带问题', String(r.handoff.body).includes('规划会话怎么推进'));
}

section('8. 任务结案原子取消开放决策，保留原因历史');
let doneTask = null, resolvedDecision = null, deferredDecision = null;
{
  const t = core.add({ title: '结案取消决策', project: 'Cabinet' });
  const deferred = mk(t.id, '暂缓的取舍？');
  core.transitionDecision(deferred.id, 'defer', '原说明：等排期');
  const needing = mk(t.id, '缺证据的取舍？');
  core.transitionDecision(needing.id, 'needs_evidence', '原说明：缺少日志');
  const pending = mk(t.id, '还在等的取舍？');
  const resolved = mk(t.id, '已经拍板的取舍？');
  core.resolveDecision(resolved.id, { optionId: 'a', note: '已定方案' });

  core.move(t.id, 'done');
  eq('任务已结案', core.getTask(t.id).status, 'done');
  eq('暂缓决策被取消', core.getDecision(deferred.id).status, 'cancelled');
  eq('缺证据决策被取消', core.getDecision(needing.id).status, 'cancelled');
  eq('待决定决策被取消', core.getDecision(pending.id).status, 'cancelled');
  eq('已确认决策保持 resolved', core.getDecision(resolved.id).status, 'resolved');
  const defNote = core.getDecision(deferred.id).decision_note;
  ok('取消原因追加而保留原说明', /原说明：等排期/.test(defNote) && /任务已完成/.test(defNote), defNote);
  ok('缺证据决策也保留原因', /原说明：缺少日志/.test(core.getDecision(needing.id).decision_note));
  ok('全局待决定不再出现已结案任务', !core.listOpenDecisions().some((x) => x.task_id === t.id));
  eq('历史记录仍完整保留', core.listDecisions(t.id, 200).length, 4);
  doneTask = t;
  resolvedDecision = core.getDecision(resolved.id);
  deferredDecision = core.getDecision(deferred.id);
}

section('9. 派生完成同样原子取消父卡决策');
{
  const parent = core.add({ title: '派生父卡', project: 'Cabinet' });
  const childA = core.add({ title: '子卡 A', project: 'Cabinet' });
  const childB = core.add({ title: '子卡 B', project: 'Cabinet' });
  core.linkTasks(childA.id, parent.id, 'parent');
  core.linkTasks(childB.id, parent.id, 'parent');
  const parentDecision = mk(parent.id, '父卡还要拍板吗？');
  const childDecision = mk(childA.id, '子卡自己的取舍？');

  core.move(childA.id, 'done');
  eq('子卡结案', core.getTask(childA.id).status, 'done');
  eq('子卡决策随子卡结案取消', core.getDecision(childDecision.id).status, 'cancelled');
  eq('父卡尚未全完成', core.getTask(parent.id).status, 'todo');
  eq('父卡决策仍待决定', core.getDecision(parentDecision.id).status, 'pending');

  core.move(childB.id, 'done');
  eq('父卡派生完成', core.getTask(parent.id).status, 'done');
  eq('父卡决策随派生完成取消', core.getDecision(parentDecision.id).status, 'cancelled');
  const note = core.getDecision(parentDecision.id).decision_note;
  ok('派生完成原因可追溯', /全部子项已完成/.test(note), note);
}

section('10. done 任务禁止新建 / 确认 / 续办旧决策');
{
  const created = throws('拒绝提示要求重新打开任务', () => mk(doneTask.id, '结案后还能新建吗？'), /重新打开任务/);
  eq('新建被拒错误码', created?.code, 'ETASKDONE');
  const confirmed = throws('确认已确认的旧决策被拒', () => core.confirmDecision(resolvedDecision.id, { optionId: 'a' }));
  eq('确认已确认的旧决策错误码', confirmed?.code, 'ETASKDONE');
  const resolvedAgain = throws('直接确认旧决策被拒', () => core.resolveDecision(resolvedDecision.id, { optionId: 'a' }));
  eq('直接确认旧决策错误码', resolvedAgain?.code, 'ETASKDONE');
  throws('已结束的决策不能借 reopen 复活', () => core.transitionDecision(deferredDecision.id, 'reopen'), /已结束/);
}

section('11. 显式重开任务后才能新建，旧取消记录不复活');
{
  core.move(doneTask.id, 'doing');
  const fresh = mk(doneTask.id, '重开后新的取舍？');
  eq('重开后允许新建', fresh.status, 'pending');
  eq('旧的暂缓决策仍是 cancelled', core.getDecision(deferredDecision.id).status, 'cancelled');
  eq('旧的已确认决策仍是 resolved', core.getDecision(resolvedDecision.id).status, 'resolved');

  core.move(doneTask.id, 'done');
  eq('再次结案取消新决策', core.getDecision(fresh.id).status, 'cancelled');
  eq('再次结案不改写已确认历史', core.getDecision(resolvedDecision.id).status, 'resolved');
}

section('12. 拆分结案取消原卡开放决策');
{
  const source = core.add({ title: '待拆分卡', project: 'Cabinet' });
  const d = mk(source.id, '拆分前还等什么？');
  core.transitionDecision(d.id, 'defer', '拆分前暂缓');
  const r = core.splitTask(source.id, [{ title: '拆分子 1' }, { title: '拆分子 2' }]);
  eq('原卡拆分后 done', r.source.status, 'done');
  eq('拆分结案取消决策', core.getDecision(d.id).status, 'cancelled');
  const note = core.getDecision(d.id).decision_note;
  ok('拆分原因写入决策历史', /拆分/.test(note), note);
}

section('13. 旧库已结案任务不改写历史，重开时清理');
{
  const legacy = core.add({ title: '旧库已结案卡', project: 'Cabinet' });
  const d = mk(legacy.id, '旧库里遗留的取舍？');
  core.conn().run("UPDATE tasks SET status = 'done', done_at = ? WHERE id = ?", [new Date().toISOString(), legacy.id]);
  core.init();
  eq('启动不改写历史', core.getDecision(d.id).status, 'pending');
  ok('不进入待办', !core.listOpenDecisions().some((x) => x.id === d.id));
  core.move(legacy.id, 'doing');
  eq('重开时清理旧决定', core.getDecision(d.id).status, 'cancelled');
}

section('13b. 确认时才选定会话，结案后不能再发出已创建的交接');
{
  const late = core.add({ title: '补选去向', project: 'Cabinet' });
  const s = core.createSession({ taskId: late.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  const d = core.createDecision({ taskId: late.id, question: '怎么继续？', options: ['甲', '乙'] });
  const result = core.confirmDecision(d.id, { optionId: d.options[1].id, targetSessionId: s.id });
  eq('补选会话写入决策', result.decision.target_session_id, s.id);
  eq('补选会话与交接目标一致', result.handoff.target_session_id, s.id);
  core.move(late.id, 'done');
  eq('未发出的决定结案后不能抢占', core.claimHandoff(result.handoff.id), false);
}

section('14. 自定义决定（__custom__）与预设项补充说明');
{
  const customTask = core.add({ title: '自定义口径', project: 'Cabinet' });
  const s = core.createSession({ taskId: customTask.id, role: 'plan', agent: 'opencode', workingDirectory: tmp });
  const d1 = core.createDecision({
    taskId: customTask.id, question: '历史折算规则如何处理？',
    options: [{ id: 'a', label: '全按税前' }, { id: 'b', label: '全按税后' }],
    targetSessionId: s.id
  });
  throws('选其他但未填说明被拒绝', () => core.confirmDecision(d1.id, { optionId: '__custom__', note: '   ' }), /补充说明/);
  eq('拒绝后仍为 pending', core.getDecision(d1.id).status, 'pending');

  const r1 = core.confirmDecision(d1.id, { optionId: '__custom__', note: '2025 年前按原逻辑，2026 年起按财务新表' });
  eq('自定义确认写入 __custom__', r1.decision.selected_option_id, '__custom__');
  eq('自定义内容落 decision_note', r1.decision.decision_note, '2025 年前按原逻辑，2026 年起按财务新表');
  ok('自定义内容进入共识', r1.context.body.includes('- 选择：2025 年前按原逻辑，2026 年起按财务新表'));
  ok('交接材料包含自定义方案与依据', r1.handoff.body.includes('其他（自行说明）') && r1.handoff.body.includes('2025 年前按原逻辑，2026 年起按财务新表'));

  const d2 = core.createDecision({ taskId: customTask.id, question: '导出文件名格式？', options: [{ id: 'a', label: '按月' }, { id: 'b', label: '按季度' }] });
  const r2 = core.confirmDecision(d2.id, { optionId: 'a', note: '附带渠道编码后缀' });
  eq('预设项补充说明落库', r2.decision.decision_note, '附带渠道编码后缀');
  ok('预设项与补充说明均写入共识', r2.context.body.includes('- 选择：按月') && r2.context.body.includes('- 依据：附带渠道编码后缀'));

  const batchTask = core.add({ title: '同轮自定义批量确认', project: 'Cabinet' });
  const ctx = core.saveTaskContext(batchTask.id, { body: '初始需求', source: 'test' });
  writeFiles(tmp, { 'artifacts/plan_review_custom.json': '{}' });
  const reviewArt = core.addArtifact({
    taskId: batchTask.id, sourceKind: 'turn', sourceId: 'turn_rev_custom', kind: 'plan_review',
    path: 'artifacts/plan_review_custom.json', mediaType: 'application/json',
    meta: { state: 'needs_decision', context_version: ctx.version, requirement_hash: 'h_custom' }
  });
  const b1 = core.createDecision({ taskId: batchTask.id, question: '问题一', options: [{ id: 'a', label: '方案一' }, { id: 'b', label: '备选一' }], evidence: { plan_review_artifact_id: reviewArt.id }, requirementHash: 'h_custom' });
  const b2 = core.createDecision({ taskId: batchTask.id, question: '问题二', options: [{ id: 'a', label: '方案二' }, { id: 'b', label: '备选二' }], evidence: { plan_review_artifact_id: reviewArt.id }, requirementHash: 'h_custom' });

  throws('批量确认选其他未填说明被拒绝', () => core.confirmPlanChoices(batchTask.id, reviewArt.id, [
    { id: b1.id, optionId: 'a', note: '优先兼容老数据' },
    { id: b2.id, optionId: '__custom__', note: '' }
  ]), /自定义说明/);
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

done(cleanup);
