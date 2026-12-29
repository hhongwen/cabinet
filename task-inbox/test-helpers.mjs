// 共享测试工具：临时目录、Core/Git/HTTP 夹具、JSON 请求、假 Adapter 与轻量断言。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createCore } from './core.mjs';

export function mkTmp(prefix = 'ti-test-', { real = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return real ? fs.realpathSync(dir) : dir;
}

export function rmDir(dir) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}

export function openCore(prefix = 'ti-test-', opts = {}) {
  const tmp = opts.dir || mkTmp(prefix, opts);
  const core = createCore(tmp);
  const initResult = core.init();
  const cleanup = () => {
    try { core.close(); } catch {}
    if (!opts.dir) rmDir(tmp);
  };
  return { tmp, core, initResult, cleanup };
}

export function createSuite() {
  let pass = 0, fail = 0;
  const ok = (name, cond, extra = '') => {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
  };
  const eq = (name, a, b) => ok(
    name, JSON.stringify(a) === JSON.stringify(b),
    JSON.stringify(a) + ' ≠ ' + JSON.stringify(b)
  );
  const throws = (name, fn, pattern) => {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    const matched = !!err && (!pattern || pattern.test(String(err.message || err)));
    ok(name, matched, err ? String(err.message || err) : '未抛错');
    return err;
  };
  const section = (title) => console.log('\n=== ' + title + ' ===');
  const done = (cleanup) => {
    if (cleanup) cleanup();
    console.log(`\n────────────────────────\n通过 ${pass} / 共 ${pass + fail}` + (fail ? `  失败 ${fail}` : '  全绿'));
    if (fail) process.exit(1);
  };
  return { ok, eq, throws, section, done, stats: () => ({ pass, fail }) };
}

export function writeFiles(root, files = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, typeof content === 'string' ? 'utf8' : undefined);
  }
}

export function initGitRepo(dir, files = {}, msg = 'init') {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init');
  git('config', 'user.name', 'Cabinet Test');
  git('config', 'user.email', 'test@cabinet.local');
  if (Object.keys(files).length) {
    writeFiles(dir, files);
    git('add', '-A');
    git('commit', '-m', msg);
  }
  return { dir, git };
}

export function apiClient(base) {
  return async function call(method, url, body, opts = {}) {
    const headers = { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers };
    const res = await fetch(base + url, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (opts.expected !== undefined) {
      assert.equal(res.status, opts.expected, `${method} ${url} ${JSON.stringify(data)}`);
      return data;
    }
    return { status: res.status, data, headers: res.headers };
  };
}

export async function startTestServer(handler, port = 0) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((e) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const actualPort = server.address().port;
  const base = 'http://127.0.0.1:' + actualPort;
  return {
    server, port: actualPort, base,
    call: apiClient(base),
    close: () => new Promise((r) => server.close(r))
  };
}

export async function waitFor(fn, { timeoutMs = 5000, intervalMs = 20, message = 'waitFor timeout' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(intervalMs);
  }
  throw new Error(message);
}

export function fakeAdapter({ kind = 'opencode', available = true, ensureSession, runTurn, exportSession } = {}) {
  return {
    kind,
    async available() { return typeof available === 'function' ? available() : available; },
    async ensureSession(arg) {
      if (ensureSession) return ensureSession(arg);
      const s = arg.session;
      return { externalSessionId: s.external_session_id || `ses_${kind}_${s.id}`, created: !s.external_session_id };
    },
    async runTurn(arg) {
      if (runTurn) return runTurn(arg);
      return { externalRef: 'msg_1', resultText: '收到', exitCode: 0, finalReason: 'stop', timedOut: false };
    },
    ...(exportSession ? { exportSession } : {})
  };
}

export function runFakeTurn(core, sessionId, text, finish = { status: 'completed', resultText: '完成' }) {
  const turn = core.startTurn(sessionId, text);
  core.markTurnRunning(turn.id, { eventsFile: finish.eventsFile ?? null });
  core.finishTurn(turn.id, finish);
  return core.getTurn(turn.id);
}

export async function memHttp(handler, method, url, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method, url, headers });
  let status, result;
  await handler(req, {
    setHeader() {},
    writeHead(v) { status = v; },
    end(v) { result = JSON.parse(v); }
  });
  return { status, body: result };
}
