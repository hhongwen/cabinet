// test-review.mjs —— 2A 确定性规则、自主结案与人工决策
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';
import { startReview, decideReview } from './review.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-review-'));
const core = createCore(tmp); core.init();
fs.mkdirSync(path.join(tmp, 'artifacts'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'artifacts/a.diff'), 'diff --git a/a b/a\n', 'utf8');
fs.writeFileSync(path.join(tmp, 'artifacts/test.log'), 'test passed\n', 'utf8');

function taskWithEvidence(title) {
  const t = core.add({ title, project: 'Cabinet', brief: '把 A 改为 B' });
  core.saveTaskContext(t.id, { body: '目标：把 A 改为 B', expectedVersion: 0 });
  const diff = core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'diff',
    path: 'artifacts/a.diff', checkState: 'checked', meta: { source: 'test' } });
  core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'test',
    path: 'artifacts/test.log', checkState: 'checked',
    meta: { command: 'node test.js', exitCode: 0,
      diff_id: diff.id, diff_sha256: diff.sha256 } });
  return t;
}
function policy(t, opts = {}) {
  return core.createReviewPolicy({
    taskId: t.id, acceptance: '测试通过且 diff 符合目标',
    autoClose: opts.autoClose === true, maxRounds: opts.maxRounds || 2
  });
}

console.log('\n=== 1. 确定性规则自主结案 ===');
{
  const t = taskWithEvidence('自主结案');
  policy(t, { autoClose: true });
  const r = startReview(core, t.id);
  eq('规则全过', r.evaluation.ok, true);
  eq('自动结案', r.review.status, 'closed');
  eq('决定 approved', r.review.decision, 'approved');
  eq('验收固定', r.review.acceptance.includes('测试通过'), true);
  ok('证据 id 记录', r.review.evidence_ids.length >= 2);
}

console.log('\n=== 2. 规则通过但需人工确认 ===');
{
  const t = taskWithEvidence('人工确认');
  policy(t, { autoClose: false });
  const r = startReview(core, t.id);
  eq('进入待人工', r.review.status, 'waiting_decision');
  const approved = decideReview(core, r.review.id, { decision: 'approve', note: '我确认' });
  eq('人工通过后 closed', approved.status, 'closed');
  eq('决定 approved', approved.decision, 'approved');
}

console.log('\n=== 3. 缺证据/缺验收需人工 ===');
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

console.log('\n=== 3b. 旧证据 / 失败日志不能自动结案 ===');
{
  const t = taskWithEvidence('旧证据');
  await new Promise((r) => setTimeout(r, 20));
  // 共识前进到 v2，之前的证据不再是当前版本。
  core.saveTaskContext(t.id, { body: '目标 A→B（v2）', expectedVersion: 1 });
  policy(t, { autoClose: true });
  const stale = startReview(core, t.id);
  eq('旧证据不自动结案', stale.review.status, 'waiting_decision');
  ok('检查指出当前 Diff', /当前版本/.test(JSON.stringify(stale.review.checks)));

  const tOld = taskWithEvidence('旧变更测试');
  policy(tOld, { autoClose: true });
  fs.writeFileSync(path.join(tmp, 'artifacts/new.diff'), 'diff --git a/a b/a\n+new\n', 'utf8');
  core.addArtifact({ taskId: tOld.id, sourceKind: 'task', kind: 'diff',
    path: 'artifacts/new.diff', checkState: 'checked', meta: { source: 'test' } });
  const oldChange = startReview(core, tOld.id);
  eq('测试绑定旧变更不自动结案', oldChange.review.status, 'waiting_decision');
  ok('检查指出测试证据', /Diff/.test(JSON.stringify(oldChange.review.checks)));

  const t2 = taskWithEvidence('失败日志');
  await new Promise((r) => setTimeout(r, 20));
  core.saveTaskContext(t2.id, { body: '目标 A→B', expectedVersion: 1 });
  // 追加一个 exitCode=1 的测试日志，不能被当成通过。
  fs.writeFileSync(path.join(tmp, 'artifacts/fail.log'), 'FAIL exit code 1\n', 'utf8');
  core.addArtifact({ taskId: t2.id, sourceKind: 'task', kind: 'test',
    path: 'artifacts/fail.log', checkState: 'checked',
    meta: { command: 'node test.js', exitCode: 1 } });
  policy(t2, { autoClose: true });
  const failed = startReview(core, t2.id);
  eq('失败日志不自动结案', failed.review.status, 'waiting_decision');
  ok('检查指出测试退出码', /exitCode=0/.test(JSON.stringify(failed.review.checks)));
}

console.log('\n=== 3c. 人工确认前重核授权/版本 ===');
{
  const t = taskWithEvidence('人工撤权');
  const p = policy(t, { autoClose: false });
  const r = startReview(core, t.id);
  eq('先等待人工', r.review.status, 'waiting_decision');
  core.revokeReviewPolicy(p.id);
  let err = null;
  try { decideReview(core, r.review.id, { decision: 'approve' }); } catch (e) { err = e.message; }
  ok('撤权后人工通过被拒', /撤销/.test(String(err)), String(err));
  eq('案例收成 blocked', core.getReviewCase(r.review.id).status, 'blocked');

  const t2 = taskWithEvidence('人工版本变化');
  policy(t2, { autoClose: false });
  const r2 = startReview(core, t2.id);
  await new Promise((res) => setTimeout(res, 10));
  core.saveTaskContext(t2.id, { body: '新共识', expectedVersion: 1 });
  let err2 = null;
  try { decideReview(core, r2.review.id, { decision: 'approve' }); } catch (e) { err2 = e.message; }
  ok('版本变化后人工通过被拒', /依据已变化/.test(String(err2)), String(err2));
  eq('案例收成 superseded', core.getReviewCase(r2.review.id).status, 'superseded');
}

console.log('\n=== 3d. 人工结案前复核当前证据/需求 ===');
{
  const t = taskWithEvidence('结案证据消失');
  policy(t, { autoClose: false });
  const r = startReview(core, t.id);
  const diff = core.listArtifacts(t.id, 200).find((a) => a.kind === 'diff');
  core.deleteArtifact(diff.id);
  let err = null;
  try { decideReview(core, r.review.id, { decision: 'approve' }); } catch (e) { err = e.message; }
  ok('证据消失后拒绝结案', /复核未通过/.test(String(err)), String(err));
  eq('案例退回待决定', core.getReviewCase(r.review.id).status, 'waiting_decision');
  ok('原因指出证据', /证据/.test(core.getReviewCase(r.review.id).reason), core.getReviewCase(r.review.id).reason);

  const t2 = taskWithEvidence('结案需求变化');
  policy(t2, { autoClose: false });
  const r2 = startReview(core, t2.id);
  core.patch(t2.id, { payload: { ...core.getTask(t2.id).payload, text: '需求已换成另一件事' } });
  let err2 = null;
  try { decideReview(core, r2.review.id, { decision: 'approve' }); } catch (e) { err2 = e.message; }
  ok('需求变化后拒绝结案', /需求版本已变化/.test(String(err2)), String(err2));
  eq('旧案例标 superseded', core.getReviewCase(r2.review.id).status, 'superseded');
}

console.log('\n=== 4. 授权撤销 ===');
{
  const t = taskWithEvidence('撤销授权');
  const p = policy(t, { autoClose: true });
  core.revokeReviewPolicy(p.id);
  const r = startReview(core, t.id);
  eq('撤销后 blocked', r.review.status, 'blocked');
  ok('原因可读', /撤销/.test(r.review.reason));
}

console.log('\n=== 5. 缺共识版本 ===');
{
  const t = core.add({ title: '缺共识', project: 'Cabinet' });
  const diff = core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'diff',
    path: 'artifacts/a.diff', checkState: 'checked', meta: { source: 'test' } });
  core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'test',
    path: 'artifacts/test.log', checkState: 'checked',
    meta: { command: 'node test.js', exitCode: 0,
      diff_id: diff.id, diff_sha256: diff.sha256 } });
  policy(t, { autoClose: true });
  const r = startReview(core, t.id);
  eq('缺共识不自动通过', r.review.status, 'waiting_decision');
  ok('检查指出版本', JSON.stringify(r.review.checks).includes('共识'));
}

console.log('\n=== 6. 预算/轮数 ===');
{
  const t = taskWithEvidence('预算');
  policy(t, { autoClose: true, maxRounds: 1 });
  core.createReviewCase({ taskId: t.id, status: 'waiting_decision', rounds: 1 });
  const r = startReview(core, t.id);
  eq('超轮数不自动通过', r.review.status, 'waiting_decision');
  ok('检查指出轮数', JSON.stringify(r.review.checks).includes('最大审理轮数'));
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
