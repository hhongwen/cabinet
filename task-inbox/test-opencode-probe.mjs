// test-opencode-probe.mjs —— 单独探针 OpenCode 首次响应与外部终态
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openRuntime } from './runtime.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-opencode-probe-'));
const data = path.join(tmp, 'data');
const repo = path.join(tmp, 'repo');
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, 'calc.js'),
  'function add(a, b) { return a - b; }\nmodule.exports = { add };\n', 'utf8');
fs.writeFileSync(path.join(repo, 'test.js'),
  "const { add } = require('./calc');\nif (add(2, 3) !== 5) { console.error('bad'); process.exit(1); }\nconsole.log('ok');\n", 'utf8');
execFileSync('git', ['-C', repo, 'init', '-q']);
execFileSync('git', ['-C', repo, 'config', 'user.email', 'probe@example.com']);
execFileSync('git', ['-C', repo, 'config', 'user.name', 'Probe']);
execFileSync('git', ['-C', repo, 'add', '-A']);
execFileSync('git', ['-C', repo, 'commit', '-qm', 'base']);

const rt = await openRuntime({ dataDir: data, port: 46540, startOptions: { ports: [46540], summarize: false }, log: () => {} });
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
    classify: false, title: 'OpenCode 探针', project: 'OpenCode 探针', category: '开发'
  });
  await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '目标：修复 calc.add；验收：node test.js 退出码 0。', expectedVersion: 0
  });
  const dev = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'dev', agent: 'opencode', working_directory: repo
  });
  const started = Date.now();
  const startedTurn = await call('POST', '/api/sessions/' + encodeURIComponent(dev.session.id) + '/turns', {
    text: '修复 calc.js 的 add：现在返回 a-b，应为 a+b。只改这一处，运行 node test.js 直到通过。完成后简短说明。'
  });
  console.log('OPENCODE_PROBE_START', JSON.stringify({ turn: startedTurn.turn.id }));
  let firstEventMs = null;
  let firstTextMs = null;
  let completedMs = null;
  let status = '';
  let session = null;
  let eventsFile = '';
  const eventTypes = [];
  for (let i = 0; i < 7200; i++) {
    const s = await call('GET', '/api/sessions/' + encodeURIComponent(dev.session.id));
    session = s;
    const t = s.running || s.session.last_turn;
    if (t) {
      status = t.status;
      if (!eventsFile) {
        const full = rt.core.getTurn(t.id);
        if (full && full.events_file) eventsFile = path.join(data, full.events_file);
      }
      if (eventsFile && fs.existsSync(eventsFile)) {
        const lines = fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean);
        if (lines.length && firstEventMs === null) firstEventMs = Date.now() - started;
        for (const line of lines) {
          let e; try { e = JSON.parse(line); } catch { continue; }
          if (e.type && !eventTypes.includes(e.type)) eventTypes.push(e.type);
          if (e.type === 'text' && e.part?.text && firstTextMs === null) {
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
  console.log('OPENCODE_PROBE_RESULT', JSON.stringify({
    turn: startedTurn.turn.id,
    status,
    firstEventMs,
    firstTextMs,
    completedMs,
    externalSessionId: session?.session?.external_session_id || null,
    eventTypes,
    eventsFile: eventsFile ? path.relative(data, eventsFile) : ''
  }));
  process.exitCode = status === 'completed' ? 0 : 1;
} catch (e) {
  console.error('OPENCODE_PROBE_FAILED', e.message);
  process.exitCode = 1;
} finally {
  try { await rt.stop(); } catch { /* ignore */ }
  if (!process.env.CABINET_OPENCODE_KEEP) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
