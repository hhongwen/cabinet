// codex-agent.mjs —— Codex CLI 持久执行适配器
//
// 本机实测 codex-cli 0.171.0-alpha.13.2：
//   codex exec --json -s read-only -o last.txt -        # 新会话
//   codex exec --json -s read-only -o last.txt resume <thread_id> -
// thread_id 从首行 thread.started 事件取得；不是事先生成。
//
// 不能确认的能力（导出、按 external messageID 核对）标 unknown，不假装支持。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export function parseCodexEventLine(line) {
  const s = String(line || '').trim();
  if (!s) return null;
  let e;
  try { e = JSON.parse(s); } catch { return null; }
  if (!e || typeof e !== 'object') return null;
  return {
    type: String(e.type || ''),
    threadId: e.thread_id || null,
    item: e.item && typeof e.item === 'object' ? e.item : null,
    usage: e.usage || null,
    error: e.error || null
  };
}

export function codexReasoningEffort(effort) {
  const value = String(effort || '').trim().toLowerCase();
  if (!value) return '';
  return value === 'max' ? 'xhigh' : value;
}

export function summarizeCodex(events, exitCode) {
  let externalSessionId = null;
  let finalReason = null;
  let resultText = '';
  let failed = false;
  for (const e of events || []) {
    if (e.type === 'thread.started' && e.threadId) externalSessionId = e.threadId;
    if (e.type === 'turn.completed') finalReason = 'completed';
    if (e.type === 'turn.failed' || e.type === 'error') { failed = true; finalReason = 'failed'; }
    if (e.type === 'item.completed' && e.item?.type === 'agent_message'
      && typeof e.item.text === 'string') resultText = e.item.text;
  }
  let status = 'unknown';
  if (failed || (exitCode !== null && exitCode !== 0)) status = 'failed';
  else if (finalReason === 'completed') status = 'completed';
  return { externalSessionId, finalReason, resultText, status };
}

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32' && child.pid) {
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
    return;
  }
  const kill = (signal) => {
    try { process.kill(-child.pid, signal); } catch { /* process group gone */ }
  };
  kill('SIGTERM');
  const timer = setTimeout(() => kill('SIGKILL'), 2000);
  if (timer.unref) timer.unref();
}

export function createCodexAdapter(opts = {}) {
  const command = opts.command || (process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const baseArgs = opts.args || [];
  const env = opts.env || process.env;
  const exitGraceMs = opts.exitGraceMs ?? 5000;

  async function available() {
    try {
      const r = spawnSync(command, ['--version'], {
        timeout: 5000, windowsHide: true, shell: process.platform === 'win32'
      });
      return !r.error && r.status === 0;
    } catch { return false; }
  }

  async function capabilityInfo() {
    const ok = await available();
    let version = '';
    try {
      const r = spawnSync(command, ['--version'], {
        timeout: 5000, windowsHide: true, shell: process.platform === 'win32'
      });
      if (!r.error && r.status === 0) version = String(r.stdout || '').trim().split('\n')[0].slice(0, 80);
    } catch { /* unknown */ }
    return {
      adapter: 'codex',
      version,
      available: ok,
      capabilities: {
        roles: ['plan', 'review', 'test', 'dev'],
        session_create: true,
        session_resume: true,
        session_export: false,
        stop: true,
        jsonl_events: true,
        read_only: 'codex exec -s read-only (verified locally)',
        write: 'workspace-write only when explicitly selected; review defaults read-only',
        shell: 'sandboxed by Codex; not treated as our sandbox',
        permissions: 'review defaults to -s read-only; no --dangerously-bypass',
        isolation: 'Codex sandbox + task working directory',
        cost_observability: 'usage in turn.completed events; money unknown',
        export: 'unknown/not provided by current CLI adapter',
        source: 'local codex CLI probe'
      }
    };
  }

  async function ensureSession({ session } = {}) {
    return {
      externalSessionId: session && session.external_session_id || null,
      created: !(session && session.external_session_id)
    };
  }

  async function runTurn({ session, text, onEvent, signal, outputSchemaPath = '' }) {
    if (!session || !session.working_directory) throw new Error('会话没有工作目录');
    const readOnly = session.read_only === true || session.role === 'review';
    const lastFile = path.join(os.tmpdir(), 'codex-last-' + process.pid + '-' + Date.now() + '.txt');
    const args = [
      ...baseArgs,
      'exec', '--json',
      '-s', readOnly ? 'read-only' : 'workspace-write',
      ...(session.read_only ? ['-c', 'approval_policy="never"'] : []),
      '-C', session.working_directory,
      '--skip-git-repo-check',
      '-o', lastFile
    ];
    const effort = codexReasoningEffort(session.effort);
    if (effort) args.push('-c', 'model_reasoning_effort=' + effort);
    if (outputSchemaPath) args.push('--output-schema', outputSchemaPath);
    if (session.model) args.push('-m', session.model);
    if (session.external_session_id) {
      args.push('resume', session.external_session_id);
    }
    args.push('-');

    const child = spawn(command, args, {
      cwd: session.working_directory,
      env: { ...env, PWD: session.working_directory },
      detached: process.platform !== 'win32',
      windowsHide: true,
      shell: process.platform === 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let err = '';
    const events = [];
    let buf = '';
    let exitTimer;
    let completedBeforeCleanup = false;
    const flush = (line) => {
      const e = parseCodexEventLine(line);
      if (!e) return;
      events.push(e);
      if (typeof onEvent === 'function') onEvent({ type: e.type, ...e, raw: line });
      if (e.type === 'turn.completed' && !exitTimer) {
        exitTimer = setTimeout(() => {
          const terminal = summarizeCodex(events, null);
          if (signal?.aborted || terminal.status !== 'completed' || !terminal.resultText || !terminal.externalSessionId) return;
          // 有模型终态和正文，但 CLI 可能卡在 MCP 等进程退出清理阶段。
          completedBeforeCleanup = true;
          killTree(child);
          child.stdout.destroy();
          child.stderr.destroy();
        }, exitGraceMs);
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { flush(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => {
      err += c;
      if (typeof onEvent === 'function') for (const l of c.split('\n')) if (l.trim()) onEvent({ type: 'stderr', text: l });
    });
    let aborted = false;
    const onAbort = () => { aborted = true; killTree(child); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try { child.stdin.end(String(text || ''), 'utf8'); }
    catch { /* early exit; close handler reports */ }

    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (c) => { if (buf.trim()) flush(buf); resolve(c); });
    });
    clearTimeout(exitTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    let last = '';
    try { last = fs.readFileSync(lastFile, 'utf8').trim(); } catch { /* no output file */ }
    const sum = summarizeCodex(events, completedBeforeCleanup ? null : code);
    if (!sum.resultText && last) sum.resultText = last;
    try { fs.unlinkSync(lastFile); } catch { /* temp */ }
    return {
      externalSessionId: sum.externalSessionId,
      resultText: sum.resultText,
      exitCode: code === null ? null : Number(code),
      finalReason: sum.finalReason,
      completedBeforeCleanup: completedBeforeCleanup && sum.status === 'completed',
      status: sum.status,
      stderr: err,
      aborted
    };
  }

  async function exportSession() {
    throw new Error('Codex 当前适配器没有可核对的 export 能力');
  }

  return { kind: 'codex', available, capabilityInfo, ensureSession, runTurn, exportSession };
}
