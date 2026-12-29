import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { reportedNumber, sumKnown, mergeUsageStep, knownUsage } from './usage-metrics.mjs';
import { parseJsonObject, probeCliVersion, runJsonlProcess } from './cli-agent-common.mjs';

export function parseCodexEventLine(line) {
  const e = parseJsonObject(line);
  if (!e) return null;
  return {
    type: String(e.type || ''),
    threadId: e.thread_id || null,
    item: e.item && typeof e.item === 'object' ? e.item : null,
    usage: e.usage || null,
    error: e.error || null,
    message: typeof e.message === 'string' ? e.message : null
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
  let usage = null;
  let lastStepInputTokens = null;
  for (const e of events || []) {
    if (e.type === 'thread.started' && e.threadId) externalSessionId = e.threadId;
    if (e.type === 'turn.completed') {
      finalReason = 'completed';
      const { input_tokens, output_tokens, cached_input_tokens } = e.usage ?? {};
      const input = reportedNumber(input_tokens);
      if (input !== null) lastStepInputTokens = input;
      const output = reportedNumber(output_tokens);
      const read = reportedNumber(cached_input_tokens);
      usage = mergeUsageStep(usage, {
        input_tokens: input, output_tokens: output,
        reasoning_tokens: null,
        cache_read_tokens: input !== null && read !== null ? Math.min(read, input) : read,
        cache_write_tokens: null, total_tokens: sumKnown(input, output), cost: null
      });
    }
    if (e.type === 'turn.failed' || e.type === 'error') { failed = true; finalReason = 'failed'; }
    if (e.type === 'item.completed' && e.item?.type === 'agent_message'
      && typeof e.item.text === 'string') resultText = e.item.text;
  }
  const status = failed || (exitCode !== null && exitCode !== 0)
    ? 'failed'
    : (finalReason === 'completed' ? 'completed' : 'unknown');
  return { externalSessionId, finalReason, resultText, status, usage: knownUsage(usage), contextTokens: lastStepInputTokens };
}

export function createCodexAdapter(opts = {}) {
  const command = opts.command || (process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
  const baseArgs = opts.args || [];
  const env = opts.env || process.env;
  const exitGraceMs = opts.exitGraceMs ?? 5000;

  const probe = () => probeCliVersion(command, ['--version'], { shell: useShell });
  async function available() { return probe().ok; }

  async function capabilityInfo() {
    const { ok, version } = probe();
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
    const externalSessionId = session?.external_session_id || null;
    return { externalSessionId, created: !externalSessionId };
  }

  function isolatedCodexHome(session) {
    const stateDir = session.isolated_agent_state_dir;
    if (!stateDir) throw new Error('飞书 Codex 缺少隔离状态目录');
    const codexHome = path.join(stateDir, 'codex');
    for (const dir of [stateDir, codexHome]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('飞书 Codex 状态目录无效');
      fs.chmodSync(dir, 0o700);
    }
    const readable = [session.working_directory, session.isolated_attachment_dir]
      .filter(Boolean).map((dir) => fs.realpathSync(dir));
    const policy = [
      'default_permissions = "cabinet_feishu"',
      'approval_policy = "never"',
      'web_search = "disabled"',
      'project_doc_max_bytes = 0',
      'project_root_markers = []',
      ...(session.model ? ['model = ' + JSON.stringify(session.model)] : []),
      ...(session.effort ? ['model_reasoning_effort = ' + JSON.stringify(codexReasoningEffort(session.effort))] : []),
      '[permissions.cabinet_feishu.filesystem]',
      '":minimal" = "read"',
      ...[...new Set(readable)].map((dir) => JSON.stringify(dir) + ' = "read"'),
      '[permissions.cabinet_feishu.network]',
      'enabled = false',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(codexHome, 'config.toml'), policy, { mode: 0o600 });

    const auth = path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
    const isolatedAuth = path.join(codexHome, 'auth.json');
    if (auth !== isolatedAuth && fs.existsSync(auth) && !fs.lstatSync(isolatedAuth, { throwIfNoEntry: false })) {
      try { fs.symlinkSync(auth, isolatedAuth, 'file'); }
      catch (e) {
        if (!['EACCES', 'EPERM', 'ENOSYS', 'EEXIST'].includes(e.code)) throw e;
        if (e.code !== 'EEXIST') {
          fs.copyFileSync(auth, isolatedAuth, fs.constants.COPYFILE_EXCL);
          fs.chmodSync(isolatedAuth, 0o600);
        }
      }
    }
    return codexHome;
  }

  async function runTurn({ session, text, onEvent, signal, outputSchemaPath = '' }) {
    if (!session?.working_directory) throw new Error('会话没有工作目录');
    const isolated = session.isolated_feishu === true;
    const readOnly = isolated || session.read_only === true || session.role === 'review';
    const lastFile = isolated ? '' : path.join(os.tmpdir(), 'codex-last-' + randomUUID() + '.txt');
    const effort = codexReasoningEffort(session.effort);
    const args = [
      ...baseArgs,
      'exec', '--json', '--skip-git-repo-check',
      ...(isolated ? ['--ignore-rules', '--strict-config'] : [
        '-s', readOnly ? 'read-only' : 'workspace-write',
        ...(session.read_only ? ['-c', 'approval_policy="never"'] : []),
        '-C', session.working_directory, '-o', lastFile
      ]),
      ...(!isolated && effort ? ['-c', 'model_reasoning_effort=' + effort] : []),
      ...(outputSchemaPath ? ['--output-schema', outputSchemaPath] : []),
      ...(!isolated && session.model ? ['-m', session.model] : []),
      ...(session.external_session_id ? ['resume', session.external_session_id] : []),
      '-'
    ];

    const events = [];
    let exitTimer;
    let completedBeforeCleanup = false;
    const onLine = (line, { child, stop }) => {
      const e = parseCodexEventLine(line);
      if (!e) return;
      events.push(e);
      if (typeof onEvent === 'function') onEvent({ type: e.type, ...e, raw: line });
      if (e.type === 'turn.completed' && !exitTimer) {
        exitTimer = setTimeout(() => {
          const terminal = summarizeCodex(events, null);
          if (signal?.aborted || terminal.status !== 'completed' || !terminal.resultText || !terminal.externalSessionId) return;
          completedBeforeCleanup = true;
          stop();
          child.stdout.destroy();
          child.stderr.destroy();
        }, exitGraceMs);
      }
    };

    let proc;
    try {
      proc = await runJsonlProcess({
        command,
        args,
        cwd: session.working_directory,
        env: { ...env, PWD: session.working_directory, ...(isolated ? { CODEX_HOME: isolatedCodexHome(session) } : {}) },
        shell: useShell,
        text,
        signal,
        onEvent,
        onLine
      });
    } finally {
      clearTimeout(exitTimer);
    }

    let last = '';
    if (lastFile) {
      try { last = fs.readFileSync(lastFile, 'utf8').trim(); } catch { /* no output file */ }
      try { fs.unlinkSync(lastFile); } catch { /* temp */ }
    }
    const sum = summarizeCodex(events, completedBeforeCleanup ? null : proc.code);
    if (!sum.resultText && last) sum.resultText = last;
    return {
      externalSessionId: sum.externalSessionId,
      resultText: sum.resultText,
      exitCode: proc.code,
      finalReason: sum.finalReason,
      completedBeforeCleanup: completedBeforeCleanup && sum.status === 'completed',
      status: sum.status,
      usage: sum.usage,
      stderr: proc.stderr,
      aborted: proc.aborted
    };
  }

  async function exportSession() {
    throw new Error('Codex 当前适配器没有可核对的 export 能力');
  }

  return { kind: 'codex', available, capabilityInfo, ensureSession, runTurn, exportSession };
}
