import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

import { resolveCliBin } from './backend.mjs';
import { reportedNumber, sumKnown, mergeUsageStep, knownUsage } from './usage-metrics.mjs';
import { parseJsonObject, probeCliVersion, runJsonlProcess } from './cli-agent-common.mjs';

export function parseEventLine(line) {
  const e = parseJsonObject(line);
  if (!e) return null;
  const part = e.part && typeof e.part === 'object' ? e.part : {};
  const isFinish = e.type === 'step_finish';
  return {
    type: String(e.type || ''),
    sessionID: e.sessionID || part.sessionID || null,
    messageID: part.messageID || e.messageID || null,
    text: typeof part.text === 'string' ? part.text : (typeof e.text === 'string' ? e.text : ''),
    finishReason: isFinish ? (part.reason || e.reason || null) : null,
    tokens: isFinish ? part.tokens ?? null : null,
    cost: isFinish ? reportedNumber(part.cost) : null,
    error: e.type === 'error'
      ? [e.error?.message, e.error?.data?.message, e.error, e.message]
        .find((m) => typeof m === 'string' && m.trim()) || ''
      : ''
  };
}

export function summarizeExport(json) {
  const info = json?.info || {};
  const time = info.time || {};
  const status = Number(time.busy || 0) > Number(time.idle || 0)
    ? 'busy'
    : (info.outcome === 'succeeded' ? 'idle' : 'unknown');

  const messages = (Array.isArray(json?.messages) ? json.messages : []).map((m) => {
    const type = m.type || m.info?.role || '';
    const text = type === 'assistant'
      ? (Array.isArray(m.content) ? m.content : [])
        .filter((p) => p?.type === 'text')
        .map((p) => p.text || '').join('\n')
      : (typeof m.text === 'string' ? m.text : '');
    return {
      id: m.id || m.info?.id || null,
      type,
      text,
      completed: !!m.time?.completed
    };
  }).filter((m) => m.id || m.type);

  const lastAssistant = messages.findLast((m) => m.type === 'assistant' && m.text);
  return {
    outcome: info.outcome || null,
    status,
    directory: info.directory || info.location?.directory || null,
    lastText: lastAssistant ? lastAssistant.text : '',
    messageCount: messages.length,
    messages
  };
}

export function buildOpenCodeRunArgs({ session, baseArgs = [], readOnlyAgent = 'cabinet-readonly' } = {}) {
  if (!session?.external_session_id) throw new Error('会话还没绑定外部 Session ID');
  const args = [
    ...baseArgs,
    'run', '--format', 'json',
    ...(session.read_only ? ['--standalone', '--archived', '--agent', readOnlyAgent] : ['--auto']),
    '--session', session.external_session_id
  ];
  if (session.model) {
    const model = !String(session.model).includes('#') && session.effort
      ? session.model + '#' + session.effort
      : session.model;
    args.push('--model', model);
  }
  return args;
}

export function createOpenCodeAdapter(opts = {}) {
  const base = opts.command ? { command: opts.command, args: opts.args || [] } : resolveCliBin('opencode');
  const env = opts.env || process.env;
  const exportTimeoutMs = Number(opts.exportTimeoutMs) > 0 ? Number(opts.exportTimeoutMs) : 15000;

  async function available() {
    if (base.command === 'opencode') return probeCliVersion('opencode --version').ok;
    try { return fs.existsSync(base.args.length ? base.args[0] : base.command); }
    catch { return false; }
  }

  async function capabilityInfo() {
    const probe = probeCliVersion('opencode --version');
    return {
      adapter: 'opencode',
      version: probe.version,
      available: base.command === 'opencode' ? probe.ok : await available(),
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

  async function ensureSession({ session }) {
    if (session?.external_session_id) {
      return { externalSessionId: session.external_session_id, created: false };
    }
    const id = 'ses_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    return { externalSessionId: id, created: true };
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
      Object.assign(runEnv, {
        XDG_CONFIG_HOME: session.isolated_xdg_config,
        OPENCODE_CONFIG_DIR: path.dirname(configPath),
        OPENCODE_CONFIG: configPath,
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1'
      });
      delete runEnv.OPENCODE_CLI_CONFIG_CONTENT;
    }
    return runEnv;
  }

  async function runTurn({ session, text, onEvent, signal }) {
    if (!session?.external_session_id) throw new Error('会话还没绑定外部 Session ID');
    if (!session.working_directory) throw new Error('会话没有工作目录');

    const args = buildOpenCodeRunArgs({ session, baseArgs: base.args, readOnlyAgent: opts.readOnlyAgent });
    const configPath = session.readonly_config || opts.readOnlyConfig || '';
    if (session.read_only && !configPath) throw new Error('只读会话缺少 OpenCode 权限配置');

    let lastMessageID = null;
    let finalReason = null;
    let sawError = false;
    let errorMessage = '';
    let usage = null;
    let lastStepInputTokens = null;
    const steps = [];
    let current = [];

    const onLine = (line) => {
      const parsed = parseEventLine(line);
      if (!parsed) return;
      const raw = parseJsonObject(line);
      if (raw && typeof onEvent === 'function') onEvent(raw);

      if (parsed.messageID) lastMessageID = parsed.messageID;
      if (parsed.type === 'step_start') {
        if (current.length) steps.push(current);
        current = [];
      } else if (parsed.type === 'text' && parsed.text) {
        current.push(parsed.text);
      } else if (parsed.type === 'step_finish') {
        finalReason = parsed.finishReason;
        const tokens = parsed.tokens;
        const read = reportedNumber(tokens?.cache?.read);
        const write = reportedNumber(tokens?.cache?.write);
        const input = sumKnown(reportedNumber(tokens?.input), read, write);
        if (input !== null) lastStepInputTokens = input;
        const output = reportedNumber(tokens?.output);
        const reasoning = reportedNumber(tokens?.reasoning);
        usage = mergeUsageStep(usage, {
          input_tokens: input, output_tokens: output, reasoning_tokens: reasoning,
          cache_read_tokens: read, cache_write_tokens: write,
          total_tokens: reportedNumber(tokens?.total) ?? sumKnown(input, output, reasoning),
          cost: parsed.cost
        });
      } else if (parsed.type === 'error') {
        sawError = true;
        if (parsed.error) errorMessage = parsed.error;
      }
    };

    const proc = await runJsonlProcess({
      command: base.command,
      args,
      cwd: session.working_directory,
      env: sessionEnv(session, configPath),
      text,
      signal,
      onEvent,
      onLine,
      emitStdinError: true
    });

    if (current.length) steps.push(current);
    return {
      externalRef: lastMessageID,
      resultText: steps.length ? steps[steps.length - 1].join('\n') : '',
      exitCode: proc.code,
      finalReason: finalReason || (sawError ? 'error' : null),
      error: errorMessage,
      usage: knownUsage(usage),
      contextTokens: lastStepInputTokens,
      stderr: proc.stderr,
      stdinError: proc.stdinError ? proc.stdinError.message : null,
      aborted: proc.aborted
    };
  }

  async function exportSession({ session }) {
    if (!session?.external_session_id) throw new Error('会话还没绑定外部 Session ID');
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
        if (err) reject(new Error('导出失败：' + String(stderr || err.message || err).slice(0, 300)));
        else resolve(stdout);
      });
    });

    const json = parseJsonObject(out);
    if (!json) throw new Error('导出结果不是 JSON');
    if (!json.info) throw new Error('导出结果没有 info');
    return summarizeExport(json);
  }

  return { kind: 'opencode', available, capabilityInfo, ensureSession, runTurn, exportSession };
}
