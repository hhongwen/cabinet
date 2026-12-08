import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { openRuntime } from './runtime.mjs';
import { parseReviewResult } from './collaboration.mjs';
import { checkHeterogeneousReviewer, ensureDecisionOptions } from './autopilot.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-autopilot-')));
const launches = [];
const order = [];
const reviewRounds = new Map();
let progress;
const sourceFile = '工作.txt';
const adapter = kind => ({
  kind,
  async available() { return true; },
  async ensureSession({ session }) {
    return { externalSessionId: session.external_session_id || 'session_' + session.id, created: !session.external_session_id };
  },
  async runTurn({ session, text, onEvent }) {
    const { role, task_id: taskId, working_directory: cwd } = session;
    launches.push({ kind, session, text });
    order.push(role);
    let resultText = '已更新工作文件';
    if (role === 'review') {
      assert.equal(session.read_only, true);
      if (kind === 'opencode') {
        assert.ok(cwd.startsWith(path.join(root, 'data', 'review-snapshots') + path.sep));
        const config = JSON.parse(fs.readFileSync(session.readonly_config, 'utf8'));
        const permissions = config.agents['cabinet-readonly'].permissions;
        assert.deepEqual(permissions[0], { action: '*', resource: '*', effect: 'deny' });
        assert.deepEqual(permissions.filter(rule => rule.effect === 'allow').map(rule => rule.action), ['read', 'glob', 'grep']);
        assert.equal(fs.existsSync(path.join(cwd, 'opencode.json')), false);
      }
      const reviewKey = taskId + ':' + (session.slot || session.role);
      const n = (reviewRounds.get(reviewKey) || 0) + 1;
      reviewRounds.set(reviewKey, n);
      if (text.includes('plan-need') && session.slot === 'design_review') {
        resultText = JSON.stringify({
          verdict: 'changes_requested', summary: '业务取舍待拍板',
          must_fix: [], need_decision: [{
            question: '是否接受新交互', options: ['接受'], impact: '影响范围'
          }], optional: []
        });
      } else if (text.includes('plan-retry') && session.slot === 'design_review') {
        resultText = JSON.stringify(n <= 2 ? {
          verdict: 'changes_requested', summary: '继续补方案',
          must_fix: [{ severity: 'blocker', file: sourceFile, summary: '补方案细节' }],
          need_decision: [], optional: []
        } : {
          verdict: 'pass', summary: '重审通过', must_fix: [], need_decision: [], optional: []
        });
      } else if (text.includes('plan-broken') && session.slot === 'design_review') {
        resultText = '这不是 JSON，只给一句结论';
      } else if (text.includes('plan-auto') && session.slot === 'design_review') {
        resultText = JSON.stringify(n === 1 ? {
          verdict: 'changes_requested', summary: '方案缺异常路径',
          must_fix: [{ severity: 'blocker', file: sourceFile, summary: '补充异常处理' }],
          need_decision: [], optional: []
        } : {
          verdict: 'pass', summary: '方案通过', must_fix: [], need_decision: [], optional: []
        });
      } else if (text.includes('dev-auto') && session.slot === 'impl_review') {
        resultText = JSON.stringify(n === 1 ? {
          verdict: 'changes_requested', summary: '实现少一处校验',
          must_fix: [{ severity: 'blocker', file: sourceFile, summary: '补充校验' }],
          need_decision: [], optional: []
        } : {
          verdict: 'pass', summary: '实现通过', must_fix: [], need_decision: [], optional: []
        });
      } else {
        resultText = JSON.stringify(text.includes('仅建议优化命名')
          ? { verdict: 'changes_requested', items: [{ file: sourceFile, summary: '建议统一命名' }] }
          : { verdict: 'pass', items: [] });
      }
    } else if (role === 'plan') {
      resultText = text.includes('设计审阅要求修订方案')
        ? '修订方案：补充异常处理并保持原范围。' : '方案：先覆盖正常路径，再补异常处理。';
    } else {
      const filePath = path.join(cwd, sourceFile);
      if (text.includes('控制进度')) {
        await new Promise(resolve => { progress = { advance: resolve }; });
      }
      fs.appendFileSync(filePath, text.includes('修复已确认的交付问题') ? 'fixed\n' : 'developed\n');
      if (!text.includes('无归属记录')) {
        onEvent({ type: 'tool_use', part: { tool: 'edit', state: { status: 'completed', input: { filePath } } } });
      }
      if (text.includes('控制进度')) await new Promise(resolve => { progress = { finish: resolve }; });
    }
    onEvent({ type: 'step_start', part: { messageID: 'message_' + taskId } });
    onEvent({ type: 'step_finish', part: { reason: 'stop' } });
    return { externalRef: 'message_' + taskId, resultText, exitCode: 0, finalReason: 'stop' };
  },
  async exportSession() { return {}; }
});

const rt = await openRuntime({ dataDir: path.join(root, 'data'), port: 46512, log: () => {}, startOptions: {
  ports: [46512], adapters: [adapter('opencode'), adapter('codex')], summarize: false,
  _classifyMod: { createClassifier: () => ({ async classify({ title }) {
    order.push('classify');
    return { title, category: '开发', dev_ready: false, dev_gaps: ['选择模式'],
      gap_options: [{ gap: '选择模式', options: ['常规', '简化'] }] };
  } }) },
  async run({ prepared }) {
    order.push('verify');
    await delay(100);
    return { text: JSON.stringify({ facts: [], questions: [{ question: '选择策略', options: ['先试', '直接应用'] }] }),
      result: { exitCode: 0, finalReason: 'stop' }, meta: prepared.meta };
  }
} });

async function call(method, target, body) {
  const response = await fetch(rt.url + target, { method,
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const result = await response.json();
  assert.ok(response.ok, method + ' ' + target + ' ' + JSON.stringify(result));
  return result;
}

async function fixture(name, { test, verify = false, ...task } = {}) {
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, sourceFile), 'baseline\n');
  if (test) fs.writeFileSync(path.join(cwd, 'check.mjs'), test);
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args]);
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=Cabinet', '-c', 'user.email=cabinet@example.test', 'commit', '-qm', 'baseline');
  const project = await call('POST', '/api/projects', { name, dirs: [{ path: cwd, primary: true }],
    ...(test ? { test_command: 'node check.mjs' } : {}),
    ...(verify ? { verify_enabled: true, verify_dirs: [cwd] } : {}) });
  const created = await call('POST', '/api/tasks', { classify: false, project_id: project.id,
    title: name, text: '## 验收标准\n- 确认真实变更', ...task });
  return { ...created, route: '/api/tasks/' + created.id, cwd };
}

async function waitFor(task, predicate) {
  let detail;
  for (let i = 0; i < 180; i++) {
    detail = await call('GET', task.route);
    if (predicate(detail)) return detail;
    await delay(50);
  }
  assert.fail(JSON.stringify(detail));
}

try {
  assert.equal(parseReviewResult('```json\n{"verdict":"pass","items":[]}\n```').verdict, 'pass');
  assert.equal(parseReviewResult('{"verdict":"pass"}').verdict, 'changes_requested');
  assert.equal(parseReviewResult('{"verdict":"pass"}').parse_failed, true);
  assert.equal(parseReviewResult('- 请补充长度检查').items[0].summary, '请补充长度检查');
  assert.equal(checkHeterogeneousReviewer(
    { agent: 'opencode', model: 'm#high' }, { agent: 'opencode', model: 'm#max' }).ok, false);
  assert.equal(checkHeterogeneousReviewer(
    { agent: 'opencode', model: 'm' }, { agent: 'codex', model: 'm' }).ok, true);
  assert.match(checkHeterogeneousReviewer(
    { agent: 'opencode', model: '' }, { agent: 'codex', model: '' }).warning, /自审/);
  assert.ok(ensureDecisionOptions(['只有一个选项']).length >= 2);

  await call('POST', '/api/settings', { role_defaults: { review: { agent: 'opencode' } } });
  const passing = await fixture('test-and-review', { test: 'console.log("Cabinet 测试通过");\n' });
  // 项目配置中的本地 OpenCode 配置不得被带到隔离审阅快照。
  fs.writeFileSync(path.join(passing.cwd, 'opencode.json'), '{"permission":"allow"}\n');
  await call('POST', passing.route + '/dispatch', { answers: [{ question: '使用哪个模式', answer: '简化' }], note: '控制进度' });
  await waitFor(passing, () => !!progress?.advance);
  const beforeProgress = await call('GET', '/api/state');
  const beforeDatabase = rt.core.revision();
  progress.advance();
  await waitFor(passing, ({ task }) => task.live_state?.files?.includes(sourceFile));
  const afterProgress = await call('GET', '/api/state?since=' + beforeProgress.revision);
  assert.equal(rt.core.revision(), beforeDatabase);
  assert.notEqual(afterProgress.revision, beforeProgress.revision);
  assert.deepEqual(afterProgress.tasks.find(task => task.id === passing.id).live_state.files, [sourceFile]);
  progress.finish();
  const ready = await waitFor(passing, r => r.delivery?.state === 'ready');
  assert.equal(ready.delivery.test.exitCode, 0);
  assert.equal(ready.delivery.test_log, 'Cabinet 测试通过');
  assert.equal(ready.delivery.review.verdict, 'pass');
  assert.equal(ready.delivery.acceptance[0].text, '确认真实变更');
  const passingDetail = await call('GET', passing.route);
  assert.ok(!passingDetail.task.brief.includes('## 技能：ponytail'));
  const passingContext = await call('GET', passing.route + '/context');
  assert.ok(!passingContext.context.body.includes('## 技能：ponytail'));
  assert.match(launches.find(item => item.session.task_id === passing.id && item.session.role === 'dev').text,
    /## 技能：ponytail/);
  const { sessions } = await call('GET', passing.route + '/sessions');
  assert.deepEqual(sessions.map(s => [s.role, s.turn_count]), [['dev', 1], ['review', 1]]);
  assert.equal(sessions[1].read_only, true);
  const reviewLaunch = launches.find(x => x.session.task_id === passing.id && x.session.role === 'review');
  assert.match(reviewLaunch.text, /Cabinet 测试通过|node check\.mjs/);
  const patch = await call('GET', passing.route + '/delivery?file=' + encodeURIComponent(sourceFile));
  assert.match(patch.delivery.files.find(file => file.file === sourceFile).diff, /\+developed/);
  const alternateApproval = await fetch(rt.url + '/api/reviews/' + ready.delivery.review_id + '/decision', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'approve', signedDelivery: true })
  });
  assert.equal(alternateApproval.status, 400);
  assert.match((await alternateApproval.json()).error, /交付批阅单/);
  await call('POST', passing.route + '/sign-off');
  assert.equal((await call('GET', passing.route)).task.status, 'done');

  // 这一组保留人工 rework 的原始覆盖：显式关闭自动互搏。
  await call('POST', '/api/settings', { auto_rework_rounds: 0 });
  const failing = await fixture('test-failed', { test: `import fs from 'node:fs';
    if (!fs.readFileSync(${JSON.stringify(sourceFile)}, 'utf8').includes('fixed')) {
      console.log('expected fixed line'); process.exitCode = 7;
    }` });
  await call('POST', failing.route + '/dispatch', { role: 'dev' });
  const failure = await waitFor(failing, r => r.delivery?.state === 'test_failed');
  assert.equal(failure.delivery.test.exitCode, 7);
  assert.equal(failure.delivery.test_log, 'expected fixed line');
  assert.equal(failure.delivery.review_id, null);
  assert.match(failure.delivery.message, /自动互搏上限/);
  assert.equal((await call('GET', failing.route + '/reviews')).cases.length, 0);
  assert.equal(launches.filter(x => x.session.task_id === failing.id).length, 1);
  await call('POST', failing.route + '/rework', { includeTestFailure: true });
  await waitFor(failing, r => r.delivery?.state === 'ready');
  const devTurns = launches.filter(x => x.session.task_id === failing.id && x.session.role === 'dev');
  assert.equal(devTurns.length, 2);
  assert.equal(devTurns[0].session.id, devTurns[1].session.id);
  assert.match(devTurns[1].text, /node check\.mjs[\s\S]*expected fixed line/);
  fs.appendFileSync(path.join(failing.cwd, sourceFile), 'changed after review\n');
  const staleSign = await fetch(rt.url + failing.route + '/sign-off', { method: 'POST' });
  assert.equal(staleSign.status, 400);
  assert.equal((await call('GET', failing.route)).task.status, 'doing');
  await call('POST', '/api/settings', { auto_rework_rounds: 2 });

  const advisory = await fixture('review-advice', { text: '仅建议优化命名', test: 'console.log("passed");' });
  await call('POST', advisory.route + '/dispatch', {});
  const awaitingSign = await waitFor(advisory, r => r.delivery?.state === 'changes_requested');
  const ack = (task, acknowledgedDeliveryId) => fetch(rt.url + task.route + '/sign-off', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ acknowledgedDeliveryId })
  });
  assert.equal((await ack(advisory)).status, 400);
  assert.equal((await ack(advisory, 'obsolete-delivery')).status, 400);
  const reviewedFile = path.join(advisory.cwd, sourceFile);
  const reviewedContents = fs.readFileSync(reviewedFile);
  fs.appendFileSync(reviewedFile, 'changed after review\n');
  assert.equal((await ack(advisory, awaitingSign.delivery.id)).status, 400);
  fs.writeFileSync(reviewedFile, reviewedContents);
  const approved = await call('POST', advisory.route + '/sign-off', { acknowledgedDeliveryId: awaitingSign.delivery.id });
  assert.equal(approved.decision, 'approved');
  assert.match(approved.reason, /已知悉审阅意见/);
  assert.equal((await call('GET', advisory.route)).task.status, 'done');

  const gated = await fixture('review-advice-without-test-evidence', { text: '仅建议优化命名' });
  await call('POST', gated.route + '/review-policies', { acceptance: '测试证据已登记', requireDiff: true, requireTest: true });
  await call('POST', gated.route + '/dispatch', {});
  const missingEvidence = await waitFor(gated, r => r.delivery);
  assert.equal(missingEvidence.delivery.review.verdict, 'changes_requested');
  assert.equal(missingEvidence.delivery.state, 'blocked');
  assert.match(missingEvidence.delivery.message, /缺少.*测试证据/);
  assert.equal((await ack(gated, missingEvidence.delivery.id)).status, 400);

  const unknown = await fixture('unattributed', { text: '无归属记录', test: 'throw Error("不得运行测试");' });
  await call('POST', unknown.route + '/dispatch', {});
  const blocked = await waitFor(unknown, r => r.delivery?.state === 'blocked');
  assert.match(blocked.delivery.message, /归属待确认/);
  assert.equal(blocked.delivery.test, null);
  assert.equal(launches.filter(x => x.session.task_id === unknown.id).length, 1);

  const disabled = await fixture('disabled', { test: 'throw Error("不得运行测试");' });
  await call('PATCH', disabled.route, { autopilot: false });
  await call('POST', disabled.route + '/dispatch', {});
  await waitFor(disabled, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  assert.deepEqual(rt.core.listArtifacts(disabled.id, { kind: 'test' }), []);
  assert.deepEqual(rt.core.listArtifacts(disabled.id, { kind: 'delivery' }), []);
  assert.equal(launches.filter(x => x.session.task_id === disabled.id).length, 1);

  await call('POST', '/api/settings', { role_defaults: { review: { agent: 'codex' } } });
  const fast = await fixture('fast-with-verification', { verify: true });
  const offset = order.length;
  await call('POST', fast.route + '/dispatch', { fastTrack: true });
  const fastReady = await waitFor(fast, r => r.delivery?.state === 'ready');
  assert.deepEqual(order.slice(offset), ['classify', 'verify', 'dev', 'review']);
  assert.equal(fastReady.verification.user_decision, 'proceed');
  assert.equal(fastReady.delivery.test_id, null);
  await call('POST', fast.route + '/sign-off');

  const planned = await fixture('plan-adoption');
  await call('POST', planned.route + '/dispatch', { role: 'plan' });
  await waitFor(planned, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  const plan = (await call('GET', planned.route + '/sessions')).sessions[0];
  await call('POST', planned.route + '/dispatch', { role: 'dev', planTurnId: plan.last_turn.id });
  const delivered = await waitFor(planned, r => r.delivery?.state === 'ready');
  assert.match(delivered.task.brief, /已采纳的方案[\s\S]*先覆盖正常路径/);

  // 第一刀：方案审阅互搏 + 防自审回退 + 强模型复核
  await call('POST', '/api/settings', { auto_rework_rounds: 2, role_defaults: {
    plan: { agent: 'opencode', model: 'shared-model' },
    design_review: { agent: 'opencode', model: 'shared-model' },
    design_review_strong: { agent: 'opencode', model: 'strong-model' },
    impl_review: { agent: 'opencode', model: 'impl-model' },
    review: { agent: 'opencode', model: 'review-model' }
  } });
  const planAuto = await fixture('plan-auto');
  await call('POST', planAuto.route + '/dispatch', { role: 'plan' });
  await waitFor(planAuto, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  await call('POST', planAuto.route + '/review-plan', { strongReview: true });
  const planPassed = await waitFor(planAuto, r => r.plan_review?.state === 'ready');
  assert.equal(planPassed.plan_review.rounds, 1);
  assert.equal(planPassed.plan_review.history[0].fallback, true);
  assert.ok(planPassed.plan_review.history.some(item => item.slot === 'design_review_strong'));
  assert.equal(planPassed.task.live_state, null);
  const planSession = (await call('GET', planAuto.route + '/sessions')).sessions
    .find(session => session.role === 'plan');
  await call('POST', planAuto.route + '/dispatch', { role: 'dev', planTurnId: planSession.last_turn.id });
  await waitFor(planAuto, r => r.delivery?.state === 'ready');

  // 方案审阅遇 need_decision：立即停下，决策选项不足 2 个时补兜底
  const planNeed = await fixture('plan-need');
  await call('POST', planNeed.route + '/dispatch', { role: 'plan' });
  await waitFor(planNeed, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  await call('POST', planNeed.route + '/review-plan', {});
  const planNeedDone = await waitFor(planNeed, r => r.plan_review?.state === 'needs_decision');
  assert.equal(planNeedDone.task.live_state, null);
  let needDecision = null;
  for (let i = 0; i < 20 && !needDecision; i++) {
    const decisions = (await call('GET', planNeed.route + '/decisions')).decisions;
    needDecision = decisions.find(item => item.question === '是否接受新交互');
    if (!needDecision) await delay(20);
  }
  assert.ok(needDecision);
  assert.ok(needDecision.options.length >= 2);

  // 方案审阅达到上限后停在 changes_requested，显式重审可以继续
  await call('POST', '/api/settings', { auto_rework_rounds: 1 });
  const planRetry = await fixture('plan-retry');
  await call('POST', planRetry.route + '/dispatch', { role: 'plan' });
  await waitFor(planRetry, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  await call('POST', planRetry.route + '/review-plan', {});
  const retryStopped = await waitFor(planRetry, r => r.plan_review?.state === 'changes_requested');
  assert.equal(retryStopped.plan_review.rounds, 1);
  assert.equal(retryStopped.task.live_state, null);
  await call('POST', planRetry.route + '/review-plan', {});
  const retryPassed = await waitFor(planRetry, r => r.plan_review?.state === 'ready');
  assert.equal(retryPassed.plan_review.review_attempt, 1);
  assert.equal(retryPassed.task.live_state, null);

  // 方案审阅回执无法解析：立即停下，不自动打回
  await call('POST', '/api/settings', { auto_rework_rounds: 2 });
  const planBroken = await fixture('plan-broken');
  await call('POST', planBroken.route + '/dispatch', { role: 'plan' });
  await waitFor(planBroken, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  await call('POST', planBroken.route + '/review-plan', {});
  const brokenReview = await waitFor(planBroken, r => r.plan_review?.state === 'parse_failed');
  assert.equal(brokenReview.plan_review.rounds, 0);
  assert.equal(brokenReview.task.live_state, null);
  const brokenPlan = (await call('GET', planBroken.route + '/sessions')).sessions
    .find(session => session.role === 'plan');
  assert.equal(brokenPlan.turn_count, 1);

  // 开发与实现审阅互搏：测试失败自动修 → 审阅必改自动修 → 第二轮通过
  const devAuto = await fixture('dev-auto', { test: `import fs from 'node:fs';
    if (!fs.readFileSync(${JSON.stringify(sourceFile)}, 'utf8').includes('fixed')) {
      console.log('expected fixed line'); process.exitCode = 7;
    }` });
  await call('POST', devAuto.route + '/dispatch', { role: 'dev' });
  const devReady = await waitFor(devAuto, r => r.delivery?.state === 'ready');
  assert.equal(devReady.delivery.rounds, 2);
  assert.equal(devReady.delivery.review.verdict, 'pass');
  assert.ok(devReady.delivery.history.some(item => item.stage === 'test' && item.state === 'failed'));
  assert.equal(launches.filter(x => x.session.task_id === devAuto.id && x.session.role === 'dev').length, 3);

  console.log('✓ 自动接力：配置测试、只读审阅、签字、失败修复、禁用、直通查证、采纳方案、方案互搏与实现互搏');
} finally {
  progress?.finish?.();
  progress?.advance?.();
  await rt.stop();
  fs.rmSync(root, { recursive: true, force: true });
}
