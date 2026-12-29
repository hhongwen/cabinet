// test-review.mjs —— 2A 确定性规则、自主结案与人工决策
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { evaluateReview, startReview, decideReview, setReviewAcceptance } from './review.mjs';
import { createSuite, openCore, writeFiles } from './test-helpers.mjs';

const { ok, eq, throws, section, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-review-');
writeFiles(tmp, { 'artifacts/a.diff': 'diff --git a/a b/a\n', 'artifacts/test.log': 'test passed\n' });

function addEvidence(taskId) {
  const diff = core.addArtifact({
    taskId, sourceKind: 'task', kind: 'diff',
    path: 'artifacts/a.diff', checkState: 'checked', meta: { source: 'test' }
  });
  core.addArtifact({
    taskId, sourceKind: 'task', kind: 'test',
    path: 'artifacts/test.log', checkState: 'checked',
    meta: { command: 'node test.js', exitCode: 0, diff_id: diff.id, diff_sha256: diff.sha256 }
  });
  return diff;
}

function taskWithEvidence(title) {
  const t = core.add({ title, project: 'Cabinet', brief: '把 A 改为 B' });
  core.saveTaskContext(t.id, { body: '目标：把 A 改为 B', expectedVersion: 0 });
  addEvidence(t.id);
  return t;
}

const policy = (t, opts = {}) => core.createReviewPolicy({
  taskId: t.id, acceptance: '测试通过且 diff 符合目标',
  autoClose: opts.autoClose === true, maxRounds: opts.maxRounds || 2
});

section('1. 确定性规则自主结案');
{
  const t = taskWithEvidence('自主结案');
  policy(t, { autoClose: true });
  const r = startReview(core, t.id);
  eq('逐项验收前等待确认', r.review.status, 'waiting_decision');
  const closed = setReviewAcceptance(core, r.review.id, { itemId: 'a1', mode: 'manual' });
  eq('自动结案', closed.status, 'closed');
  eq('自动结案推进看板', core.getTask(t.id).status, 'done');
  eq('决定 approved', closed.decision, 'approved');
  eq('验收固定', r.review.acceptance.includes('测试通过'), true);
  ok('证据 id 记录', r.review.evidence_ids.length >= 2);
}

section('2. 规则通过但需人工确认');
{
  const t = taskWithEvidence('人工确认');
  policy(t, { autoClose: false });
  const r = startReview(core, t.id);
  eq('进入待人工', r.review.status, 'waiting_decision');
  setReviewAcceptance(core, r.review.id, { itemId: 'a1', mode: 'manual' });
  const approved = decideReview(core, r.review.id, { decision: 'approve', note: '我确认' });
  eq('人工通过推进看板', core.getTask(t.id).status, 'done');
  eq('人工通过后 closed', approved.status, 'closed');
  eq('决定 approved', approved.decision, 'approved');
}

section('3. 缺证据/缺验收需人工');
{
  const t = core.add({ title: '缺证据', project: 'Cabinet' });
  core.saveTaskContext(t.id, { body: '目标', expectedVersion: 0 });
  policy(t);
  const r = startReview(core, t.id);
  eq('缺证据不自动通过', r.review.status, 'waiting_decision');
  ok('检查指出缺少 Diff', /Diff/.test(JSON.stringify(r.review.checks)));
  const need = decideReview(core, r.review.id, { decision: 'needs_evidence', note: '补 diff' });
  eq('退回补证', need.status, 'waiting_decision');
  eq('决定 needs_evidence', need.decision, 'needs_evidence');
}

section('3b. 旧证据 / 失败日志不能自动结案');
{
  const t = taskWithEvidence('旧证据');
  await delay(20);
  core.saveTaskContext(t.id, { body: '目标 A→B（v2）', expectedVersion: 1 });
  policy(t, { autoClose: true });
  const stale = startReview(core, t.id);
  eq('旧证据不自动结案', stale.review.status, 'waiting_decision');
  ok('检查指出当前 Diff', /当前版本/.test(JSON.stringify(stale.review.checks)));

  const tOld = taskWithEvidence('旧变更测试');
  policy(tOld, { autoClose: true });
  writeFiles(tmp, { 'artifacts/new.diff': 'diff --git a/a b/a\n+new\n' });
  core.addArtifact({ taskId: tOld.id, sourceKind: 'task', kind: 'diff', path: 'artifacts/new.diff', checkState: 'checked', meta: { source: 'test' } });
  const oldChange = startReview(core, tOld.id);
  eq('测试绑定旧变更不自动结案', oldChange.review.status, 'waiting_decision');
  ok('检查指出测试证据', /Diff/.test(JSON.stringify(oldChange.review.checks)));

  const t2 = taskWithEvidence('失败日志');
  await delay(20);
  core.saveTaskContext(t2.id, { body: '目标 A→B', expectedVersion: 1 });
  writeFiles(tmp, { 'artifacts/fail.log': 'FAIL exit code 1\n' });
  core.addArtifact({ taskId: t2.id, sourceKind: 'task', kind: 'test', path: 'artifacts/fail.log', checkState: 'checked', meta: { command: 'node test.js', exitCode: 1 } });
  policy(t2, { autoClose: true });
  const failed = startReview(core, t2.id);
  eq('失败日志不自动结案', failed.review.status, 'waiting_decision');
  ok('检查指出测试退出码', /exitCode=0/.test(JSON.stringify(failed.review.checks)));
}

section('3c. 人工确认前重核授权/版本');
{
  const t = taskWithEvidence('人工撤权');
  const p = policy(t);
  const r = startReview(core, t.id);
  eq('先等待人工', r.review.status, 'waiting_decision');
  core.revokeReviewPolicy(p.id);
  throws('撤权后人工通过被拒', () => decideReview(core, r.review.id, { decision: 'approve' }), /撤销/);
  eq('案例收成 blocked', core.getReviewCase(r.review.id).status, 'blocked');

  const t2 = taskWithEvidence('人工版本变化');
  policy(t2);
  const r2 = startReview(core, t2.id);
  await delay(10);
  core.saveTaskContext(t2.id, { body: '新共识', expectedVersion: 1 });
  throws('版本变化后人工通过被拒', () => decideReview(core, r2.review.id, { decision: 'approve' }), /依据已变化/);
  eq('案例收成 superseded', core.getReviewCase(r2.review.id).status, 'superseded');
}

section('3d. 人工结案前复核当前证据/需求');
{
  const t = taskWithEvidence('结案证据消失');
  policy(t);
  const r = startReview(core, t.id);
  core.deleteArtifact(core.listArtifacts(t.id, 200).find((a) => a.kind === 'diff').id);
  throws('证据消失后拒绝结案', () => decideReview(core, r.review.id, { decision: 'approve' }), /复核未通过/);
  const saved = core.getReviewCase(r.review.id);
  eq('案例退回待决定', saved.status, 'waiting_decision');
  ok('原因指出证据', /证据/.test(saved.reason), saved.reason);

  const t2 = taskWithEvidence('结案需求变化');
  policy(t2);
  const r2 = startReview(core, t2.id);
  core.patch(t2.id, { payload: { ...core.getTask(t2.id).payload, text: '需求已换成另一件事' } });
  throws('需求变化后拒绝结案', () => decideReview(core, r2.review.id, { decision: 'approve' }), /需求版本已变化/);
  eq('旧案例标 superseded', core.getReviewCase(r2.review.id).status, 'superseded');
}

section('4. 授权撤销');
{
  const t = taskWithEvidence('撤销授权');
  core.revokeReviewPolicy(policy(t, { autoClose: true }).id);
  const r = startReview(core, t.id);
  eq('撤销后 blocked', r.review.status, 'blocked');
  ok('原因可读', /撤销/.test(r.review.reason));
}

section('5. 缺共识版本');
{
  const t = core.add({ title: '缺共识', project: 'Cabinet' });
  addEvidence(t.id);
  policy(t, { autoClose: true });
  const r = startReview(core, t.id);
  eq('缺共识不自动通过', r.review.status, 'waiting_decision');
  ok('检查指出版本', JSON.stringify(r.review.checks).includes('共识'));
}

section('6. 预算/轮数');
{
  const t = taskWithEvidence('预算');
  const auth = policy(t, { autoClose: true, maxRounds: 1 });
  core.createReviewCase({ taskId: t.id, policyId: auth.id, status: 'waiting_decision', rounds: 1 });
  const r = startReview(core, t.id);
  eq('超轮数不自动通过', r.review.status, 'waiting_decision');
  ok('检查指出轮数', JSON.stringify(r.review.checks).includes('最大审理轮数'));
}

section('7. 看板完成与人工豁免');
{
  const t = taskWithEvidence('需要豁免');
  policy(t);
  const cases = [startReview(core, t.id).review, startReview(core, t.id).review];
  const blocked = throws('未审理直接完成被拦截', () => core.move(t.id, 'done'));
  eq('拦截错误码 EREVIEW', blocked?.code, 'EREVIEW');
  eq('没有改变原看板状态', core.getTask(t.id).status, t.status);
  core.move(t.id, 'done', '项目以人工现场验证结案');
  eq('豁免后任务完成', core.getTask(t.id).status, 'done');
  for (const r of cases) {
    const saved = core.getReviewCase(r.id);
    eq('豁免不等于审理通过', saved.decision, 'waived');
    eq('保留豁免理由', saved.reason, '项目以人工现场验证结案');
  }

  const dep = core.add({ title: '前置任务', project: t.project });
  const dependent = taskWithEvidence('有前置的任务');
  core.linkTasks(dependent.id, dep.id, 'depends_on');
  policy(dependent, { autoClose: true });
  const pending = startReview(core, dependent.id).review;
  eq('前置未完不能自动结案', pending.status, 'waiting_decision');
  ok('不能绕过前置', /前置/.test(pending.reason));
  core.move(dep.id, 'done');
  setReviewAcceptance(core, pending.id, { itemId: 'a1', mode: 'manual' });
  eq('前置完成后通过审理', core.getTask(dependent.id).status, 'done');

  const parent = taskWithEvidence('要审理的父卡');
  const kid = core.add({ title: '子卡', project: parent.project });
  core.linkTasks(kid.id, parent.id, 'parent');
  policy(parent);
  const parentReview = startReview(core, parent.id).review;
  ok('父卡等待子项', /子项/.test(parentReview.reason));
  core.move(kid.id, 'done');
  eq('父卡所有子项完成后仍等审理', core.getTask(parent.id).status, 'doing');
  setReviewAcceptance(core, parentReview.id, { itemId: 'a1', mode: 'manual' });
  decideReview(core, parentReview.id, { decision: 'approve' });
  eq('父卡通过审理后完成', core.getTask(parent.id).status, 'done');
}

section('8. 逐项验收');
{
  const t = taskWithEvidence('逐项验收');
  const other = taskWithEvidence('不同任务的证据');
  core.createReviewPolicy({ taskId: t.id, acceptanceItems: ['人工检查结果', '证据覆盖改动'], autoClose: false });
  const r = startReview(core, t.id).review;
  setReviewAcceptance(core, r.id, { itemId: 'a1', mode: 'manual' });
  throws('只确认一项不能结案', () => decideReview(core, r.id, { decision: 'approve' }), /证据覆盖改动/);
  const [foreign] = core.listArtifacts(other.id, { kind: 'diff' });
  throws('验收证据必须属于当前任务', () => setReviewAcceptance(core, r.id, { itemId: 'a2', mode: 'evidence', artifactId: foreign.id }), /本任务/);
  const [diff] = core.listArtifacts(t.id, { kind: 'diff' });
  setReviewAcceptance(core, r.id, { itemId: 'a2', mode: 'evidence', artifactId: diff.id });
  const artifactPath = core.artifactPath(diff.id);
  const content = fs.readFileSync(artifactPath, 'utf8');
  fs.appendFileSync(artifactPath, 'changed');
  throws('结案前复核证据内容', () => decideReview(core, r.id, { decision: 'approve' }), /证据覆盖改动/);
  fs.writeFileSync(artifactPath, content);
  const closed = decideReview(core, r.id, { decision: 'approve' });
  eq('验收项全部覆盖后可以结案', closed.status, 'closed');
  eq('结案保留证据关联', closed.acceptance_checks.a2.artifact_id, diff.id);
}

section('9. 自动交付审理不因历史策略过期而超时阻断');
{
  const t = core.add({ title: '跨天自动交付任务', project: 'P' });
  const ctx = core.saveTaskContext(t.id, { body: '目标：跨天任务交付', expectedVersion: 0 });
  const p = core.createReviewPolicy({ taskId: t.id, acceptance: '页面可用', maxRounds: 1, maxMinutes: 120, requireTest: false });
  core.conn().run('UPDATE review_policies SET created_at = ? WHERE id = ?', ['2026-12-01T00:00:00.000Z', p.id]);
  const base = {
    task: core.getTask(t.id), context: ctx, policy: core.latestReviewPolicy(t.id), rounds: 0,
    artifacts: [{ id: 'art_old_policy_diff', kind: 'diff', check_state: 'checked', created_at: new Date().toISOString(), meta: { context_version: ctx.version, worktree_changed: true } }]
  };
  ok('手动审理仍保留时间预算检查', evaluateReview(base).checks.some((c) => c.name === 'budget:time' && !c.ok));
  ok('自动交付审理不受旧策略创建时间超时阻断', evaluateReview({ ...base, delivery: true }).checks.some((c) => c.name === 'budget:time' && c.ok));
}

section('10. 新审理单自动将旧待决审理单置为 superseded');
{
  const t = core.add({ title: '审理单替代测试', project: 'P' });
  const c1 = core.saveTaskContext(t.id, { body: '共识 v1', expectedVersion: 0 });
  const r1 = core.createReviewCase({ taskId: t.id, contextVersion: c1.version, status: 'waiting_decision', acceptance: 'A' });
  eq('旧审理单初始为 waiting_decision', r1.status, 'waiting_decision');
  const oldTime = '2026-01-01T00:00:00.000Z';
  core.conn().run('UPDATE tasks SET updated_at = ? WHERE id = ?', [oldTime, t.id]);
  const c2 = core.saveTaskContext(t.id, { body: '共识 v2', expectedVersion: c1.version });
  const r2 = core.createReviewCase({ taskId: t.id, contextVersion: c2.version, status: 'waiting_decision', acceptance: 'A' });
  eq('新审理单为 waiting_decision', r2.status, 'waiting_decision');
  eq('旧审理单自动置为 superseded', core.getReviewCase(r1.id).status, 'superseded');
  ok('创建审理单同步更新任务 updated_at', core.getTask(t.id).updated_at > oldTime);
}

done(cleanup);
