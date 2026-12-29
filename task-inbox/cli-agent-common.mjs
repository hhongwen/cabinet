import { spawn, spawnSync } from 'node:child_process';
import { createProcessTreeStopper } from './process-tree.mjs';

export function parseJsonObject(line) {
  const s = String(line ?? '').trim();
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

export function probeCliVersion(command, args, opts = {}) {
  try {
    const r = args
      ? spawnSync(command, args, { timeout: 5000, windowsHide: true, ...opts })
      : spawnSync(command, { timeout: 5000, windowsHide: true, shell: true, ...opts });
    if (!r.error && r.status === 0) {
      return { ok: true, version: String(r.stdout || '').trim().split('\n')[0].slice(0, 80) };
    }
  } catch { /* probe failed */ }
  return { ok: false, version: '' };
}

export async function runJsonlProcess({ command, args, cwd, env, shell, text, signal, onEvent, onLine, emitStdinError = false }) {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    ...(shell ? { shell } : {}),
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const stopTree = createProcessTreeStopper(child);
  let stopped;
  let aborted = false;
  let stdoutBuf = '';
  let stderr = '';
  let stdinError = null;
  let childError = null;

  const stop = () => { stopped = stopTree(); return stopped; };
  const onAbort = () => { aborted = true; stop(); };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  child.stdin.on('error', (e) => {
    stdinError = e;
    const line = 'stdin: ' + e.message;
    stderr += line + '\n';
    if (emitStdinError && typeof onEvent === 'function') onEvent({ type: 'stderr', text: line });
  });

  const ctx = { child, stop };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      onLine(line, ctx);
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    if (typeof onEvent === 'function') {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) onEvent({ type: 'stderr', text: line });
      }
    }
  });

  const code = await new Promise((resolve) => {
    child.on('error', (e) => { childError = e; });
    child.on('close', (c) => {
      if (stdoutBuf.trim()) onLine(stdoutBuf, ctx);
      resolve(c);
    });
    try { child.stdin.end(String(text || ''), 'utf8'); }
    catch (e) { stdinError = e; }
  });

  if (signal) signal.removeEventListener('abort', onAbort);
  await stopped;
  if (childError) throw childError;
  return { code: code === null ? null : Number(code), stderr, stdinError, aborted };
}
