import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCore } from './core.mjs';
import { createAgentRunner } from './agent.mjs';
import { createAutopilot } from './autopilot.mjs';
import { classifyAutopilotFailure, waitWithSignal } from './autopilot-recovery.mjs';

// 1. 异常三分类单元测试
{
  const technicalSamples = [
    'Request timed out after 30000ms',
    'ETIMEDOUT connecting to upstream',
    'fetch failed: socket hang up',
    'HTTP 503 Service Unavailable',
    '429 Too Many Requests (rate limit)',
    '模型服务过载，临时失败',
    'ECONNRESET during stream'
  ];
  for (const s of technicalSamples) {
    assert.equal(classifyAutopilotFailure(s), 'technical', '应判为 technical: ' + s);
  }

  const verifiableSamples = [
    '项目测试未通过，已达自动互搏上限',
    '实现审阅仍有必改项'
  ];
  for (const s of verifiableSamples) {
    assert.equal(classifyAutopilotFailure(s), 'verifiable', '应判为 verifiable: ' + s);
  }

  const humanSamples = [
    '401 Unauthorized: invalid api key',
    '403 Forbidden',
    'Variant unavailable for model',
    '当前分支 main 受保护，请切换到工作分支',
    '本轮有归属待确认的改动，请人工核对',
    '本轮验收超出审理时间预算，已保留改动',
    '需求共识已变化，请人工核对',
    '实现审阅有业务取舍待拍板',
    '实现审阅回执无法解析，请人工核对原文',
    'Agent 执行结果未知，请核对会话',
    '某些未知业务报错',
    ''
  ];
  for (const s of humanSamples) {
    assert.equal(classifyAutopilotFailure(s), 'human', '应判为 human: ' + s);
  }
  const abortErr = new DOMException('Aborted', 'AbortError');
  assert.equal(classifyAutopilotFailure(abortErr), 'human');

  // waitWithSignal 立即响应取消
  const ac = new AbortController();
  ac.abort(new DOMException('stopped', 'AbortError'));
  await assert.rejects(() => waitWithSignal(5000, ac.signal), /stopped|AbortError/);
  await waitWithSignal(0);
}

// 2. Autopilot 技术异常自动重试、上限停止与人工异常零重试
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-recovery-'));
const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo, { recursive: true });
const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString('utf8').trim();
git('init', '-b', 'feat/recovery');
git('config', 'user.email', 'test@example.com');
git('config', 'user.name', 'Test');
fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 1;\n', 'utf8');
git('add', 'app.js');
git('commit', '-m', 'init');

const core = createCore(path.join(tmp, 'data'));
core.init();
try {
  assert.equal(core.loadSettings().auto_rework_rounds, 2, '默认自动修复上限应为 2 轮');
  assert.equal(core.loadSettings().auto_tech_retries, 2, '默认技术重试上限应为 2 次');

  core.saveSettings({
    auto_rework_rounds: 2,
    auto_tech_retries: 2,
    role_defaults: {
      plan: { agent: 'opencode', model: 'plan-m' },
      design_review: { agent: 'codex', model: 'rev-m' },
      dev: { agent: 'opencode', model: 'dev-m' },
      impl_review: { agent: 'codex', model: 'rev-m' }
    }
  });
  const project = core.addProject('p-rec');
  core.updateProject(project.id, { dirs: [{ path: repo, primary: true }] });

  let reviewScript = [];
  let reviewCalls = 0;
  const fakeAdapter = {
    kind: 'codex',
    async available() { return true; },
    async ensureSession() { return { externalSessionId: 'ext_codex' }; },
    async runTurn({ onEvent }) {
      reviewCalls++;
      const step = reviewScript.shift() || { ok: true, text: JSON.stringify({ verdict: 'pass', summary: '通过', must_fix: [], need_decision: [], optional: [] }) };
      if (!step.ok) return { exitCode: 1, error: step.error, resultText: '', externalRef: 'msg_codex' };
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { exitCode: 0, finalReason: 'stop', resultText: step.text, externalRef: 'msg_codex' };
    }
  };
  let devCalls = 0;
  const fakeOpenCode = {
    kind: 'opencode',
    async available() { return true; },
    async ensureSession({session}) { return { externalSessionId: 'ext_oc_' + session.id, created: true }; },
    async runTurn({ session, onEvent }) {
      if (session.role === 'dev') {
        devCalls++;
        fs.appendFileSync(path.join(repo, 'app.js'), '// development call ' + devCalls + '\n');
        onEvent({ type:'tool_use', part:{ tool:'write', state:{ status:'completed', input:{ path:'app.js' } } } });
        if (devCalls > 1) return { exitCode:1, error:'ECONNRESET during stream', resultText:'部分执行' };
        return { exitCode:0, finalReason:'stop', resultText:'第一轮开发完成' };
      }
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { exitCode: 0, finalReason: 'stop', resultText: '## 方案\n1. 最小改动', externalRef: 'msg_oc' };
    }
  };

  const runner = createAgentRunner({ core, adapters: [fakeAdapter, fakeOpenCode] });
  const autopilot = createAutopilot({
    core,
    runner,
    verifyQueue: null,
    currentVerification: () => ({ valid: null, verification: null }),
    reviewMaterial: () => ({ body: 'mock review material', refs: {} }),
    techRetryDelayMs: 0
  });

  async function seedPlanTask(title) {
    const task = core.add({ title, project: project.name, project_id: project.id, text: title, dev_ready: true });
    const planSession = core.createSession({ taskId: task.id, role: 'plan', agent: 'opencode', workingDirectory: repo, model: 'plan-m' });
    const started = runner.start({ sessionId: planSession.id, text: '出方案' });
    const planTurn = await started.done;
    assert.equal(planTurn.status, 'completed', 'planTurn failed: ' + planTurn.error);
    return { task, planTurn };
  }

  // 2a. 瞬时 503 + 超时各失败 1 次，第 3 次（第 2 次重试）成功过审
  {
    const { task, planTurn } = await seedPlanTask('技术异常自动重试成功');
    reviewCalls = 0;
    reviewScript = [
      { ok: false, error: 'HTTP 503 Service Unavailable' },
      { ok: false, error: 'Request timed out' },
      { ok: true, text: JSON.stringify({ verdict: 'pass', summary: '重试后通过', must_fix: [], need_decision: [], optional: [] }) }
    ];
    const { done } = autopilot.reviewPlan(task.id, { planTurnId: planTurn.id });
    await done;
    const pr = autopilot.planReview(task.id);
    assert.equal(pr.state, 'ready');
    assert.equal(pr.tech_retries, 2);
    assert.equal(reviewCalls, 3);
    assert.equal(pr.history.filter(h => h.stage === 'tech_retry').length, 2);
  }

  // 2b. 技术异常连续失败 3 次（重试 2 次耗尽），停止并标记 technical
  {
    const { task, planTurn } = await seedPlanTask('技术异常重试耗尽转人工');
    reviewCalls = 0;
    reviewScript = [
      { ok: false, error: 'ECONNRESET' },
      { ok: false, error: 'HTTP 502 Bad Gateway' },
      { ok: false, error: '429 rate limit' }
    ];
    const { done } = autopilot.reviewPlan(task.id, { planTurnId: planTurn.id });
    await done;
    const pr = autopilot.planReview(task.id);
    assert.equal(pr.state, 'blocked');
    assert.equal(pr.failure_category, 'technical');
    assert.equal(pr.tech_retries, 2);
    assert.equal(reviewCalls, 3);
    assert.match(pr.message, /技术性异常重试 2 次后仍失败/);
  }

  // 2c. 鉴权/配置等 human 异常，0 次重试立即停止
  {
    const { task, planTurn } = await seedPlanTask('鉴权错误绝不自动重试');
    reviewCalls = 0;
    reviewScript = [
      { ok: false, error: '401 Unauthorized: invalid api key' }
    ];
    const { done } = autopilot.reviewPlan(task.id, { planTurnId: planTurn.id });
    await done;
    const pr = autopilot.planReview(task.id);
    assert.equal(pr.state, 'blocked');
    assert.equal(pr.failure_category, 'human');
    assert.equal(pr.tech_retries, 0);
    assert.equal(reviewCalls, 1);
  }

  // 2d. 分类失败或过期回执必须拦截直通开发，不能落共识/创建开发会话。
  {
    const task = core.add({ title:'过期分类不得开发', project:project.name,
      project_id:project.id, text:'新要求', dev_ready:true });
    await autopilot.dispatch(task.id, {role:'dev', fastTrack:true,
      classified:Promise.resolve(null)}).done;
    assert.equal(core.listSessions(task.id).length, 0);
    assert.equal(devCalls, 0);
    assert.equal(core.getTaskContext(task.id), null);
  }

  // 2e. 自动开发返工已经写文件后断连：不得再发送同一开发命令。
  {
    core.updateProject(project.id, { test_command: 'node -e "process.exit(1)"' });
    const task = core.add({ title:'部分改动后断连', project:project.name, project_id:project.id,
      status:'doing', text:'模拟返工断连', dev_ready:true });
    const session = core.createSession({ taskId:task.id, role:'dev', agent:'opencode',
      workingDirectory:repo, model:'dev-m' });
    const first = await runner.start({ sessionId:session.id, text:'正常开发' }).done;
    assert.equal(first.status, 'completed');
    await autopilot.turnFinished({ turn:first, session, task:core.getTask(task.id) });
    const turns = core.listTurns(session.id);
    assert.equal(devCalls, 2, '首次开发 + 一次返工；绝不能盲目再次发送');
    const failed = turns.find(turn => turn.status === 'failed');
    assert.ok(failed);
    const partial = core.listArtifacts(task.id, {kind:'diff', sourceId:failed.id})[0];
    assert.equal(partial.check_state, 'unchecked');
    assert.equal(partial.meta.incomplete_turn, true);
    const sheet = autopilot.delivery(task.id);
    assert.equal(sheet.state, 'blocked');
    assert.equal(sheet.failure_category, 'human');
    assert.equal(sheet.diff_id, partial.id, '交付单引用失败回合未核验证据而非旧 Diff');
    assert.equal(sheet.test_id, null);
    assert.equal(sheet.recovery, 'inspect');
    assert.match(sheet.message, /人工核对上轮会话及工作区/);
  }

  await runner.close();
  autopilot.close();
  console.log('✓ CAB-EXP-008 autopilot 异常三分类、有限技术重试与停止边界验证通过');
} finally {
  core.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
