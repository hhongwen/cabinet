// test-codex-probe.mjs —— 固定小 Diff 的 Codex 送审探针
//
// 不经过 OpenCode：只验证 Cabinet Handoff → Codex CLI 启动 → thread.started
// → 首个输出 → 退出。用于把 Codex 段和 OpenCode 慢响应分开定位。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openRuntime } from './runtime.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-codex-probe-'));
const data = path.join(tmp, 'data');
const repo = path.join(tmp, 'repo');
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, 'calc.js'), 'module.exports = { add: (a,b) => a + b };\n', 'utf8');
execFileSync('git', ['-C', repo, 'init', '-q']);
execFileSync('git', ['-C', repo, 'config', 'user.email', 'probe@example.com']);
execFileSync('git', ['-C', repo, 'config', 'user.name', 'Probe']);
execFileSync('git', ['-C', repo, 'add', '-A']);
execFileSync('git', ['-C', repo, 'commit', '-qm', 'base']);
fs.writeFileSync(path.join(repo, 'calc.js'), 'module.exports = { add: (a,b) => a - b };\n', 'utf8');
const diff = execFileSync('git', ['-C', repo, 'diff'], { encoding: 'utf8' });

const rt = await openRuntime({ dataDir: data, port: 46530, startOptions: { ports: [46530], summarize: false }, log: () => {} });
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
  const task = await call('POST', '/api/tasks', {
    classify: false, title: 'Codex 送审探针', project: 'Codex 探针', category: '开发'
  });
  await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '目标：只审阅固定小 Diff。', expectedVersion: 0
  });
  const review = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'review', agent: 'codex', working_directory: repo
  });
  fs.mkdirSync(path.join(data, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(data, 'artifacts/probe.diff'), diff, 'utf8');
  const artifact = rt.core.addArtifact({
    taskId: task.id, sourceKind: 'task', kind: 'diff', path: 'artifacts/probe.diff',
    checkState: 'checked', meta: { source: 'probe' }
  });
  const material = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/materials', {
    role: 'review', previewId: undefined
  });
  const started = Date.now();
  const sent = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs', {
    role: 'review', targetSessionId: review.session.id, previewId: material.preview.id
  });
  const handoffAt = Date.now();
  const handoff = sent.handoff;
  console.log('CODEX_PROBE_HANDOFF', JSON.stringify({
    id: handoff.id, status: handoff.status, turnId: handoff.turn_id,
    latestDiff: artifact.id, diffBytes: diff.length
  }));

  let turnId = handoff.turn_id;
  let firstEventMs = null;
  let threadStartedMs = null;
  let firstTextMs = null;
  let lastStatus = '';
  let completedMs = null;
  let eventsFile = '';
  let sawTypes = [];
  for (let i = 0; i < 600; i++) {
    const s = await call('GET', '/api/sessions/' + encodeURIComponent(review.session.id));
    const t = s.running || s.session.last_turn;
    if (t) {
      turnId = turnId || t.id;
      lastStatus = t.status;
      if (!eventsFile) {
        const full = rt.core.getTurn(t.id);
        if (full && full.events_file) eventsFile = path.join(data, full.events_file);
      }
      if (eventsFile && fs.existsSync(eventsFile)) {
        const lines = fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean);
        if (lines.length && firstEventMs === null) firstEventMs = Date.now() - started;
        for (const line of lines) {
          let e; try { e = JSON.parse(line); } catch { continue; }
          if (!sawTypes.includes(e.type)) sawTypes.push(e.type);
          if (e.type === 'thread.started' && threadStartedMs === null) threadStartedMs = Date.now() - started;
          if (['item.completed', 'text', 'agent_message'].includes(e.type) && firstTextMs === null) {
            firstTextMs = Date.now() - started;
          }
        }
      }
      if (['completed', 'failed', 'unknown', 'interrupted'].includes(t.status)) {
        if (t.status === 'completed') completedMs = Date.now() - started;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const finalHandoff = (await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs')).handoffs
    .find((h) => h.id === handoff.id);
  const result = {
    handoffCreatedMs: handoffAt - started,
    turnId,
    finalHandoffStatus: finalHandoff && finalHandoff.status,
    turnStatus: lastStatus,
    firstEventMs,
    threadStartedMs,
    firstTextMs,
    completedMs,
    eventsFile: eventsFile ? path.relative(data, eventsFile) : '',
    eventTypes: sawTypes
  };
  console.log('CODEX_PROBE_RESULT', JSON.stringify(result));
  process.exitCode = finalHandoff && finalHandoff.status === 'delivered' && lastStatus === 'completed' ? 0 : 1;
} catch (e) {
  console.error('CODEX_PROBE_FAILED', e.message);
  process.exitCode = 1;
} finally {
  try { await rt.stop(); } catch { /* ignore */ }
  if (!process.env.CABINET_CODEX_KEEP) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
