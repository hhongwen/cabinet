// opencode-agent.mjs —— OpenCode CLI 适配层
//
// 这一层只回答四个问题：
//   1. OpenCode 装在哪、能不能跑
//   2. 这个会话的外部 ID 是什么
//   3. 发一轮消息时，stdout 的 JSONL 怎么变成「正文 / 终态 / 外部 messageID」
//   4. 重启之后，`opencode session export` 能不能证明上一轮到底跑完没有
//
// 它不碰 SQLite、不决定 Turn 状态 —— 那些在 agent.mjs。这样 CLI 的输出
// 形状变了，只需要改这一个文件。

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';

import { resolveCliBin } from './backend.mjs';

/**
 * 解析一行 JSONL。坏行返回 null，不抛 —— CLI 偶尔会在 JSON 前面
 * 打一行日志，一行坏数据不该让整轮执行失败。
 */
export function parseEventLine(line) {
  const s = String(line == null ? '' : line).trim();
  if (!s) return null;
  let e;
  try { e = JSON.parse(s); } catch { return null; }
  if (!e || typeof e !== 'object') return null;
  const part = e.part && typeof e.part === 'object' ? e.part : {};
  return {
    type: String(e.type || ''),
    sessionID: e.sessionID || part.sessionID || null,
    messageID: part.messageID || e.messageID || null,
    text: typeof part.text === 'string' ? part.text
      : (typeof e.text === 'string' ? e.text : ''),
    finishReason: e.type === 'step_finish' ? (part.reason || e.reason || null) : null,
    tokens: e.type === 'step_finish' ? part.tokens ?? null : null,
    cost: e.type === 'step_finish' ? part.cost ?? 0 : 0,
    error: e.type === 'error' ? [e.error?.message, e.error?.data?.message, e.error, e.message]
      .find(message => typeof message === 'string' && message.trim()) || '' : ''
  };
}

/**
 * 把 `opencode session export` 的 JSON 压成核对需要的形状。
 * `messages` 只保留 id / type / text / completed —— 核对只按 external_ref
 * 找那一轮，不需要把完整 transcript 再存一份。
 */
export function summarizeExport(json) {
  const info = json && json.info ? json.info : {};
  const time = info.time || {};
  const busy = Number(time.busy || 0);
  const idle = Number(time.idle || 0);

  let status = 'unknown';
  if (busy > idle) status = 'busy';
  else if (info.outcome === 'succeeded') status = 'idle';

  const messages = (Array.isArray(json && json.messages) ? json.messages : []).map((m) => {
    const type = m.type || (m.info && m.info.role) || '';
    const text = type === 'assistant'
      ? (Array.isArray(m.content) ? m.content : [])
        .filter((p) => p && p.type === 'text')
        .map((p) => p.text || '').join('\n')
      : (typeof m.text === 'string' ? m.text : '');
    return {
      id: m.id || (m.info && m.info.id) || null,
      type,
      text,
      completed: !!(m.time && m.time.completed)
    };
  }).filter((m) => m.id || m.type);

  let lastText = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === 'assistant' && messages[i].text) {
      lastText = messages[i].text;
      break;
    }
  }

  return {
    outcome: info.outcome || null,
    status,
    // 会话创建时所属的项目目录。用来防止把「Cabinet 项目下创建、工作目录
    // 却写 novartis」的会话继续拿来跑（PWD 修复只对新建会话生效）。
    directory: info.directory || info.location?.directory || null,
    lastText,
    messageCount: messages.length,
    messages
  };
}

function newExternalSessionId() {
  return 'ses_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * 杀掉整棵进程树。OpenCode 可能自己再起子进程，只 kill 父进程会留下
 * 一个还在跑的 Agent —— 下一轮就会抢同一个会话。
 */
function killTree(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore'
      });
    } catch { /* 已经退出 */ }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* 已经退出 */ }
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* 已经退出 */ }
  }, 2000);
  if (timer.unref) timer.unref();
}

function baseCommand(opts = {}) {
  if (opts.command) return { command: opts.command, args: opts.args || [] };
  return resolveCliBin('opencode');
}

/**
 * 拼 `opencode run` 参数。
 *
 * 写模式保持原来的 `--auto`；只读模式不能加 `--auto`，而是：
 *   --standalone  私有 server，确保 OPENCODE_CONFIG 的只读 Agent 真的生效
 *   --agent       只放行 read/glob/grep 的专用 Agent
 *   --archived    分析会话不挤进正常会话列表
 *
 * `--standalone` 是实测出来的：不加它时 CLI 连的是后台共享 server，
 * 环境里的 OPENCODE_CONFIG 不会被加载，专用 Agent 会直接「不存在」。
 */
export function buildOpenCodeRunArgs({ session, baseArgs = [], readOnlyAgent = 'cabinet-readonly' } = {}) {
  if (!session || !session.external_session_id) throw new Error('会话还没绑定外部 Session ID');
  const args = [...baseArgs, 'run', '--format', 'json'];
  if (session.read_only) {
    args.push('--standalone', '--archived', '--agent', readOnlyAgent);
  } else {
    args.push('--auto');
  }
  args.push('--session', session.external_session_id);
  if (session.model) {
    // OpenCode 的档位写在模型 ID 后面：provider/model#high。
    // 用户已经手填了 #variant 时不重复拼接。
    const model = !String(session.model).includes('#') && session.effort
      ? session.model + '#' + session.effort
      : session.model;
    args.push('--model', model);
  }
  return args;
}

export function createOpenCodeAdapter(opts = {}) {
  const base = baseCommand(opts);
  const env = opts.env || process.env;
  const exportTimeoutMs = Number(opts.exportTimeoutMs) > 0 ? Number(opts.exportTimeoutMs) : 15000;

  async function capabilityInfo() {
    const isAvailable = await available();
    let version = '';
    try {
      const r = spawnSync('opencode --version', { timeout: 5000, windowsHide: true, shell: true });
      if (!r.error && r.status === 0) version = String(r.stdout || '').trim().split('\n')[0].slice(0, 80);
    } catch { /* version unknown */ }
    return {
      adapter: 'opencode',
      version,
      available: isAvailable,
      capabilities: {
        roles: ['plan', 'dev', 'review', 'test', 'verification'],
        session_create: true,
        session_resume: true,
        session_export: true,
        stop: true,
        jsonl_events: true,
        read_only: 'dedicated cabinet-readonly agent + isolated snapshot; tested',
        write: 'available in normal agent; not authorized for verification/review unless explicitly granted',
        shell: 'available in normal agent; denied in cabinet-readonly',
        permissions: 'explicit deny is honored; --auto does not override deny',
        isolation: 'read-only uses --standalone private server',
        cost_observability: 'unknown',
        input_limit: 'prompt via stdin; result_text capped 200KB',
        source: 'local adapter probe'
      }
    };
  }

  async function available() {
    try {
      // resolveCliBin 找不到已知 npm 全局目录时退回裸命令名。Homebrew、
      // ~/.bun/bin、自定义 npm prefix 都在 PATH 上，不能因为不在已知目录
      // 就直接判「不可用」；真探测一次 --version 才准。
      if (base.command === 'opencode') {
        // 命令名是固定常量，没有用户输入；用字符串形式避免 shell + args
        // 的 DEP0190 警告（Windows 的 .cmd shim 需要 shell 才能找到）。
        const r = spawnSync('opencode --version', {
          timeout: 5000,
          windowsHide: true,
          shell: true
        });
        return !r.error && r.status === 0;
      }
      if (base.args.length) return fs.existsSync(base.args[0]);
      return fs.existsSync(base.command);
    } catch {
      return false;
    }
  }

  async function ensureSession({ session }) {
    if (session && session.external_session_id) {
      return { externalSessionId: session.external_session_id, created: false };
    }
    return { externalSessionId: newExternalSessionId(), created: true };
  }

  function sessionEnv(session, configPath) {
    const runEnv = {
      ...env,
      PWD: session.working_directory,
      ...(session.read_only && configPath ? { OPENCODE_CONFIG: configPath } : {})
    };
    if (session.read_only || session.isolated_feishu === true) delete runEnv.OPENCODE_CONFIG_CONTENT;
    if (session.isolated_feishu === true) {
      if (!session.isolated_xdg_config || !configPath) throw new Error('飞书会话缺少 OpenCode 隔离配置');
      // OPENCODE_CONFIG 会合并全局文件，单独设置 mcp: {} 不会清掉已有 MCP。
      runEnv.XDG_CONFIG_HOME = session.isolated_xdg_config;
      runEnv.OPENCODE_CONFIG_DIR = path.dirname(configPath);
      runEnv.OPENCODE_CONFIG = configPath;
      runEnv.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
      runEnv.OPENCODE_DISABLE_CLAUDE_CODE = '1';
      delete runEnv.OPENCODE_CLI_CONFIG_CONTENT;
    }
    return runEnv;
  }

  async function runTurn({ session, text, onEvent, signal }) {
    if (!session || !session.external_session_id) {
      throw new Error('会话还没绑定外部 Session ID');
    }
    if (!session.working_directory) throw new Error('会话没有工作目录');

    const args = buildOpenCodeRunArgs({
      session, baseArgs: base.args, readOnlyAgent: opts.readOnlyAgent
    });
    const configPath = session.readonly_config || opts.readOnlyConfig || '';
    if (session.read_only && !configPath) {
      throw new Error('只读会话缺少 OpenCode 权限配置');
    }
    // OpenCode 判定项目位置时看 PWD，不是 spawn 的 cwd。只设置 cwd 时，
    // Electron/Node 进程继承的 PWD 仍是 Cabinet 仓库，Normal Agent 会话
    // 会被创建到 Cabinet 项目下，哪怕工作目录写的是 novartis（已实测）。
    // 所以所有 Session 都必须把 PWD 指到它自己的工作目录；只读模式再加
    // 专用权限配置。
    const child = spawn(base.command, args, {
      cwd: session.working_directory,
      env: sessionEnv(session, configPath),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdoutBuf = '';
    let stderr = '';
    let stdinError = null;
    let lastMessageID = null;
    let finalReason = null;
    let sawError = false;
    let errorMessage = '';
    let usage = null;
    let cost = 0;
    const count = value => Number.isFinite(value) ? Math.max(0, value) : 0;
    const steps = [];
    let current = [];

    // CLI 可能在读 stdin 之前就退出（错误 session ID / 非法 model / 参数不支持）。
    // 这时 child.stdin.end() 会异步抛 EPIPE / write EOF；没有监听器就是
    // 未捕获异常，整个 Cabinet 进程会被带走。大 prompt 很容易触发。
    child.stdin.on('error', (e) => {
      stdinError = e;
      const line = 'stdin: ' + e.message;
      stderr += line + '\n';
      if (typeof onEvent === 'function') onEvent({ type: 'stderr', text: line });
    });

    const flushLine = (line) => {
      const parsed = parseEventLine(line);
      if (!parsed) return;
      const raw = (() => { try { return JSON.parse(line); } catch { return null; } })();
      if (raw && typeof onEvent === 'function') onEvent(raw);

      if (parsed.messageID) lastMessageID = parsed.messageID;
      if (parsed.type === 'step_start') {
        if (current.length) steps.push(current);
        current = [];
      } else if (parsed.type === 'text' && parsed.text) {
        current.push(parsed.text);
      } else if (parsed.type === 'step_finish') {
        finalReason = parsed.finishReason;
        cost += count(parsed.cost);
        const tokens = parsed.tokens;
        const read = tokens?.cache?.read;
        const write = tokens?.cache?.write;
        if ([tokens?.input, tokens?.output, tokens?.reasoning, tokens?.total, read, write].some(Number.isFinite)) {
          usage ??= { input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cache_read_tokens: 0,
            cache_write_tokens: 0, total_tokens: 0, cost: 0 };
          // OpenCode reports uncached input separately from cache reads and writes.
          const input = count(tokens.input) + count(read) + count(write);
          const output = count(tokens.output);
          const reasoning = count(tokens.reasoning);
          usage.input_tokens += input;
          usage.output_tokens += output;
          usage.reasoning_tokens += reasoning;
          usage.cache_read_tokens += count(read);
          usage.cache_write_tokens += count(write);
          usage.total_tokens += count(tokens.total) || (input + output + reasoning);
        }
      } else if (parsed.type === 'error') {
        sawError = true;
        if (parsed.error) errorMessage = parsed.error;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        flushLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      // stderr 也按行交给 Runner 落事件文件；不混进结果正文。
      if (typeof onEvent === 'function') {
        for (const line of String(chunk).split('\n')) {
          if (line.trim()) onEvent({ type: 'stderr', text: line });
        }
      }
    });

    let aborted = false;
    const onAbort = () => { aborted = true; killTree(child); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const result = await new Promise((resolve, reject) => {
      child.on('error', (e) => reject(e));
      child.on('close', (code) => {
        if (stdoutBuf.trim()) flushLine(stdoutBuf);
        if (current.length) steps.push(current);
        if (usage) usage.cost = cost;
        resolve({
          externalRef: lastMessageID,
          resultText: steps.length
            ? steps[steps.length - 1].join('\n')
            : steps.join('\n'),
          exitCode: code === null ? null : Number(code),
          finalReason: finalReason || (sawError ? 'error' : null),
          error: errorMessage,
          usage,
          stderr,
          stdinError: stdinError ? stdinError.message : null,
          aborted
        });
      });
      // prompt 走 stdin：Windows 命令行有长度上限，中文/换行也容易被转义坏。
      try {
        child.stdin.end(String(text || ''), 'utf8');
      } catch (e) {
        stdinError = e;
      }
    });

    if (signal) signal.removeEventListener('abort', onAbort);
    return result;
  }

  async function exportSession({ session }) {
    if (!session || !session.external_session_id) {
      throw new Error('会话还没绑定外部 Session ID');
    }
    const args = [...base.args, ...(session.read_only ? ['--standalone'] : []), 'session', 'export', session.external_session_id];
    const configPath = session.readonly_config || opts.readOnlyConfig || '';
    const out = await new Promise((resolve, reject) => {
      execFile(base.command, args, {
        cwd: session.working_directory,
        env: sessionEnv(session, configPath),
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        timeout: exportTimeoutMs,
        killSignal: 'SIGKILL'
      }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error('导出失败：' + String(stderr || err.message || err).slice(0, 300)));
          return;
        }
        resolve(stdout);
      });
    });

    let json;
    try { json = JSON.parse(out); } catch {
      throw new Error('导出结果不是 JSON');
    }
    if (!json || !json.info) throw new Error('导出结果没有 info');
    return summarizeExport(json);
  }

  return { kind: 'opencode', available, capabilityInfo, ensureSession, runTurn, exportSession };
}
