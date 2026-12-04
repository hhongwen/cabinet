// test-auto-review-real.mjs —— 真实 OpenCode 开发结果自动送 Codex 只读审阅
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openRuntime } from './runtime.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-auto-real-'));
const data = path.join(tmp, 'data');
const repo = path.join(tmp, 'repo');
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(repo, { recursive: true });
execFileSync('rsync', ['-a', '--exclude', '.git', '--exclude', 'node_modules',
  '--exclude', 'release', '--exclude', 'test-results', '--exclude', '.tmp-*',
  source + '/', repo + '/'], { stdio: 'ignore' });
const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
git(['init', '-q']);
git(['config', 'user.email', 'auto@example.com']);
git(['config', 'user.name', 'Auto']);
git(['add', '-A']);
git(['commit', '-qm', 'baseline']);

const rt = await openRuntime({ dataDir: data, port: 46520, startOptions: { ports: [46520], summarize: false }, log: () => {} });
const base = rt.url;
async function call(method, url, body) {
  const r = await fetch(base + url, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(method + ' ' + url + ' -> ' + r.status + ' ' + JSON.stringify(d));
  return d;
}
async function waitTurn(sessionId, timeoutMs = 8 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const s = await call('GET', '/api/sessions/' + encodeURIComponent(sessionId));
    const t = s.running || s.session?.last_turn;
    if (t && ['completed', 'failed', 'interrupted', 'unknown'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('等待 Turn 超时: ' + sessionId);
}
try {
  const project = await call('POST', '/api/projects', { name: '自动送审真实项目', dirs: [{ path: repo, primary: true }] });
  const task = await call('POST', '/api/tasks', {
    classify: false, project: project.name, project_id: project.id,
    title: '自动送审真实任务', category: '开发',
    text: '在 task-inbox/test-collaboration.mjs 末尾追加一行注释 // auto-review marker，并运行该测试。只改测试。'
  });
  await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '目标：补去重回归测试；验收：只改测试，node task-inbox/test-collaboration.mjs 退出码 0。',
    expectedVersion: 0
  });
  const dev = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'dev', agent: 'opencode', working_directory: repo
  });
  const review = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'review', agent: 'codex', working_directory: repo
  });
  const saved = await call('PATCH', '/api/tasks/' + encodeURIComponent(task.id), {
    auto_review_session_id: review.session.id
  });
  console.log('AUTO_TARGET', JSON.stringify({ task: task.id, dev: dev.session.id, review: review.session.id, saved: saved.auto_review_session_id }));
  await call('POST', '/api/sessions/' + encodeURIComponent(dev.session.id) + '/turns', {
    text: '请在 task-inbox/test-collaboration.mjs 末尾追加一行注释 // auto-review marker；只改这一行，运行 node task-inbox/test-collaboration.mjs 通过。完成后回复完成。'
  });
  const devDone = await waitTurn(dev.session.id);
  console.log('AUTO_DEV', JSON.stringify({ id: devDone.id, status: devDone.status }));
  let handoff = null;
  for (let i = 0; i < 240; i++) {
    const r = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
    handoff = (r.handoffs || []).find((h) => h.role === 'review');
    if (handoff && ['delivered', 'failed', 'unknown'].includes(handoff.status)) break;
    await new Promise((r2) => setTimeout(r2, 500));
  }
  console.log('AUTO_HANDOFF', JSON.stringify(handoff && { id: handoff.id, status: handoff.status, hash: handoff.material_hash }));
  const reviewDone = await waitTurn(review.session.id);
  console.log('AUTO_REVIEW_TURN', JSON.stringify({ id: reviewDone.id, status: reviewDone.status }));
  const all = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
  console.log('AUTO_HANDOFF_COUNT', (all.handoffs || []).filter((h) => h.role === 'review').length);
  const ok = devDone.status === 'completed' && handoff && handoff.status === 'delivered'
    && reviewDone.status === 'completed' && (all.handoffs || []).filter((h) => h.role === 'review').length === 1;
  console.log('AUTO_REVIEW_REAL_OK', ok);
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.error('AUTO_REVIEW_REAL_FAILED', e.message);
  process.exitCode = 1;
} finally {
  try { await rt.stop(); } catch { /* ignore */ }
  if (!process.env.CABINET_AUTO_KEEP) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
