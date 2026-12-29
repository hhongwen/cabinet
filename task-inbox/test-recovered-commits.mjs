import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openRuntime } from './runtime.mjs';
import { apiClient, fakeAdapter, initGitRepo, mkTmp, rmDir, waitFor } from './test-helpers.mjs';

const root = mkTmp('cabinet-recovered-http-', { real: true });
const parent = path.join(root, 'project');
fs.mkdirSync(parent);

function repo(name, parentDir = parent) {
  const workspace = path.join(parentDir, name);
  const { git } = initGitRepo(workspace, {
    'source.txt': 'original',
    'notes.txt': 'committed notes',
    'check.mjs': `import assert from 'node:assert/strict';import fs from 'node:fs';
      assert.equal(fs.readFileSync('source.txt','utf8'), 'updated');
      assert.equal(fs.readFileSync('notes.txt','utf8'), 'committed notes');
      assert.equal(process.env.CABINET_TEST_SECRET, undefined);
      assert.equal(process.argv[2], 'pass'); console.log('verified immutable commit');`
  }, 'base');
  git('checkout', '-B', 'feat/test');
  const base = git('rev-parse', 'HEAD');
  const write = (file, body) => fs.writeFileSync(path.join(workspace, file), body);
  write('source.txt', 'updated');
  git('add', 'source.txt');
  git('commit', '-qm', 'existing work');
  return { workspace, base, head: git('rev-parse', 'HEAD'), git, write };
}

const [a, b, outside] = [repo('backend'), repo('web'), repo('outside', root)];
a.write('notes.txt', 'unrelated local dirty docs');
const entries = [a, b].map(({ workspace, base, head }) => ({ workspace, base, head }));

let reviews = 0, devs = 0, incompleteReview = false, rejectReview = false, reworkText = '';
let autoScenario = false, autoDev = 0, autoReview = 0, autoRepos = [], autoUncommitted = false, autoMode = 'code', autoReworkText = '';

const fake = (kind) => fakeAdapter({
  kind,
  async runTurn({ session, text, onEvent }) {
    if (session.role === 'dev') {
      devs++;
      if (autoScenario) {
        autoDev++;
        if (autoDev > 1) autoReworkText = text;
        for (const r of autoDev === 1 ? autoRepos : [autoRepos[0]]) {
          r.write('auto.txt', 'round ' + autoDev);
          onEvent({ type: 'tool_use', part: { tool: 'write', state: { status: 'completed', input: { filePath: path.join(r.workspace, 'auto.txt') } } } });
          if (!autoUncommitted) { r.git('add', 'auto.txt'); r.git('commit', '-qm', 'auto round ' + autoDev); }
        }
        return { exitCode: 0, resultText: '已修改指定仓库', finalReason: 'stop' };
      }
      if (text.includes('修复已确认的交付问题')) {
        reworkText = text;
        b.write('extra.txt', 'follow-up fix');
        b.write('notes.txt', 'mixed uncommitted docs, must remain');
        b.git('add', 'extra.txt');
        b.git('commit', '-qm', 'follow up');
      }
      return { exitCode: 0, resultText: '已完成两个独立 Git 仓库提交', finalReason: 'stop' };
    }
    assert.deepEqual([kind, session.read_only], ['codex', true]);
    assert.match(text, /repo-1/);
    assert.match(text, /repo-2/);
    for (const name of ['repo-1', 'repo-2']) {
      assert.equal(fs.readFileSync(path.join(session.working_directory, name, 'source.txt'), 'utf8'), 'updated');
      assert.equal(fs.readFileSync(path.join(session.working_directory, name, 'notes.txt'), 'utf8'), 'committed notes');
    }
    const revHead = (name) => execFileSync('git', ['-C', path.join(session.working_directory, name), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (autoScenario) {
      autoReview++;
      if (autoReview === 2) {
        assert.match(text, /上轮未关闭 must_fix：.*(补齐边界|实际环境验证|漏跑).*\n本轮增量/);
        assert.match(text, /新增阻断须说明/);
      }
      const summary = autoRepos.map((_, i) => `repo-${i + 1}:${revHead('repo-' + (i + 1))} 核对`).join('；');
      const reject = autoReview === 1 && autoMode !== 'assertion';
      const mustText = autoMode === 'config' ? '[配置] 漏跑测试' : ['environment', 'env-freeze'].includes(autoMode) ? '[环境] 实际环境验证尚未完成' : '[代码] 补齐边界';
      return {
        exitCode: 0, finalReason: 'completed',
        resultText: JSON.stringify({
          verdict: reject ? 'changes_requested' : 'pass', summary,
          must_fix: reject ? [{ severity: 'blocker', file: 'repo-1/auto.txt', summary: mustText }] : [], need_decision: [], optional: []
        })
      };
    }
    const summary = (incompleteReview ? ['repo-1'] : ['repo-1', 'repo-2']).map(n => `${n}:${revHead(n)} 核对通过`).join('；');
    reviews++;
    return {
      exitCode: 0, finalReason: 'completed',
      resultText: JSON.stringify({
        verdict: rejectReview ? 'changes_requested' : 'pass',
        items: rejectReview ? [{ severity: 'blocker', file: 'repo-2/source.txt', summary: '修复边界' }] : [], summary
      })
    };
  }
});

const rt = await openRuntime({
  dataDir: path.join(root, 'data'), port: 46529, log: () => {},
  startOptions: { ports: [46529], adapters: [fake('opencode'), fake('codex')], summarize: false }
});
const rawCall = apiClient(rt.url);
const call = (method, target, body, expected = 200) => rawCall(method, target, body, { expected });
const testTargets = (rows) => rows.map(([r, command]) => ({ workspace: r.workspace, command }));
const waitDelivery = (taskId, pred, timeoutMs = 20000) => waitFor(async () => {
  const d = (await call('GET', `/api/tasks/${taskId}/delivery`)).delivery;
  return d && pred(d) ? d : null;
}, { timeoutMs, intervalMs: 50 });

try {
  process.env.CABINET_TEST_SECRET = 'synthetic-secret-do-not-leak';
  await call('POST', '/api/settings', { role_defaults: { impl_review: { agent: 'codex' } } });
  const project = await call('POST', '/api/projects', { name: 'Project', dirs: [{ path: parent, primary: true }], test_targets: testTargets([[a, 'node check.mjs pass']]) });
  const task = rt.core.add({ title: 'Existing two repo work', project_id: project.id, status: 'doing' });
  rt.core.patch(task.id, { status: 'doing', autopilot: true });
  rt.core.saveTaskContext(task.id, { body: '## 验收标准\n- 两个仓库提交均核对', expectedVersion: 0 });
  const dev = rt.core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: parent });
  await call('POST', `/api/sessions/${dev.id}/turns`, { text: '完成已有代码' }, 202);
  const base = '/api/tasks/' + task.id;
  let sheet = await waitDelivery(task.id, d => d.state === 'blocked' && !d.diff_id);

  const preview = (repositories = entries, expected = 200) => call('POST', base + '/preview-recovered-commits', { deliveryId: sheet.id, repositories }, expected);
  const register = (token = selected.token, acknowledged = true, repositories = entries, expected = 200) => call('POST', base + '/register-recovered-commits', {
    deliveryId: sheet.id, repositories, token, acknowledged, allRepositoriesConfirmed: true
  }, expected);

  const alias = path.join(parent, 'alias');
  fs.symlinkSync(outside.workspace, alias);
  for (const bad of [
    [{ workspace: outside.workspace, base: outside.base, head: outside.head }],
    [{ workspace: alias, base: outside.base, head: outside.head }],
    [{ ...entries[0], head: a.base }],
    [{ ...entries[0], head: 'HEAD' }],
    [{ ...entries[0], workspace: parent }]
  ]) await preview(bad, 400);

  a.write('source.txt', 'overlapping dirty');
  await preview(entries, 400);
  a.write('source.txt', 'updated');
  const selected = await preview();
  assert.deepEqual(selected.repositories[0].unrelated_dirty, ['notes.txt']);
  assert.ok(selected.repositories[1].test_error);
  assert.match(selected.patch, /repo-1\/source\.txt/);
  assert.match(selected.patch, /repo-2\/source\.txt/);

  await register('invalid', true, entries, 400);
  await register(selected.token, false, entries, 400);
  await call('POST', base + '/register-recovered-commits', { deliveryId: sheet.id, repositories: entries, token: selected.token, acknowledged: true }, 400);
  const registered = await register();
  sheet = await waitDelivery(task.id, d => d.diff_id === registered.diff_id);
  assert.deepEqual([sheet.recovered.repos.length, !sheet.recovered.testsOk, !sheet.recovered.reviewOk], [2, true, true]);

  const run = async () => {
    const prev = sheet.id;
    await call('POST', base + '/run-recovered-delivery', { deliveryId: sheet.id, diffId: sheet.diff_id }, 202);
    sheet = await waitDelivery(task.id, d => d.id !== prev && ['blocked', 'ready'].includes(d.state));
  };
  await call('POST', base + '/sign-off', { acknowledgedDeliveryId: sheet.id }, 400);
  await call('POST', base + '/review-policies', { acceptance: '两个仓库须核对', autoClose: true, requireDiff: false, requireTest: false, maxRounds: 2 });
  const early = await call('POST', base + '/review/start', {});
  assert.notEqual(early.review.status, 'closed');
  await call('POST', `/api/reviews/${early.review.id}/decision`, { decision: 'approve' }, 400);
  await call('POST', base + '/test-evidence', { diffArtifactId: sheet.diff_id, command: 'node check.mjs pass', exitCode: 0, log: 'manual' });

  await run();
  assert.deepEqual([!sheet.recovered.testsOk, reviews, !!sheet.recovered.tests[0].ok, !sheet.recovered.tests[1].ok], [true, 0, true, true]);
  await preview([entries[0]], 400);
  await register(selected.token, true, [entries[0]], 400);

  await call('PATCH', `/api/projects/${project.id}`, { test_targets: testTargets([[a, 'node check.mjs pass'], [b, 'node check.mjs fail']]) });
  await run();
  assert.deepEqual([!sheet.recovered.testsOk, sheet.recovered.tests[1].exit_code, reviews], [true, 1, 0]);
  await call('PATCH', `/api/projects/${project.id}`, { test_targets: testTargets([[a, 'node check.mjs pass'], [b, 'node check.mjs pass']]) });
  incompleteReview = true;
  await run();
  assert.deepEqual([!!sheet.recovered.testsOk, !sheet.recovered.reviewOk, reviews], [true, true, 1]);
  await call('POST', base + '/sign-off', { acknowledgedDeliveryId: sheet.id }, 400);

  incompleteReview = false;
  await run();
  assert.deepEqual([sheet.state, !!sheet.recovered.testsOk, !!sheet.recovered.reviewOk, reviews, devs, sheet.dev_session_id, a.git('rev-parse', 'HEAD')],
    ['ready', true, true, 2, 1, dev.id, a.head]);
  assert.equal(fs.readFileSync(path.join(a.workspace, 'notes.txt'), 'utf8'), 'unrelated local dirty docs');

  await call('PATCH', `/api/projects/${project.id}`, { test_targets: testTargets([[a, 'node check.mjs pass'], [b, 'node check.mjs fail']]) });
  await call('POST', base + '/sign-off', { acknowledgedDeliveryId: sheet.id }, 400);
  await call('PATCH', `/api/projects/${project.id}`, { test_targets: testTargets([[a, 'node check.mjs pass'], [b, 'node check.mjs pass']]) });

  rejectReview = true;
  await run();
  assert.deepEqual([sheet.state, !!sheet.recovered_rework_required, !!sheet.recovered.testsOk, !sheet.recovered.reviewOk, reviews], ['blocked', true, true, true, 3]);
  await call('POST', base + '/run-recovered-delivery', { deliveryId: sheet.id, diffId: sheet.diff_id }, 400);
  await register((await preview()).token, true, entries, 400);
  await call('POST', base + '/sign-off', { acknowledgedDeliveryId: sheet.id }, 400);
  await call('POST', base + '/rework', { deliveryId: 'stale', diffId: sheet.diff_id, reviewItems: ['r1'] }, 400);
  await call('POST', base + '/rework', { deliveryId: sheet.id, diffId: 'stale', reviewItems: ['r1'] }, 400);

  await call('PATCH', `/api/projects/${project.id}`, { test_targets: testTargets([[a, 'node check.mjs pass extra'], [b, 'node check.mjs pass']]) });
  await register((await preview()).token);
  sheet = await waitDelivery(task.id, d => d.diff_id !== registered.diff_id);
  await run();
  assert.ok(sheet.repeated_findings.length && !sheet.config_changed);
  await call('POST', base + '/run-recovered-delivery', { deliveryId: sheet.id, diffId: sheet.diff_id }, 400);

  const oldSheet = sheet.id;
  b.write('notes.txt', 'preexisting dirty docs');
  await call('POST', base + '/rework', { deliveryId: sheet.id, diffId: sheet.diff_id, reviewItems: [sheet.review.items[0].id], note: '补充隔离验证' }, 202);
  sheet = await waitDelivery(task.id, d => d.id !== oldSheet && d.state === 'blocked');
  assert.deepEqual([sheet.rework_count, devs, sheet.dev_session_id], [1, 2, dev.id]);
  assert.match(reworkText, /repo-2.*web/);
  assert.match(reworkText, /修复边界/);
  assert.match(reworkText, /补充隔离验证/);

  const nextHead = b.git('rev-parse', 'HEAD');
  assert.notEqual(nextHead, b.head);
  await call('POST', base + '/preview-recovered-commits', { deliveryId: sheet.id, repositories: entries }, 400);
  rejectReview = false;
  const shortened = [entries[0], { ...entries[1], base: b.head, head: nextHead }];
  await preview(shortened, 400);
  await register(selected.token, true, shortened, 400);
  const extended = [entries[0], { ...entries[1], head: nextHead }];
  assert.deepEqual([sheet.recovery_committed_only, sheet.recovery_required], [true, extended]);
  const fresh = await preview(sheet.recovery_required);
  assert.ok(fresh.repositories[1].unrelated_dirty.includes('notes.txt') && !fresh.repositories[1].files.includes('notes.txt'));
  assert.equal(fs.readFileSync(path.join(b.workspace, 'notes.txt'), 'utf8'), 'mixed uncommitted docs, must remain');

  const next = await register(fresh.token, true, extended);
  sheet = await waitDelivery(task.id, d => d.diff_id === next.diff_id);
  await run();
  assert.deepEqual([sheet.state, !!sheet.recovered.testsOk, !!sheet.recovered.reviewOk, reviews], ['ready', true, true, 5]);
  for (const item of sheet.acceptance) {
    await call('POST', `/api/reviews/${sheet.review_id}/acceptance`, { itemId: item.id, deliveryId: sheet.id, mode: 'manual' });
  }
  await call('POST', base + '/sign-off', { acknowledgedDeliveryId: 'wrong' }, 400);
  await call('POST', base + '/sign-off', { acknowledgedDeliveryId: sheet.id });
  assert.deepEqual([rt.core.getTask(task.id).status, devs], ['done', 2]);
  console.log('✓ 已有多仓库提交补录、权限与版本校验、隔离测试、聚合审阅、签字，以及原仓库无修改');

  for (const scenario of ['committed', 'uncommitted', 'environment', 'env-freeze', 'assertion', 'config']) {
    const uncommitted = scenario === 'uncommitted';
    autoUncommitted = uncommitted; autoMode = scenario; autoDev = 0; autoReview = 0; autoReworkText = '';
    const parentAuto = path.join(root, scenario + '-project');
    fs.mkdirSync(parentAuto);
    autoRepos = [repo('backend', parentAuto), repo('web', parentAuto)];
    autoRepos[0].write('notes.txt', 'unrelated local dirty docs');
    autoScenario = true;
    await call('POST', '/api/settings', { auto_rework_rounds: 1, role_defaults: { impl_review: { agent: 'codex' } } });
    const autoProject = await call('POST', '/api/projects', {
      name: scenario + ' project', dirs: [{ path: parentAuto, primary: true }],
      test_targets: autoRepos.map((r, i) => ({
        workspace: r.workspace,
        command: scenario === 'assertion' && i === 0
          ? "node check.mjs pass && node -e \"require('node:assert/strict').equal(require('node:fs').readFileSync('auto.txt','utf8'),'round 2')\""
          : 'node check.mjs pass'
      }))
    });
    const suggestions = await call('GET', `/api/projects/${autoProject.id}/test-suggestions`);
    assert.equal(suggestions.repositories.length, 2);
    assert.ok(suggestions.repositories.every(r => r.configured));
    const autoTask = rt.core.add({ title: 'automatic multi repo delivery', project_id: autoProject.id, status: 'doing' });
    rt.core.patch(autoTask.id, { status: 'doing', autopilot: true });
    rt.core.saveTaskContext(autoTask.id, { body: '## 验收标准\n- 两个仓库自动收集', expectedVersion: 0 });
    const autoSession = rt.core.createSession({ taskId: autoTask.id, role: 'dev', agent: 'opencode', workingDirectory: parentAuto });
    await call('POST', `/api/sessions/${autoSession.id}/turns`, { text: '开始多仓开发' }, 202);
    const url = '/api/tasks/' + autoTask.id;
    let autoSheet = await waitDelivery(autoTask.id, d => d.state === 'ready'
      || (['environment', 'env-freeze', 'config'].includes(scenario) && d.review?.verdict === 'changes_requested'), 30000);

    if (scenario === 'config') {
      assert.deepEqual([autoDev, !!autoSheet.config_issue, !autoSheet.config_changed], [1, true, true]);
      const input = { deliveryId: autoSheet.id, diffId: autoSheet.diff_id };
      await call('POST', url + '/run-recovered-delivery', input, 400);
      await call('PATCH', `/api/projects/${autoProject.id}`, { test_targets: autoRepos.map(r => ({ workspace: r.workspace, command: 'node check.mjs pass updated' })) });
      assert.ok((await call('GET', url + '/delivery')).delivery.config_changed);
      await call('POST', url + '/run-recovered-delivery', input, 202);
      autoSheet = await waitDelivery(autoTask.id, d => d.id !== input.deliveryId);
      assert.deepEqual([autoSheet.state, autoSheet.diff_id, autoDev, autoReview], ['ready', input.diffId, 1, 2]);
      console.log('✓ 配置退回不派工，同一补录版本可重跑');
      continue;
    }
    if (scenario === 'env-freeze') {
      assert.ok(autoSheet.environment_pending && !autoSheet.recovered_rework_required);
      await call('POST', url + '/sign-off', { acknowledgedDeliveryId: autoSheet.id }, 400);
      const frozenRes = await call('POST', url + '/sign-off', { acknowledgedDeliveryId: autoSheet.id, acceptEnvironmentPending: true, note: '代码已冻，先去 UAT 实测' }, 200);
      const afterSheet = (await call('GET', url + '/delivery')).delivery;
      const reviewCase = rt.core.getReviewCase(afterSheet.review_id);
      const waivedItems = Object.values(reviewCase?.acceptance_checks || {}).filter(c => c?.mode === 'waived');
      assert.deepEqual([
        !!frozenRes.frozen, rt.core.getTask(autoTask.id).status, !!afterSheet.review_id,
        afterSheet.state, !!afterSheet.code_frozen, !!afterSheet.environment_pending, waivedItems.length
      ], [true, 'doing', true, 'blocked', true, true, 0]);
      await call('POST', url + '/sign-off', { acknowledgedDeliveryId: afterSheet.id }, 400);
      await call('POST', url + '/uat', { deliveryId: afterSheet.id, diffId: afterSheet.diff_id, result: 'passed', note: '冻结后实测：UAT 环境与当前版本一致，测试记录 fixture 2026-12-29 全部通过。' }, 200);
      const readySheet = await waitDelivery(autoTask.id, d => d.state === 'ready', 30000);
      assert.deepEqual([readySheet.state, readySheet.diff_id, rt.core.getTask(autoTask.id).status], ['ready', afterSheet.diff_id, 'doing']);
      console.log('✓ 仅剩环境项时，冻结代码不关单、不豁免未测项，补录实测证据后可正常继续审阅');
      continue;
    }
    if (scenario === 'environment') {
      assert.ok(autoSheet.environment_pending && !autoSheet.recovered_rework_required);
      await delay(500);
      assert.deepEqual([autoDev, autoReview, autoSheet.state, !!autoSheet.recovered.testsOk, !autoSheet.recovered.reviewOk], [1, 1, 'blocked', true, true]);
      await call('POST', url + '/sign-off', { acknowledgedDeliveryId: autoSheet.id }, 400);
      await call('POST', url + '/run-recovered-delivery', { deliveryId: autoSheet.id, diffId: autoSheet.diff_id }, 400);
      const envDiff = autoSheet.diff_id;
      await call('POST', url + '/uat', { deliveryId: autoSheet.id, diffId: envDiff, result: 'passed', note: '隔离模拟验收：Windows 测试环境，当前交付版本，测试记录 fixture 2026-12-23，5 项断言通过。' }, 200);
      autoSheet = await waitDelivery(autoTask.id, d => d.state === 'ready', 30000);
      assert.deepEqual([autoSheet.state, autoSheet.diff_id, autoDev, autoReview, !!autoSheet.recovered.reviewOk], ['ready', envDiff, 1, 2, true]);
      const evidenceArt = rt.core.listArtifacts(autoTask.id, { kind: 'environment_evidence' })[0];
      assert.ok(evidenceArt);
      fs.appendFileSync(rt.core.artifactPath(evidenceArt.id), 'changed');
      await call('POST', url + '/sign-off', { acknowledgedDeliveryId: autoSheet.id }, 400);
      console.log('✓ 环境验收阻断，不重复派工；补充新证据，同版本继续审阅；篡改证据不可签字');
      continue;
    }
    assert.deepEqual([autoSheet?.state, autoDev, autoReview], ['ready', 2, scenario === 'assertion' ? 1 : 2]);
    assert.equal(JSON.parse(rt.core.conn().get('SELECT metrics FROM session_turns WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1', [autoSession.id]).metrics).rework_reason, scenario === 'assertion' ? '自动测试退回' : '审阅退回');
    if (uncommitted) assert.match(autoReworkText, /隔离快照合成提交，不存在于原仓/);
    assert.deepEqual([autoSheet.dev_session_id, autoSheet.recovered.repos.length, !!autoSheet.recovered.testsOk, !!autoSheet.recovered.reviewOk], [autoSession.id, 2, true, true]);
    assert.deepEqual(autoSheet.recovered.repos.map(r => r.base), autoRepos.map(r => r.head));
    if (uncommitted) {
      assert.ok(autoSheet.recovered.repos.every(r => r.snapshot_artifact));
      assert.deepEqual(autoRepos.map(r => r.git('rev-parse', 'HEAD')), autoRepos.map(r => r.head));
      assert.equal(fs.readFileSync(path.join(autoRepos[0].workspace, 'auto.txt'), 'utf8'), 'round 2');
      autoRepos[0].write('auto.txt', 'post-review change');
      assert.equal((await call('GET', url + '/delivery')).delivery.recovered.testsOk, false);
    } else assert.equal(autoSheet.recovered.repos[0].head, autoRepos[0].git('rev-parse', 'HEAD'));
    assert.equal(fs.readFileSync(path.join(autoRepos[0].workspace, 'notes.txt'), 'utf8'), 'unrelated local dirty docs');
    console.log('✓ ' + (scenario === 'assertion' ? '明确测试断言失败自动返工' : uncommitted ? '未提交自动多仓采集' : '已提交自动多仓采集') + '、隔离测试、原会话继续、聚合复验：零手工补录');
  }
} finally {
  delete process.env.CABINET_TEST_SECRET;
  await rt.stop();
  rmDir(root);
}
