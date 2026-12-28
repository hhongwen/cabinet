import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { openRuntime } from './runtime.mjs';
import { parseReviewResult } from './collaboration.mjs';
import { checkHeterogeneousReviewer, createAutopilot, describeAgentEvent, ensureDecisionOptions } from './autopilot.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-autopilot-')));
const launches = [];
const order = [];
const reviewRounds = new Map();
let progress;
let blindArrivals = 0;
let blindRelease;
const blindGate = new Promise((resolve) => { blindRelease = resolve; });
const sourceFile = '工作.txt';
const LONG_PLAN_TAIL = 'LONG_PLAN_TAIL_END：交付范围与完成条件';
const longPlanText = '# 超长方案\n\n' + '方案细节与验收约束。\n'.repeat(2200)
  + '\n## 十一、交付范围与完成条件\n' + LONG_PLAN_TAIL;
const adapter = kind => ({
  kind,
  async available() { return true; },
  async ensureSession({ session }) {
    return { externalSessionId: session.external_session_id || 'session_' + session.id, created: !session.external_session_id };
  },
  async runTurn({ session, text, onEvent, signal }) {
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
      if (text.includes('【双方案逐条合成】')) {
        resultText = '强模型合成方案：逐条对比 A / B 后合并，仍需人拍板的分歧已标注。';
      } else if (text.includes('plan-delta') && session.slot === 'design_review') {
        resultText = JSON.stringify(n === 1 ? {
          verdict:'changes_requested',summary:'业务与技术都有问题',
          must_fix:[{file:'example',summary:'补齐缺失条件'}],
          need_decision:[{question:'按月汇总吗？',options:['是','否']},
            {question:'[查证] 查证字段是否存在',options:[]}],optional:[]
        } : {verdict:'pass',summary:'通过',must_fix:[],need_decision:[],optional:[]});
      } else if (text.includes('plan-need') && session.slot === 'design_review') {
        resultText = JSON.stringify({
          verdict: 'changes_requested', summary: '业务取舍待拍板',
          must_fix: [], need_decision: [{
            question: '是否接受新交互', options: ['接受'], impact: '影响范围'
          }, ...['范围','归属','计价','分组'].map(question=>({question,options:['甲','乙'],impact:'示例'}))], optional: []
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
        assert.match(text,/超出原始目标.*need_decision/);
        resultText = JSON.stringify(n === 1 ? {
          verdict: 'changes_requested', summary: '方案缺异常路径',
          must_fix: [{ severity: 'blocker', file: sourceFile, summary: '补充异常处理' }],
          need_decision: [], optional: []
        } : {
          verdict: 'pass', summary: '方案通过', must_fix: [], need_decision: [], optional: []
        });
      } else if (text.includes('blind-rework') && session.slot === 'design_review') {
        resultText = JSON.stringify(n === 1 ? {
          verdict: 'changes_requested', summary: '合成方案还要补充回滚路径',
          must_fix: [{ severity: 'blocker', file: sourceFile, summary: '补充回滚路径' }],
          need_decision: [], optional: []
        } : {
          verdict: 'pass', summary: '合成方案修订通过', must_fix: [], need_decision: [], optional: []
        });
      } else if (text.includes('dev-config') && session.slot === 'impl_review') {
        resultText = JSON.stringify({verdict:'changes_requested',summary:'缺少测试文件',
          must_fix:[{file:'check.mjs',summary:'[配置] 调整测试命令'}],need_decision:[],optional:[]});
      } else if (text.includes('dev-auto') && session.slot === 'impl_review') {
        assert.match(text, /## 待核验的验收标准/);
        assert.match(text, /实现审阅硬规则/);
        if (n===2) assert.match(text,/上轮未关闭 must_fix：.*补充校验.*\n本轮增量/);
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
      const assertPeerReadOnly = () => {
        assert.equal(session.read_only, true);
        if (kind === 'opencode') {
          assert.ok(cwd.startsWith(path.join(root, 'data', 'review-snapshots') + path.sep), cwd);
          const config = JSON.parse(fs.readFileSync(session.readonly_config, 'utf8'));
          assert.deepEqual(config.agents['cabinet-readonly'].permissions[0],
            { action: '*', resource: '*', effect: 'deny' });
        }
      };
      if (text.includes('控制盲写')) {
        return new Promise((resolve) => {
          const finish = () => resolve({
            externalRef: 'message_stop_' + session.id, resultText: '', exitCode: null, finalReason: null
          });
          if (signal?.aborted) finish();
          else signal?.addEventListener('abort', finish, { once: true });
        });
      }
      if (text.includes('long-plan')) {
        resultText = longPlanText;
      } else if (text.includes('并发盲写')) {
        if (session.slot === 'plan_peer') assertPeerReadOnly();
        blindArrivals++;
        if (blindArrivals === 2) blindRelease();
        await blindGate;
        resultText = session.slot === 'plan_peer'
          ? '方案 B：异构对照独立方案\n- B 要点：先补异常路径'
          : '方案 A：主控独立方案\n- A 要点：先覆盖正常路径';
      } else if (session.slot === 'plan_peer') {
        assertPeerReadOnly();
        resultText = '方案 B：异构对照独立方案\n- B 要点：先补异常路径';
      } else if (text.includes('【双方案逐条合成】')) {
        resultText = '合成方案：逐条对比 A/B 后合成\n- 采纳 A：正常路径\n- 采纳 B：异常路径\n- 仍需人拍板：错误提示文案';
      } else if (text.includes('设计审阅要求修订方案')) {
        resultText = '修订方案：补充异常处理并保持原范围。';
      } else if (text.includes('【双模型盲写】')) {
        resultText = '方案 A：主控独立方案\n- A 要点：先覆盖正常路径';
      } else {
        resultText = '方案：先覆盖正常路径，再补异常处理。';
      }
    } else {
      const filePath = path.join(cwd, sourceFile);
      if (text.includes('控制进度')) {
        await new Promise(resolve => { progress = { advance: resolve }; });
      }
      fs.appendFileSync(filePath, text.includes('修复已确认的交付问题') ? 'fixed\n' : 'developed\n');
      if (!text.includes('无归属记录')) {
        onEvent({ type: 'tool_use', part: { tool: 'edit', state: { status: 'completed', input: { filePath } } } });
      }
      if (text.includes('带实测截图')) {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
        const shotPath = path.join(cwd, 'verify-page.png');
        fs.writeFileSync(shotPath, png);
        onEvent({ type: 'tool_use', part: { tool: 'write', state: { status: 'completed', input: { path: 'verify-page.png' } } } });
        resultText = '已完成页面开发：\n- 新增「返利结果 → 返利明细汇总」菜单，访问 http://127.0.0.1:8069/web\n- 浏览器实测：22 项测试通过，截图见 `verify-page.png`\n- 风险：尚未部署生产环境复核';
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

async function confirmItems(sheet, mode='manual', fields={}) {
  for (const item of sheet.acceptance) {
    await call('POST','/api/reviews/'+sheet.review_id+'/acceptance',{
      itemId:item.id,deliveryId:sheet.id,mode,...fields
    });
  }
}

async function fixture(name, { test, verify = false, mapped = false, ...task } = {}) {
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, sourceFile), 'baseline\n');
  if (test) fs.writeFileSync(path.join(cwd, 'check.mjs'), test);
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args]);
  git('init', '-q', '-b', 'feat/test');
  git('add', '-A');
  git('-c', 'user.name=Cabinet', '-c', 'user.email=cabinet@example.test', 'commit', '-qm', 'baseline');
  const project = await call('POST', '/api/projects', { name, dirs: [{ path: cwd, primary: true }],
    ...(test ? (mapped ? { test_targets: [{ workspace: cwd, command: 'node check.mjs' }] } : { test_command: 'node check.mjs' }) : {}),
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
  const passing = await fixture('test-and-review', { mapped: true, test: 'console.log("Cabinet 测试通过");\n' });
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
  assert.ok(afterProgress.tasks.find(task => task.id === passing.id).live_state.started_at);
  assert.ok(afterProgress.tasks.find(task => task.id === passing.id).live_state.last_event_at);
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
  const missingIdSign = await fetch(rt.url + passing.route + '/sign-off', { method: 'POST' });
  assert.equal(missingIdSign.status, 400);
  assert.match((await missingIdSign.json()).error, /绑定.*交付单版本/);
  assert.equal((await call('GET', passing.route)).task.status, 'doing');
  const sign = {acknowledgedDeliveryId: ready.delivery.id};
  assert.equal(ready.delivery.acceptance[0].status, 'pending');
  await assert.rejects(call('POST',passing.route+'/sign-off',sign), /待验收/);
  assert.deepEqual(rt.core.getReviewCase(ready.delivery.review_id).acceptance_checks,{});
  await assert.rejects(confirmItems(ready.delivery,'waived',{note:'   '}),/豁免原因/);
  await assert.rejects(confirmItems(ready.delivery,'manual',{deliveryId:'old'}),/交付单已变化/);
  await confirmItems(ready.delivery,'evidence',{artifactId:ready.delivery.test_id});
  const verified = (await call('GET',passing.route)).delivery;
  assert.equal(verified.acceptance[0].status,'verified');
  await assert.rejects(call('POST',passing.route+'/sign-off',{...sign,note:'验收不符合：日期筛选'}),/不符合/);
  await assert.rejects(call('POST',passing.route+'/sign-off',{...sign,note:'a1 未重跑旧回归'}),/缺口/);
  const proofPath=rt.core.artifactPath(verified.test_id);
  const originalProof=fs.readFileSync(proofPath);
  fs.appendFileSync(proofPath,'tampered');
  await assert.rejects(call('POST',passing.route+'/sign-off',sign), /未通过/);
  fs.writeFileSync(proofPath,originalProof);
  await call('POST', passing.route + '/sign-off', { acknowledgedDeliveryId: ready.delivery.id });
  assert.equal((await call('GET', passing.route)).task.status, 'done');

  const uat = {deliveryId:verified.id,result:'passed',note:'隔离测试环境确认通过'};
  assert.ok(!(await call('GET',passing.route)).delivery.matching_commit);
  await assert.rejects(call('POST',passing.route+'/uat',{...uat,commit:'wrong'}),/不一致/);
  const commitGit=(...args)=>execFileSync('git',['-C',passing.cwd,...args]).toString().trim();
  commitGit('add','-A');
  commitGit('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','accepted changes');
  uat.commit=commitGit('rev-parse','HEAD');
  assert.equal((await call('GET',passing.route)).delivery.matching_commit,uat.commit);
  await assert.rejects(call('POST',passing.route+'/uat',{...uat,note:''}),/验证记录/);
  await call('POST',passing.route+'/uat',uat);
  assert.equal((await call('GET',passing.route)).delivery.uat.result,'passed');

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
  await call('POST', failing.route + '/rework', { deliveryId: failure.delivery.id, diffId: failure.delivery.diff_id, includeTestFailure: true });
  const readyAfterRework = await waitFor(failing, r => r.delivery?.state === 'ready');
  const devTurns = launches.filter(x => x.session.task_id === failing.id && x.session.role === 'dev');
  assert.equal(devTurns.length, 2);
  assert.equal(devTurns[0].session.id, devTurns[1].session.id);
  assert.match(devTurns[1].text, /node check\.mjs[\s\S]*expected fixed line/);
  fs.appendFileSync(path.join(failing.cwd, sourceFile), 'changed after review\n');
  const staleSign = await fetch(rt.url + failing.route + '/sign-off', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ acknowledgedDeliveryId: readyAfterRework.delivery.id })
  });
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
  await confirmItems(awaitingSign.delivery,'waived',{note:'仅文案建议，已接受风险'});
  assert.equal((await call('GET',advisory.route)).delivery.acceptance[0].status,'waived');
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
  assert.deepEqual(blocked.delivery.unattributed_paths, [sourceFile]);
  assert.equal(blocked.delivery.test, null);
  assert.equal(launches.filter(x => x.session.task_id === unknown.id).length, 1);

  const confirmable = await fixture('unattributed-confirm', { text: '无归属记录', test: 'console.log("ok after confirm");' });
  await call('POST', confirmable.route + '/dispatch', {});
  const blockedConfirm = await waitFor(confirmable, r => r.delivery?.state === 'blocked');
  assert.deepEqual(blockedConfirm.delivery.unattributed_paths, [sourceFile]);
  assert.equal(blockedConfirm.delivery.recovery, 'attribute');
  const approval = { diffId: blockedConfirm.delivery.diff_id, deliveryId: blockedConfirm.delivery.id };
  await assert.rejects(call('POST', confirmable.route + '/confirm-delivery', { ...approval, deliveryId: 'stale' }), /版本已变化/);
  await assert.rejects(call('POST', confirmable.route + '/confirm-delivery', { deliveryId: approval.deliveryId }), /版本已变化/);
  await call('POST', confirmable.route + '/confirm-delivery', approval);
  const resumed = await waitFor(confirmable, r => r.delivery?.state === 'ready');
  assert.equal(resumed.delivery.test.exitCode, 0);
  assert.equal(resumed.delivery.review.verdict, 'pass');
  assert.equal(resumed.delivery.attribution_confirmed, true);
  await confirmItems(resumed.delivery);
  await call('POST', confirmable.route + '/sign-off', { acknowledgedDeliveryId: resumed.delivery.id });
  assert.equal((await call('GET', confirmable.route)).task.status, 'done');

  // Emulate a stopped service between recording a checked Diff and saving its delivery.
  const interrupted = await fixture('interrupted-review');
  await call('POST', interrupted.route + '/dispatch', {});
  const beforeStop = await waitFor(interrupted, r => r.delivery?.state === 'ready');
  rt.core.conn().run('DELETE FROM artifacts WHERE id=?', [beforeStop.delivery.id]);
  const pending = (await call('GET', interrupted.route)).delivery;
  assert.equal(pending.recovery, 'resume');
  assert.equal(pending.diff_id, beforeStop.delivery.diff_id);
  const card = (await call('GET', '/api/state')).tasks.find(t => t.id === interrupted.id);
  assert.equal(card.delivery_state, 'blocked');
  assert.equal(card.delivery_id, pending.id);
  const prior = launches.length;
  await call('POST', interrupted.route + '/confirm-delivery', {diffId:pending.diff_id, deliveryId:pending.id});
  const recovered = await waitFor(interrupted, r => r.delivery?.state === 'ready');
  assert.equal(recovered.delivery.max_rounds, 0);
  assert.equal(recovered.delivery.attribution_confirmed, false);
  assert.deepEqual(launches.slice(prior).map(l => l.session.role), ['review']);

  // Existing budget receipts must require a new, explicit authorization.
  const savedDelivery = rt.core.getArtifact(recovered.delivery.id);
  const budgetMeta = {...savedDelivery.meta, state:'blocked', message:'超出审理时间预算'};
  const budgetPath = 'artifacts/budget-' + interrupted.id + '.json';
  fs.writeFileSync(path.join(rt.dataDir,budgetPath), JSON.stringify(budgetMeta));
  const budget = rt.core.addArtifact({taskId:interrupted.id, sourceKind:'turn', sourceId:savedDelivery.source_id,
    kind:'delivery',path:budgetPath,mediaType:'application/json',meta:budgetMeta});
  const retry = {diffId:budgetMeta.diff_id,deliveryId:budget.id};
  const retryRoute = interrupted.route + '/confirm-delivery';
  await assert.rejects(call('POST',retryRoute,retry), /授权新一轮/);
  const from = launches.length;
  await call('POST',retryRoute,{...retry,renewBudget:true});
  await waitFor(interrupted,r=>r.delivery?.state==='ready');
  assert.deepEqual(launches.slice(from).map(l=>l.session.role), ['review']);
  await assert.rejects(call('POST',retryRoute,{...retry,renewBudget:true}), /当前没有/);

  const supplement = await fixture('supplement-evidence',{test:'console.log("ok")'});
  await call('POST',supplement.route+'/dispatch',{});
  const initial=(await waitFor(supplement,r=>r.delivery?.state==='ready')).delivery;
  await confirmItems(initial);
  const count=launches.length;
  await call('POST',supplement.route+'/confirm-delivery',{deliveryId:initial.id,diffId:initial.diff_id,supplement:true});
  const again=(await waitFor(supplement,r=>r.delivery?.state==='ready' && r.delivery.id!==initial.id)).delivery;
  assert.equal(again.diff_id,initial.diff_id);
  assert.notEqual(again.test_id,initial.test_id);
  assert.equal(again.acceptance[0].status,'manual');
  assert.deepEqual(launches.slice(count).map(l=>l.session.role),['review']);
  await assert.rejects(confirmItems(initial),/交付单已变化/);

  const visual = await fixture('visual-delivery', { text: '带实测截图', test: 'console.log("ok");' });
  await call('POST', visual.route + '/dispatch', {});
  const visualReady = await waitFor(visual, r => r.delivery?.state === 'ready');
  assert.equal(visualReady.delivery.screenshots.length, 1);
  assert.equal(visualReady.delivery.screenshots[0].name, 'verify-page.png');
  assert.match(visualReady.delivery.screenshots[0].url, /^\/api\/artifacts\/art_/);
  assert.deepEqual(visualReady.delivery.guide.entry_points, ['返利结果 → 返利明细汇总']);
  assert.deepEqual(visualReady.delivery.guide.urls, ['http://127.0.0.1:8069/web']);
  assert.ok(visualReady.delivery.guide.verify_notes.some(x => x.includes('22 项测试通过')));
  assert.ok(visualReady.delivery.guide.risks.some(x => x.includes('尚未部署生产环境')));
  await confirmItems(visualReady.delivery,'evidence',{artifactId:visualReady.delivery.screenshots[0].id});
  assert.equal((await call('GET',visual.route)).delivery.acceptance[0].proof_source,'截图');
  const shotResp = await fetch(rt.url + visualReady.delivery.screenshots[0].url);
  assert.equal(shotResp.status, 200);
  assert.equal(shotResp.headers.get('content-type'), 'image/png');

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
  await confirmItems(fastReady.delivery);
  await call('POST', fast.route + '/sign-off', { acknowledgedDeliveryId: fastReady.delivery.id });

  const planned = await fixture('plan-adoption');
  await call('POST', planned.route + '/dispatch', { role: 'plan' });
  await waitFor(planned, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  const plan = (await call('GET', planned.route + '/sessions')).sessions[0];
  await call('POST', planned.route + '/dispatch', { role: 'dev', planTurnId: plan.last_turn.id });
  const delivered = await waitFor(planned, r => r.delivery?.state === 'ready');
  assert.match(delivered.task.brief, /已采纳的方案[\s\S]*先覆盖正常路径/);

  // 开发启动同步失败：共识/会话/任务状态随事务回滚，失败可重试且不留 0 回合悬挂会话
  const retryable = await fixture('dispatch-start-failure');
  const beforeStartFailure = await call('GET', retryable.route);
  const beforeContext = await call('GET', retryable.route + '/context');
  const originalStart = rt.started.runner.start;
  let failOnce = true;
  rt.started.runner.start = function (...args) {
    if (failOnce) { failOnce = false; throw new Error('模拟开发启动失败'); }
    return originalStart.apply(this, args);
  };
  try {
    await call('POST', retryable.route + '/dispatch', {});
    const failedStart = await waitFor(retryable, r => r.task.live_state?.stage === 'blocked');
    assert.match(failedStart.task.live_state.text, /模拟开发启动失败/);
    assert.equal(failedStart.task.status, beforeStartFailure.task.status);
    assert.deepEqual(failedStart.task.dev_gaps, beforeStartFailure.task.dev_gaps);
    const failedSessions = await call('GET', retryable.route + '/sessions');
    assert.equal(failedSessions.sessions.some(s => s.role === 'dev'), false);
    const failedContext = await call('GET', retryable.route + '/context');
    assert.equal(failedContext.context?.version || 0, beforeContext.context?.version || 0);
    await call('POST', retryable.route + '/dispatch', {});
    const retried = await waitFor(retryable, r => r.delivery?.state === 'ready');
    assert.equal(retried.delivery.state, 'ready');
  } finally {
    rt.started.runner.start = originalStart;
  }

  // 超长方案从审阅 → 采纳共识 → 开发提示词 → 实现审阅全程不得截断
  const longPlan = await fixture('long-plan');
  await call('POST', longPlan.route + '/dispatch', { role: 'plan' });
  await waitFor(longPlan, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  const longPlanSession = (await call('GET', longPlan.route + '/sessions')).sessions.find(s => s.role === 'plan');
  await call('POST', longPlan.route + '/review-plan', { planTurnId: longPlanSession.last_turn.id });
  const longReviewed = await waitFor(longPlan, r => r.plan_review?.state === 'ready');
  assert.equal(longReviewed.plan_review.plan_hash, createHash('sha256').update(longPlanText).digest('hex'));
  assert.equal(longReviewed.plan_review.material_complete, true);
  const longDesign = launches.filter(x => x.session.task_id === longPlan.id && x.session.role === 'review'
    && ['design_review', 'design_review_strong'].includes(x.session.slot)).at(-1);
  assert.ok(longDesign.text.includes(LONG_PLAN_TAIL), '方案审阅收到完整方案');
  assert.ok(!longDesign.text.includes('[已截断]'), '方案审阅材料不应出现截断标记');
  await call('POST', longPlan.route + '/dispatch', { role: 'dev', planTurnId: longPlanSession.last_turn.id });
  const longReady = await waitFor(longPlan, r => r.delivery?.state === 'ready');
  const longContext = (await call('GET', longPlan.route + '/context')).context;
  assert.ok(longContext.body.includes(LONG_PLAN_TAIL), '开发共识保存完整方案');
  assert.ok(longReady.task.brief.includes(LONG_PLAN_TAIL), '任务 brief 保存完整方案');
  const longDev = launches.filter(x => x.session.task_id === longPlan.id && x.session.role === 'dev').at(-1);
  assert.ok(longDev.text.includes(LONG_PLAN_TAIL), '开发首轮提示词包含完整方案');
  assert.equal(longDev.text.split(LONG_PLAN_TAIL).length - 1, 1, '开发提示词不得重复携带完整方案');
  const longImpl = launches.filter(x => x.session.task_id === longPlan.id && x.session.role === 'review'
    && !['design_review', 'design_review_strong'].includes(x.session.slot)).at(-1);
  assert.ok(longImpl?.text.includes(LONG_PLAN_TAIL), '实现审阅材料包含完整方案');

  // 兼容 T-009 这类历史残缺共识：重试开发时恢复完整方案与结构化口径
  const legacy = await fixture('long-plan-legacy');
  await call('POST', legacy.route + '/dispatch', { role: 'plan' });
  await waitFor(legacy, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  const legacyPlanTurn = (await call('GET', legacy.route + '/sessions')).sessions
    .find(s => s.role === 'plan').last_turn;
  const legacyRules = [{ id: 'dec_legacy', key: '旧口径', question: '旧口径', answer: '保留', version: 2 }];
  const legacyBase = '## 目标\n旧共识';
  const afterPlan = rt.core.getTaskContext(legacy.id);
  rt.core.saveTaskContext(legacy.id, {
    body: legacyBase, structured: { plan_base: legacyBase, plan_rules: legacyRules },
    expectedVersion: afterPlan?.version || 0, source: 'manual'
  });
  rt.core.saveTaskContext(legacy.id, {
    body: legacyBase + '\n\n## 已采纳的方案\n' + longPlanText.slice(0, 12000),
    structured: { answers: [], plan_turn_id: legacyPlanTurn.id },
    expectedVersion: (afterPlan?.version || 0) + 1, source: 'dispatch'
  });
  await call('POST', legacy.route + '/dispatch', { role: 'dev', planTurnId: legacyPlanTurn.id });
  await waitFor(legacy, r => r.delivery?.state === 'ready');
  const legacyHandoff = (await call('GET', legacy.route + '/context')).context;
  assert.ok(legacyHandoff.body.includes(LONG_PLAN_TAIL), '历史截断共识重试时补回完整方案');
  assert.deepEqual(legacyHandoff.structured.plan_rules, legacyRules);
  assert.equal((legacyHandoff.body.match(/## 已采纳的方案/g) || []).length, 1);

  // 审阅与强复核独立校验，错误必须在新建审阅会话之前返回。
  await call('POST', '/api/settings', {role_defaults:{
    plan:{agent:'opencode',model:'planner'},
    design_review:{agent:'opencode',model:'magpie/auto/glm-5.3-flash',effort:'xhigh'},
    design_review_strong:{agent:'',model:''}
  }});
  const probe = await fixture('review-preflight');
  await call('POST', probe.route+'/dispatch', {role:'plan'});
  await waitFor(probe, r=>r.task.status==='doing' && !r.task.live_state && r.task.agent_status==='idle');
  const probeList = await call('GET',probe.route+'/sessions');
  const choices = probeList.review_options[probeList.sessions[0].id];
  assert.equal(choices.primary.effort,'xhigh');
  assert.equal(choices.primary.ok,true);
  assert.equal(choices.strong.ok,false);
  await assert.rejects(call('POST',probe.route+'/review-plan',{strongReview:true}),/强模型复核.*取消勾选/);
  assert.equal((await call('GET',probe.route+'/sessions')).sessions.length,1);
  await call('POST',probe.route+'/review-plan',{defaultReviewEffort:true});
  await waitFor(probe,r=>r.plan_review?.state==='ready');
  const reviewer = (await call('GET',probe.route+'/sessions')).sessions.find(s=>s.role==='review');
  assert.equal(reviewer.model,'magpie/auto/glm-5.3-flash');
  assert.equal(reviewer.effort,'');
  assert.equal((await call('GET','/api/settings')).role_defaults.design_review.effort,'xhigh');
  rt.core.saveTaskContext(probe.id,{body:'新的共识',expectedVersion:rt.core.getTaskContext(probe.id).version});
  await assert.rejects(call('POST',probe.route+'/dispatch',{role:'dev',planTurnId:probeList.sessions[0].last_turn.id}),/重新送审/);

  // 历史截断的审阅不得直接放行开发；重新完整送审后才可拍板
  const legacyReview = await fixture('legacy-review-integrity');
  await call('POST', legacyReview.route + '/dispatch', { role: 'plan' });
  await waitFor(legacyReview, r => r.task.status === 'doing' && r.task.agent_status === 'idle' && !r.task.live_state);
  const legacyReviewPlan = (await call('GET', legacyReview.route + '/sessions')).sessions.find(s => s.role === 'plan');
  const legacyReviewTurn = legacyReviewPlan.last_turn;
  const legacyReviewCtx = (await call('GET', legacyReview.route + '/context')).context;
  const legacyMeta = { state: 'ready', message: '旧审阅通过', plan_turn_id: legacyReviewTurn.id,
    context_version: legacyReviewCtx?.version || 0, requirement_hash: legacyReviewCtx?.requirement_hash || '',
    rounds: 0, max_rounds: 2,
    review: { verdict: 'pass', summary: '通过', must_fix: [], need_decision: [], optional: [] } };
  const legacyRel = 'artifacts/legacy-plan-review-' + legacyReview.id + '.json';
  fs.mkdirSync(path.join(rt.dataDir, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(rt.dataDir, legacyRel), JSON.stringify(legacyMeta));
  const legacyArtifact = rt.core.addArtifact({ taskId: legacyReview.id, sourceKind: 'turn',
    sourceId: legacyReviewTurn.id, kind: 'plan_review', path: legacyRel,
    mediaType: 'application/json', meta: legacyMeta });
  rt.core.createHandoff({ taskId: legacyReview.id, role: 'review',
    targetSessionId: legacyReviewPlan.id, targetAgent: 'opencode',
    body: '## 待审方案（原文）\n# 旧方案\n' + '截断的旧材料'.repeat(1500) + '\n[已截断]',
    refs: {}, materialHash: 'legacy-review', idempotencyKey: 'legacy-review-' + legacyReview.id });
  await assert.rejects(call('POST', legacyReview.route + '/dispatch', { role: 'dev', planTurnId: legacyReviewTurn.id }),
    /未覆盖完整方案|重新送审/);
  assert.equal((await call('GET', legacyReview.route)).plan_review.material_complete, false);
  await call('POST', legacyReview.route + '/review-plan', { planTurnId: legacyReviewTurn.id });
  const legacyReReviewed = await waitFor(legacyReview, r => r.plan_review
    && r.plan_review.id !== legacyArtifact.id && r.plan_review.state === 'ready'
    && r.plan_review.material_complete === true);
  assert.ok(legacyReReviewed.plan_review.plan_hash);
  await call('POST', legacyReview.route + '/dispatch', { role: 'dev', planTurnId: legacyReviewTurn.id });
  await waitFor(legacyReview, r => r.delivery?.state === 'ready');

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
  const planReport = (await call('GET', planAuto.route + '/sessions')).collaboration;
  assert.equal(planReport.rework_count, 1);
  assert.ok(planReport.turns.some(t => t.rework_reason === '方案退回'));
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
  assert.equal(rt.core.getTask(planNeed.id).open_decision_count,5);
  assert.ok(needDecision.options.length >= 2);
  const beforeBlocked = launches.length;
  for(const args of [{fastTrack:true},{role:'dev',planTurnId:planNeedDone.plan_review.plan_turn_id}]) {
    await assert.rejects(call('POST',planNeed.route+'/dispatch',args),/决定未处理/);
  }
  assert.equal(launches.length,beforeBlocked);

  const cards = (await call('GET', planNeed.route + '/decisions')).decisions;
  const answers = cards.map(d => ({id:d.id, optionId:d.options[0].id}));
  assert.throws(() => rt.core.confirmDecision(answers[0].id, answers[0]), /一起确认/);
  for (const action of ['defer', 'needs_evidence']) {
    rt.core.transitionDecision(answers[1].id, action);
    assert.throws(() => rt.core.confirmDecision(answers[0].id, answers[0]), /先重新打开/);
    assert.equal(rt.core.getTask(planNeed.id).open_decision_count, 5);
    rt.core.transitionDecision(answers[1].id, 'reopen');
  }
  const reviewId = planNeedDone.plan_review.id;
  const submit = (list) => call('POST', planNeed.route + '/plan-choices', {reviewId, answers:list});
  await assert.rejects(submit(answers.slice(1)), /全部问题/);
  await assert.rejects(submit([...answers.slice(0,-1), answers[0]]), /核对选项/);
  assert.equal(rt.core.getTask(planNeed.id).open_decision_count, 5);
  const saved = await submit(answers);
  assert.equal(saved.queued,false);
  assert.equal(saved.version, needDecision.context_version + 1);
  assert.equal(rt.core.getTask(planNeed.id).open_decision_count, 0);
  for (const d of cards) assert.ok(rt.core.getTaskContext(planNeed.id).body.includes(d.question + '：' + d.options[0].label));
  await assert.rejects(submit(answers), /依据已变化/);
  await assert.rejects(call('POST',planNeed.route+'/dispatch',{fastTrack:true}),/尚未通过审阅/);
  assert.equal(launches.length,beforeBlocked);

  // 提交前关闭接力，旧页面即使仍请求自动修订也只保存。重新开启后显式续办。
  const paused = await fixture('plan-delta-paused');
  await call('POST', paused.route + '/dispatch', {role:'plan'});
  await waitFor(paused,r=>r.task.pending_plan && !r.task.live_state);
  await call('POST',paused.route+'/review-plan',{});
  const pausedReview = (await waitFor(paused,r=>r.plan_review?.state==='needs_decision')).plan_review;
  const [pausedCard] = rt.core.listDecisions(paused.id);
  await call('PATCH',paused.route,{autopilot:false});
  const countBeforePause = launches.length;
  const pausedResult = await call('POST',paused.route+'/plan-choices',{reviewId:pausedReview.id,resume:true,
    answers:[{id:pausedCard.id,optionId:pausedCard.options[0].id}]});
  assert.equal(pausedResult.queued,false);
  assert.equal(launches.length,countBeforePause);
  await call('PATCH',paused.route,{autopilot:true});
  await call('POST',paused.route+'/review-plan',{planTurnId:pausedReview.plan_turn_id});
  await waitFor(paused,r=>r.plan_review?.state==='ready');
  assert.deepEqual(launches.slice(countBeforePause).map(x=>x.session.role),['plan','review']);

  // 一道业务题也走统一入口。混合回执的技术项随修订带回，复核通过不能自动开工。
  const delta = await fixture('plan-delta');
  await call('POST', delta.route + '/dispatch', {role:'plan'});
  await waitFor(delta,r=>r.task.pending_plan && !r.task.live_state);
  await call('POST',delta.route+'/review-plan',{});
  const firstDelta = (await waitFor(delta,r=>r.plan_review?.state==='needs_decision')).plan_review;
  const deltaCards = rt.core.listDecisions(delta.id);
  assert.equal(deltaCards.length,1);
  const deltaBody = {reviewId:firstDelta.id,resume:true,
    answers:[{id:deltaCards[0].id,optionId:'__custom__',note:'每月末汇总'}]};
  const offsetDelta = launches.length;
  const savedDelta = await call('POST',delta.route+'/plan-choices',deltaBody);
  assert.equal(savedDelta.queued,true);
  await assert.rejects(call('POST',delta.route+'/plan-choices',deltaBody),/依据已变化/);
  const reviewedDelta = await waitFor(delta,r=>r.plan_review?.state==='ready');
  assert.notEqual(reviewedDelta.plan_review.plan_turn_id,firstDelta.plan_turn_id);
  const deltaTurns = launches.slice(offsetDelta);
  assert.deepEqual(deltaTurns.map(x=>x.session.role),['plan','review']);
  assert.ok(deltaTurns.every(x=>x.session.read_only));
  for(const item of deltaTurns) {
    assert.match(item.text,/每月末汇总/);
    assert.match(item.text,/补齐缺失条件/);
    assert.match(item.text,/查证字段是否存在/);
  }
  assert.match(deltaTurns[1].text,/上次审阅意见/);
  assert.doesNotMatch(deltaTurns[1].text,/待决：按月汇总/);
  assert.equal(rt.core.listSessions(delta.id).some(s=>s.role==='dev'),false);
  await assert.rejects(call('POST',delta.route+'/dispatch',{role:'dev',planTurnId:firstDelta.plan_turn_id}),/版本不一致/);

  // 开发交接必须保留结构化业务决定（plan_rules / plan_base），文字与结构都不能丢
  const beforeHandoff = (await call('GET', delta.route + '/context')).context;
  assert.ok(beforeHandoff.structured.plan_rules?.length >= 1, '交接前存在 plan_rules');
  await call('POST', delta.route + '/dispatch', { role: 'dev', planTurnId: reviewedDelta.plan_review.plan_turn_id });
  const deltaDelivered = await waitFor(delta, r => r.delivery?.state === 'ready');
  const afterHandoff = (await call('GET', delta.route + '/context')).context;
  assert.equal(deltaDelivered.delivery.state, 'ready');
  assert.deepEqual(afterHandoff.structured.plan_rules, beforeHandoff.structured.plan_rules);
  assert.equal(afterHandoff.structured.plan_base, beforeHandoff.structured.plan_base);
  assert.equal(afterHandoff.structured.plan_turn_id, reviewedDelta.plan_review.plan_turn_id);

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
  assert.equal(devReady.delivery.rework_count, 2);
  const devReport = (await call('GET', devAuto.route + '/sessions')).collaboration;
  assert.equal(devReport.rework_count, 2);
  assert.deepEqual(devReport.turns.map(t => t.rework_reason).filter(Boolean).sort(), ['自动测试退回','审阅退回'].sort());
  assert.equal(devReady.delivery.review.verdict, 'pass');
  assert.ok(devReady.delivery.history.some(item => item.stage === 'test' && item.state === 'failed'));
  assert.equal(launches.filter(x => x.session.task_id === devAuto.id && x.session.role === 'dev').length, 3);

  await call('POST',devAuto.route+'/rework',{deliveryId:devReady.delivery.id,diffId:devReady.delivery.diff_id,note:'人工补充校验'});
  const third = await waitFor(devAuto,r=>r.delivery?.state==='ready' && r.delivery.id!==devReady.delivery.id);
  assert.equal(third.delivery.rework_count,3);

  const configTask = await fixture('dev-config',{test:'console.log("ok")'});
  await call('POST',configTask.route+'/dispatch',{role:'dev'});
  const configResult = await waitFor(configTask,r=>r.delivery?.state==='changes_requested');
  assert.ok(configResult.delivery.config_issue);
  assert.equal(configResult.delivery.rework_count,0);
  assert.match(configResult.delivery.message,/测试命令/);

  // 第二刀：只读 plan_peer 并发盲写 + 自动合成
  await call('POST', '/api/settings', { auto_rework_rounds: 2, role_defaults: {
    plan: { agent: 'opencode', model: 'lead-model' },
    plan_peer: { agent: 'opencode', model: 'peer-model' },
    design_review: { agent: 'codex', model: 'review-model' },
    design_review_strong: { agent: 'codex', model: 'strong-model' },
    impl_review: { agent: 'opencode', model: 'impl-model' },
    review: { agent: 'opencode', model: 'review-model' }
  } });

  // 防自审：plan 与 plan_peer 同 Agent 同基名模型时强拦截
  await call('POST', '/api/settings', { role_defaults: {
    plan: { agent: 'opencode', model: 'same-model' },
    plan_peer: { agent: 'opencode', model: 'same-model' },
    design_review: { agent: 'opencode', model: 'same-model' },
    review: { agent: 'opencode', model: 'same-model' }
  } });
  const conflict = await fixture('blind-conflict');
  const conflictResponse = await fetch(rt.url + conflict.route + '/blind-plan', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  });
  assert.equal(conflictResponse.status, 400);
  assert.match((await conflictResponse.json()).error, /异构/);

  // 双方模型都留空：放行并记录 heterogeneous_warning
  await call('POST', '/api/settings', { role_defaults: {
    plan: { agent: 'opencode' },
    plan_peer: { agent: 'codex' },
    design_review: { agent: 'codex', model: 'review-model' },
    review: { agent: 'opencode', model: 'review-model' }
  } });
  const warned = await fixture('blind-warning');
  await call('POST', warned.route + '/blind-plan', {});
  const warnedDone = await waitFor(warned, r => r.plan_synthesis && !r.task.live_state);
  assert.match(warnedDone.plan_synthesis.heterogeneous_warning, /自审/);

  // 并发盲写：同一背景、互不可见、自动合成；合成可直接送审和拍板开工
  await call('POST', '/api/settings', { role_defaults: {
    plan: { agent: 'opencode', model: 'lead-model' },
    plan_peer: { agent: 'opencode', model: 'peer-model' },
    design_review: { agent: 'codex', model: 'review-model' },
    design_review_strong: { agent: 'codex', model: 'strong-model' },
    impl_review: { agent: 'opencode', model: 'impl-model' },
    review: { agent: 'opencode', model: 'review-model' }
  } });
  const blind = await fixture('blind-concurrent', {
    text: '并发盲写\n## 验收标准\n- 确认真实变更'
  });
  await call('POST', blind.route + '/blind-plan', {
    answers: [{ question: '范围', answer: '只做核心' }], note: '保留现有接口'
  });
  const blindDone = await waitFor(blind, r => r.plan_synthesis && !r.task.live_state);
  const synthesis = blindDone.plan_synthesis;
  assert.equal(synthesis.synthesizer_slot, 'plan');
  assert.equal(synthesis.synthesis_session_id, synthesis.lead_session_id);
  assert.equal(blindArrivals, 2);
  const planLaunches = launches.filter(item =>
    item.session.task_id === blind.id && item.session.role === 'plan');
  const leadLaunch = planLaunches.find(item => item.session.slot !== 'plan_peer');
  const peerLaunch = planLaunches.find(item => item.session.slot === 'plan_peer');
  assert.ok(leadLaunch && peerLaunch);
  assert.equal(leadLaunch.text, peerLaunch.text);
  assert.ok(!leadLaunch.text.includes('方案 A：') && !leadLaunch.text.includes('方案 B：'));
  assert.equal(peerLaunch.session.read_only, true);
  const synthLaunch = planLaunches.find(item =>
    item.session.slot !== 'plan_peer' && item.text.includes('【双方案逐条合成】'));
  assert.ok(synthLaunch.text.includes('## 方案 A（主控独立方案）'));
  assert.ok(synthLaunch.text.includes('## 方案 B（异构对照独立方案）'));
  assert.ok(!blindDone.task.brief.includes('## 技能：'));
  assert.ok(blindDone.task.brief.includes('只做核心'));
  assert.ok(blindDone.task.brief.includes('保留现有接口'));
  assert.equal(synthesis.heterogeneous_warning, '');
  assert.match(synthesis.synthesis_text, /合成方案/);
  assert.match(synthesis.lead_text, /方案 A/);
  assert.match(synthesis.peer_text, /方案 B/);
  const blindArtifacts = (await call('GET', blind.route + '/artifacts')).artifacts;
  assert.ok(blindArtifacts.some(item => item.kind === 'plan_synthesis'
    && item.meta.lead_text.includes('方案 A') && item.meta.peer_text.includes('方案 B')));
  const peerPlanTurn = await fetch(rt.url + blind.route + '/review-plan', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ planTurnId: synthesis.peer_turn_id })
  });
  assert.equal(peerPlanTurn.status, 400);
  const peerDispatch = await fetch(rt.url + blind.route + '/dispatch', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'dev', planTurnId: synthesis.peer_turn_id })
  });
  assert.equal(peerDispatch.status, 400);

  await call('POST', blind.route + '/review-plan', { planTurnId: synthesis.synthesis_turn_id });
  const blindReviewed = await waitFor(blind, r => r.plan_review?.state === 'ready');
  assert.equal(blindReviewed.plan_review.plan_turn_id, synthesis.synthesis_turn_id);
  assert.equal(blindReviewed.task.live_state, null);
  await call('POST', blind.route + '/dispatch', { role: 'dev', planTurnId: synthesis.synthesis_turn_id });
  const blindReady = await waitFor(blind, r => r.delivery?.state === 'ready');
  assert.match(blindReady.task.brief, /已采纳的方案[\s\S]*合成方案/);
  const blindSessions = (await call('GET', blind.route + '/sessions')).sessions
    .filter(session => session.role === 'plan');
  const blindLead = blindSessions.find(session => session.slot !== 'plan_peer');
  const blindPeer = blindSessions.find(session => session.slot === 'plan_peer');
  assert.notEqual(blindLead.id, blindPeer.id);
  assert.equal(blindPeer.turn_count, 1);
  assert.equal(blindLead.turn_count, 2);

  // 合成方案送审被打回：修订回到 Lead plan 会话，而不是 Peer 或审阅会话
  const rework = await fixture('blind-rework');
  await call('POST', rework.route + '/blind-plan', {});
  const reworkDone = await waitFor(rework, r => r.plan_synthesis && !r.task.live_state);
  const reworkSynth = reworkDone.plan_synthesis;
  await call('POST', rework.route + '/review-plan', { planTurnId: reworkSynth.synthesis_turn_id });
  const reworkReviewed = await waitFor(rework, r => r.plan_review?.state === 'ready');
  assert.equal(reworkReviewed.plan_review.rounds, 1);
  assert.ok(reworkReviewed.plan_review.history.some(item =>
    item.stage === 'plan_review' && item.must_fix === 1));
  const reworkSessions = (await call('GET', rework.route + '/sessions')).sessions;
  const reworkLead = reworkSessions.find(session => session.role === 'plan' && session.slot !== 'plan_peer');
  const reworkPeer = reworkSessions.find(session => session.role === 'plan' && session.slot === 'plan_peer');
  assert.equal(reworkLead.turn_count, 3);
  assert.equal(reworkPeer.turn_count, 1);
  assert.ok(launches.some(item => item.session.id === reworkLead.id
    && item.text.includes('设计审阅要求修订方案')));
  await call('POST', rework.route + '/dispatch', {
    role: 'dev', planTurnId: reworkReviewed.plan_review.plan_turn_id
  });
  await waitFor(rework, r => r.delivery?.state === 'ready');

  // 强模型交叉合成：合成 Turn 在 design_review_strong，仍可按合成 Turn 送审和拍板
  const strong = await fixture('blind-strong');
  await call('POST', strong.route + '/blind-plan', { strongSynthesizer: true });
  const strongDone = await waitFor(strong, r => r.plan_synthesis && !r.task.live_state);
  const strongSynthesis = strongDone.plan_synthesis;
  assert.equal(strongSynthesis.synthesizer_slot, 'design_review_strong');
  assert.notEqual(strongSynthesis.synthesis_session_id, strongSynthesis.lead_session_id);
  assert.match(strongSynthesis.synthesis_text, /强模型合成方案/);
  const strongSessions = (await call('GET', strong.route + '/sessions')).sessions;
  const strongSynthSession = strongSessions.find(session => session.id === strongSynthesis.synthesis_session_id);
  assert.equal(strongSynthSession.role, 'review');
  assert.equal(strongSynthSession.slot, 'design_review_strong');
  assert.equal(strongSynthSession.read_only, true);
  await call('POST', strong.route + '/review-plan', { planTurnId: strongSynthesis.synthesis_turn_id });
  await waitFor(strong, r => r.plan_review?.state === 'ready');
  await call('POST', strong.route + '/dispatch', { role: 'dev', planTurnId: strongSynthesis.synthesis_turn_id });
  await waitFor(strong, r => r.delivery?.state === 'ready');

  // stop / stopChain 同时中断两个并行盲写 Turn
  const stopFixture = await fixture('blind-stop', {
    text: '控制盲写\n## 验收标准\n- 确认真实变更'
  });
  await call('POST', stopFixture.route + '/blind-plan', {});
  for (let i = 0; i < 100; i++) {
    const planSessions = (await call('GET', stopFixture.route + '/sessions')).sessions
      .filter(session => session.role === 'plan');
    if (planSessions.length === 2 && planSessions.every(session => session.last_turn?.status === 'running')) break;
    await delay(20);
  }
  await call('POST', stopFixture.route + '/stop');
  let stopStatuses = [];
  for (let i = 0; i < 100; i++) {
    stopStatuses = (await call('GET', stopFixture.route + '/sessions')).sessions
      .filter(session => session.role === 'plan').map(session => session.last_turn?.status);
    if (stopStatuses.length === 2 && stopStatuses.every(status => status === 'interrupted')) break;
    await delay(20);
  }
  assert.deepEqual(stopStatuses.sort(), ['interrupted', 'interrupted']);

  const chainStop = await fixture('blind-chain-stop', {
    text: '控制盲写\n## 验收标准\n- 确认真实变更'
  });
  await call('POST', chainStop.route + '/blind-plan', {});
  for (let i = 0; i < 100; i++) {
    const planSessions = (await call('GET', chainStop.route + '/sessions')).sessions
      .filter(session => session.role === 'plan');
    if (planSessions.length === 2 && planSessions.every(session => session.last_turn?.status === 'running')) break;
    await delay(20);
  }
  await call('PATCH', chainStop.route, { autopilot: false });
  let chainStatuses = [];
  for (let i = 0; i < 100; i++) {
    chainStatuses = (await call('GET', chainStop.route + '/sessions')).sessions
      .filter(session => session.role === 'plan').map(session => session.last_turn?.status);
    if (chainStatuses.length === 2 && chainStatuses.every(status => status === 'interrupted')) break;
    await delay(20);
  }
  assert.deepEqual(chainStatuses.sort(), ['interrupted', 'interrupted']);

  // 事件流进度文案：覆盖 OpenCode / Codex 真实脱敏事件结构，确保 files 与 activity 解耦。
  {
    const wd = '/repo/app';
    assert.deepEqual(describeAgentEvent({ type: 'tool_use', part: { tool: 'read', state: { status: 'completed', input: { path: '/repo/app/src/a.py' } } } }, wd), { text: '已读取 src/a.py', tone: '' });
    assert.deepEqual(describeAgentEvent({ type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', input: { command: 'pytest tests/test_a.py' } } } }, wd), { text: '已执行 pytest tests/test_a.py', tone: '' });
    assert.deepEqual(describeAgentEvent({ type: 'tool_use', part: { tool: 'grep', state: { status: 'error', input: {} } } }, wd), { text: '检索失败', tone: 'warn' });
    assert.deepEqual(describeAgentEvent({ type: 'tool_use', part: { tool: 'openviking_read', state: { status: 'completed', input: { uri: 'viking://a/b.md' } } } }, wd), { text: '已查询记忆 viking://a/b.md', tone: '' });
    assert.deepEqual(describeAgentEvent({ type: 'retry', attempt: 2, error: { message: 'EOF' } }, wd), { text: '模型请求重试中（第 2 次）', tone: 'warn' });
    assert.deepEqual(describeAgentEvent({ type: 'text', part: { text: '文件都存在。下面核对字段。' } }, wd), { text: '文件都存在。', tone: '' });
    assert.equal(describeAgentEvent({ type: 'text', part: { text: '{"verdict":"pass"}' } }, wd), null);
    assert.deepEqual(describeAgentEvent({ type: 'item.started', item: { type: 'command_execution', command: '/bin/zsh -lc "git status --short"', status: 'in_progress' } }, wd), { text: '正在执行 git status --short', tone: '' });
    assert.deepEqual(describeAgentEvent({ type: 'item.completed', item: { type: 'command_execution', command: '/bin/zsh -lc "npm test"', status: 'completed' } }, wd), { text: '已执行 npm test', tone: '' });
    assert.deepEqual(describeAgentEvent({ type: 'item.completed', item: { type: 'file_change', status: 'completed', changes: [{ path: '/repo/app/x.js' }, { path: '/repo/app/y.js' }] } }, wd), { text: '已修改 x.js 等 2 个', tone: '' });
    assert.deepEqual(describeAgentEvent({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: '正在补充单测。' } }, wd), { text: '正在补充单测。', tone: '' });
    assert.equal(describeAgentEvent({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: '已完成全部改动。' } }, wd), null);
    assert.deepEqual(describeAgentEvent({ type: 'error', message: 'Reconnecting... 3/5 (workspace routing discovery failed)' }, wd), { text: '连接重试中（3/5）', tone: 'warn' });

    const ap = createAutopilot({ core: rt.core, runner: {} });
    const sess = { task_id: 'live_demo', role: 'dev', working_directory: wd };
    ap.agentProgress({ session: sess, files: ['x.js'], event: { type: 'item.completed', item: { type: 'file_change', status: 'completed', changes: [{ path: '/repo/app/x.js' }] } } });
    ap.agentProgress({ session: sess, files: ['x.js'], event: { type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', input: { command: 'npm test' } } } } });
    ap.agentProgress({ session: sess, files: ['x.js'], event: { type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', input: { command: 'npm test' } } } } });
    const st = ap.liveState('live_demo');
    assert.equal(st.text, '已执行 npm test');
    assert.equal(st.activity, '已执行 npm test');
    assert.deepEqual(st.files, ['x.js']);
    assert.equal(st.recent.length, 2);
  }

  // 验收待签字（ready）阶段发现验收标准不符合时，必须允许带原因退回原开发会话修复；空原因则拒绝。
  {
    const readyReject = await fixture('ready-reject', {
      text: '待签字退回测试\n## 验收标准\n- 页面导出按钮可用'
    });
    await call('POST', readyReject.route + '/dispatch', { role: 'dev' });
    const readyDetail = await waitFor(readyReject, r => r.delivery?.state === 'ready');
    const readySheet = readyDetail.delivery;
    assert.equal(readySheet.state, 'ready');
    const version = { deliveryId: readySheet.id, diffId: readySheet.diff_id };
    const note = '验收不符合：页面导出按钮可用 — 点击导出按钮无响应';
    assert.ok(version.deliveryId && version.diffId);
    await assert.rejects(
      () => call('POST', readyReject.route + '/rework', { ...version }),
      /验收不符合|退回原因/
    );
    for (const body of [
      { note }, { deliveryId: version.deliveryId, note },
      { ...version, diffId: null, note },
      { ...version, diffId: 'wrong_diff', note },
      { ...version, deliveryId: 'wrong_delivery', note }
    ]) {
      await assert.rejects(() => call('POST', readyReject.route + '/rework', body), /交付单.*版本.*变化/);
    }
    assert.equal(launches.filter(x=>x.session.task_id===readyReject.id && x.session.role==='dev').length,1);
    await call('POST', readyReject.route + '/rework', { ...version, note });
    const afterRework = await waitFor(readyReject, r => r.delivery?.state === 'ready' && r.delivery.id !== readySheet.id);
    assert.equal(afterRework.delivery.state, 'ready');
    const devSess = (await call('GET', readyReject.route + '/sessions')).sessions.find(s => s.role === 'dev');
    assert.equal(devSess.turn_count, 2);
    assert.match(devSess.last_turn.user_text, /点击导出按钮无响应/);
    // A 已经退回并产生 B 后，A 的请求（包括重放）不能启动第 3 轮。
    for (const old of [version, { deliveryId: afterRework.delivery.id, diffId: version.diffId }]) {
      await assert.rejects(() => call('POST', readyReject.route + '/rework', { ...old, note }), /交付单.*版本.*变化/);
    }
    assert.equal((await call('GET', readyReject.route + '/sessions')).sessions.find(s=>s.role==='dev').turn_count,2);
  }

  console.log('✓ 自动接力：配置测试、只读审阅、签字、失败修复、禁用、直通查证、采纳方案、方案互搏、实现互搏、双模型盲写与合成');
} finally {
  progress?.finish?.();
  progress?.advance?.();
  await rt.stop();
  fs.rmSync(root, { recursive: true, force: true });
}
