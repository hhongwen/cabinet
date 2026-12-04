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
execFileSync('git', ['-C', repo, 'init', '-q']);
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
  async runTurn({ onEvent }) {
    onEvent({ type: 'thread.started', thread_id: 'thread_auto_1' });
    onEvent({ type: 'item.completed', item: { type: 'agent_message', text: '审阅完成' } });
    onEvent({ type: 'turn.completed' });
    return { externalRef: 'thread_auto_1', resultText: '审阅完成', exitCode: 0, finalReason: 'completed' };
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
      fs.appendFileSync(path.join(session.working_directory, 'base.txt'), 'auto\n', 'utf8');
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
    body: '目标：自动送审', expectedVersion: 0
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
  await call('POST', '/api/sessions/' + encodeURIComponent(dev.session.id) + '/turns', {
    text: 'AUTO_DIFF 生成改动'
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
  const all = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
  ok('重复触发不重复送审', (all.handoffs || []).filter((h) => h.role === 'review').length === 1);
} finally {
  await rt.stop();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
