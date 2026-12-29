import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createAgentRunner } from './agent.mjs';
import { createAutopilot } from './autopilot.mjs';
import { classifyAutopilotFailure, waitWithSignal } from './autopilot-recovery.mjs';
import { fakeAdapter, initGitRepo, mkTmp, openCore, rmDir } from './test-helpers.mjs';

// 1. 异常三分类单元测试
const samples = {
  technical: [
    'Request timed out after 30000ms', 'ETIMEDOUT connecting to upstream',
    'fetch failed: socket hang up', 'HTTP 503 Service Unavailable',
    '429 Too Many Requests (rate limit)', '模型服务过载，临时失败', 'ECONNRESET during stream'
  ],
  verifiable: ['项目测试未通过，已达自动互搏上限', '实现审阅仍有必改项'],
  human: [
    '401 Unauthorized: invalid api key', '403 Forbidden', 'Variant unavailable for model',
    '当前分支 main 受保护，请切换到工作分支', '本轮有归属待确认的改动，请人工核对',
    '本轮验收超出审理时间预算，已保留改动', '需求共识已变化，请人工核对',
    '实现审阅有业务取舍待拍板', '实现审阅回执无法解析，请人工核对原文',
    'Agent 执行结果未知，请核对会话', '某些未知业务报错', ''
  ]
};
for (const [cat, list] of Object.entries(samples)) {
  for (const s of list) assert.equal(classifyAutopilotFailure(s), cat, `应判为 ${cat}: ${s}`);
}
assert.equal(classifyAutopilotFailure(new DOMException('Aborted', 'AbortError')), 'human');
const ac = new AbortController();
ac.abort(new DOMException('stopped', 'AbortError'));
await assert.rejects(() => waitWithSignal(5000, ac.signal), /stopped|AbortError/);
await waitWithSignal(0);

// 2. Autopilot 技术异常自动重试、上限停止与人工异常零重试
const tmp = mkTmp('cabinet-recovery-');
const repo = path.join(tmp, 'repo');
const { git } = initGitRepo(repo, { 'app.js': 'export const v = 1;\n' }, 'init');
git('checkout', '-B', 'feat/recovery');
const { core, cleanup } = openCore('cabinet-recovery-db-', { dir: path.join(tmp, 'data') });

try {
  assert.deepEqual([core.loadSettings().auto_rework_rounds, core.loadSettings().auto_tech_retries], [2, 2]);
  core.saveSettings({
    auto_rework_rounds: 2, auto_tech_retries: 2,
    role_defaults: {
      plan: { agent: 'opencode', model: 'plan-m' }, design_review: { agent: 'codex', model: 'rev-m' },
      dev: { agent: 'opencode', model: 'dev-m' }, impl_review: { agent: 'codex', model: 'rev-m' }
    }
  });
  const project = core.addProject('p-rec');
  core.updateProject(project.id, { dirs: [{ path: repo, primary: true }] });

  let reviewScript = [], reviewCalls = 0, devCalls = 0;
  const passJson = JSON.stringify({ verdict: 'pass', summary: '重试后通过', must_fix: [], need_decision: [], optional: [] });
  const runner = createAgentRunner({
    core,
    adapters: [
      fakeAdapter({
        kind: 'codex',
        async runTurn({ onEvent }) {
          reviewCalls++;
          const step = reviewScript.shift() || { ok: true, text: passJson };
          if (!step.ok) return { exitCode: 1, error: step.error, resultText: '', externalRef: 'msg_codex' };
          onEvent({ type: 'step_finish', part: { reason: 'stop' } });
          return { exitCode: 0, finalReason: 'stop', resultText: step.text, externalRef: 'msg_codex' };
        }
      }),
      fakeAdapter({
        kind: 'opencode',
        async runTurn({ session, onEvent }) {
          if (session.role === 'dev') {
            devCalls++;
            fs.appendFileSync(path.join(repo, 'app.js'), '// development call ' + devCalls + '\n');
            onEvent({ type: 'tool_use', part: { tool: 'write', state: { status: 'completed', input: { path: 'app.js' } } } });
            if (devCalls > 1) return { exitCode: 1, error: 'ECONNRESET during stream', resultText: '部分执行' };
            return { exitCode: 0, finalReason: 'stop', resultText: '第一轮开发完成' };
          }
          onEvent({ type: 'step_finish', part: { reason: 'stop' } });
          return { exitCode: 0, finalReason: 'stop', resultText: '## 方案\n1. 最小改动', externalRef: 'msg_oc' };
        }
      })
    ]
  });
  const autopilot = createAutopilot({
    core, runner, verifyQueue: null,
    currentVerification: () => ({ valid: null, verification: null }),
    reviewMaterial: () => ({ body: 'mock review material', refs: {} }),
    techRetryDelayMs: 0
  });

  async function seedPlanTask(title) {
    const task = core.add({ title, project: project.name, project_id: project.id, text: title, dev_ready: true });
    const planSession = core.createSession({ taskId: task.id, role: 'plan', agent: 'opencode', workingDirectory: repo, model: 'plan-m' });
    const planTurn = await runner.start({ sessionId: planSession.id, text: '出方案' }).done;
    assert.equal(planTurn.status, 'completed', 'planTurn failed: ' + planTurn.error);
    return { task, planTurn };
  }

  // 2a-2c. 技术异常重试成功 / 耗尽转人工 / 鉴权错误零重试
  for (const [title, script, expectState, expectCat, expectRetries, expectCalls, extra] of [
    ['技术异常自动重试成功', [
      { ok: false, error: 'HTTP 503 Service Unavailable' },
      { ok: false, error: 'Request timed out' },
      { ok: true, text: passJson }
    ], 'ready', undefined, 2, 3, (pr) => assert.equal(pr.history.filter(h => h.stage === 'tech_retry').length, 2)],
    ['技术异常重试耗尽转人工', [
      { ok: false, error: 'ECONNRESET' },
      { ok: false, error: 'HTTP 502 Bad Gateway' },
      { ok: false, error: '429 rate limit' }
    ], 'blocked', 'technical', 2, 3, (pr) => assert.match(pr.message, /技术性异常重试 2 次后仍失败/)],
    ['鉴权错误绝不自动重试', [{ ok: false, error: '401 Unauthorized: invalid api key' }], 'blocked', 'human', 0, 1, null]
  ]) {
    const { task, planTurn } = await seedPlanTask(title);
    reviewCalls = 0;
    reviewScript = [...script];
    await autopilot.reviewPlan(task.id, { planTurnId: planTurn.id }).done;
    const pr = autopilot.planReview(task.id);
    assert.deepEqual([pr.state, pr.tech_retries, reviewCalls], [expectState, expectRetries, expectCalls]);
    if (expectCat) assert.equal(pr.failure_category, expectCat);
    if (extra) extra(pr);
  }

  // 2d. 分类失败或过期回执拦截直通开发
  {
    const task = core.add({ title: '过期分类不得开发', project: project.name, project_id: project.id, text: '新要求', dev_ready: true });
    await autopilot.dispatch(task.id, { role: 'dev', fastTrack: true, classified: Promise.resolve(null) }).done;
    assert.deepEqual([core.listSessions(task.id).length, devCalls, core.getTaskContext(task.id)], [0, 0, null]);
  }

  // 2e. 自动开发返工写文件后断连：不得盲目重发
  {
    core.updateProject(project.id, { test_command: 'node -e "process.exit(1)"' });
    const task = core.add({ title: '部分改动后断连', project: project.name, project_id: project.id, status: 'doing', text: '模拟返工断连', dev_ready: true });
    const session = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: repo, model: 'dev-m' });
    const first = await runner.start({ sessionId: session.id, text: '正常开发' }).done;
    assert.equal(first.status, 'completed');
    await autopilot.turnFinished({ turn: first, session, task: core.getTask(task.id) });
    assert.equal(devCalls, 2, '首次开发 + 一次返工；绝不能盲目再次发送');
    const failed = core.listTurns(session.id).find(t => t.status === 'failed');
    assert.ok(failed);
    const partial = core.listArtifacts(task.id, { kind: 'diff', sourceId: failed.id })[0];
    assert.deepEqual([partial.check_state, partial.meta.incomplete_turn], ['unchecked', true]);
    const sheet = autopilot.delivery(task.id);
    assert.deepEqual([sheet.state, sheet.failure_category, sheet.diff_id, sheet.test_id, sheet.recovery], ['blocked', 'human', partial.id, null, 'inspect']);
    assert.match(sheet.message, /人工核对上轮会话及工作区/);
  }

  await runner.close();
  autopilot.close();
  console.log('✓ CAB-EXP-008 autopilot 异常三分类、有限技术重试与停止边界验证通过');
} finally {
  cleanup();
  rmDir(tmp);
}
