// test-auto-review.mjs —— 自动送审监听器（不是只测单函数）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openRuntime } from './runtime.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-auto-review-'));
const data = path.join(tmp, 'data');
const repo = path.join(tmp, 'repo');
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'feat/test']);
execFileSync('git', ['-C', repo, 'config', 'user.email', 'auto@example.com']);
execFileSync('git', ['-C', repo, 'config', 'user.name', 'Auto']);
execFileSync('git', ['-C', repo, 'add', '-A']);
execFileSync('git', ['-C', repo, 'commit', '-qm', 'baseline']);

const fakeCodex = {
  kind: 'codex',
  async available() { return true; },
  async ensureSession({ session }) {
    return { externalSessionId: session.external_session_id || 'thread_auto_1', created: !session.external_session_id };
  },
  async runTurn({ onEvent, session }) {
    if (session.read_only !== true) throw new Error('自动审阅必须只读');
    const resultText = JSON.stringify({ verdict: 'pass', items: [] });
    onEvent({ type: 'thread.started', thread_id: 'thread_auto_1' });
    onEvent({ type: 'item.completed', item: { type: 'agent_message', text: resultText } });
    onEvent({ type: 'turn.completed' });
    return { externalRef: 'thread_auto_1', resultText, exitCode: 0, finalReason: 'completed' };
  },
  async exportSession() { throw new Error('no export'); }
};
const fake = {
  kind: 'opencode',
  async available() { return true; },
  async ensureSession({ session }) {
    return { externalSessionId: session.external_session_id || 'ses_auto_1', created: !session.external_session_id };
  },
  async runTurn({ text, session, onEvent }) {
    if (text.includes('AUTO_DIFF')) {
      const filePath = path.join(session.working_directory, 'base.txt');
      fs.appendFileSync(filePath, 'auto\n', 'utf8');
      onEvent({ type: 'tool_use', part: { tool: 'edit', state: { status: 'completed', input: { filePath } } } });
    }
    if (text.includes('UNATTRIBUTED')) {
      fs.writeFileSync(path.join(session.working_directory, 'changed-by-unknown.txt'), 'unknown\n');
    }
    onEvent({ type: 'step_start', part: { messageID: 'msg_auto_1' } });
    onEvent({ type: 'text', text: '收到', part: {} });
    onEvent({ type: 'step_finish', part: { reason: 'stop' } });
    return { externalRef: 'msg_auto_1', resultText: '收到', exitCode: 0, finalReason: 'stop' };
  },
  async exportSession() {
    return { outcome: 'succeeded', status: 'idle', lastText: '', messageCount: 0, messages: [] };
  }
};

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

const rt = await openRuntime({
  dataDir: data, port: 46510,
  startOptions: { ports: [46510], adapters: [fake, fakeCodex], summarize: false },
  log: () => {}
});
const base = rt.url;
async function call(method, url, body) {
  const r = await fetch(base + url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(method + ' ' + url + ' -> ' + r.status + ' ' + JSON.stringify(d));
  return d;
}
try {
  const project = await call('POST', '/api/projects', {
    name: '自动送审项目', dirs: [{ path: repo, primary: true }]
  });
  const task = await call('POST', '/api/tasks', {
    classify: false, project: project.name, project_id: project.id,
    title: '自动送审', category: '开发'
  });
  await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '目标：自动送审\n\n## 验收标准\n- 确认变更', expectedVersion: 0
  });
  const dev = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'dev', agent: 'opencode', working_directory: repo
  });
  const review = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'review', agent: 'codex', working_directory: repo
  });
  await call('PATCH', '/api/tasks/' + encodeURIComponent(task.id), {
    auto_review_session_id: review.session.id
  });
  fs.appendFileSync(path.join(repo, 'base.txt'), 'pre-existing\n');
  for (const text of ['只是回复', 'UNATTRIBUTED 期间出现其他变化']) {
    const started = await call('POST', '/api/sessions/' + encodeURIComponent(dev.session.id) + '/turns', { text });
    await startedTurnFinished(started.turn.id);
  }
  async function startedTurnFinished(id) {
    for (let i = 0; i < 80; i++) {
      if (rt.core.getTurn(id)?.status === 'completed') return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('开发轮未完成: ' + id);
  }
  const skipped = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
  ok('无本轮变更和来源未确认的改动均不自动送审', skipped.handoffs.length === 0, JSON.stringify(skipped.handoffs));
  const taskPath = '/api/tasks/' + encodeURIComponent(task.id);
  await call('POST', taskPath + '/dispatch', {
    role: 'dev', answers: [{ question: '要做什么', answer: 'AUTO_DIFF 生成改动' }]
  });
  let handoff = null;
  for (let i = 0; i < 40; i++) {
    const r = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
    handoff = (r.handoffs || []).find((h) => h.role === 'review');
    if (handoff && handoff.status === 'delivered') break;
    await new Promise((res) => setTimeout(res, 200));
  }
  ok('自动送审监听器产生 review handoff', handoff?.role === 'review', JSON.stringify(handoff));
  ok('自动送审 delivered', handoff?.status === 'delivered', String(handoff?.status));
  ok('自动送审材料包含本轮 Diff', /diff --git a\/base\.txt b\/base\.txt/.test(handoff?.body || ''));
  const all = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
  ok('重复触发不重复送审', (all.handoffs || []).filter((h) => h.role === 'review').length === 1);
  const detail = await call('GET', taskPath);
  ok('交办写入澄清并开始开发', detail.task.status === 'doing' && detail.task.brief.includes('要做什么'));
  ok('未配测试命令仍生成待人工确认的交付单', detail.delivery?.state === 'ready' && !detail.delivery?.test_id,
    JSON.stringify(detail.delivery));
  const file = await call('GET', taskPath + '/delivery?file=base.txt');
  ok('可以预览指定文件的本轮 Diff', file.delivery?.files?.some(item => item.file === 'base.txt' && item.diff?.includes('+auto')));
  for (const item of detail.delivery.acceptance) {
    await call('POST','/api/reviews/'+detail.delivery.review_id+'/acceptance',{
      itemId:item.id, deliveryId:detail.delivery.id, mode:'manual'
    });
  }
  await call('POST', taskPath + '/sign-off', { acknowledgedDeliveryId: detail.delivery.id });
  const signed = await call('GET', taskPath);
  ok('人工签字结案并移动任务', signed.task.status === 'done');
} finally {
  await rt.stop();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
