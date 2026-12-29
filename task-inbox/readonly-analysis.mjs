import fs from 'node:fs';
import path from 'node:path';

import { createOpenCodeAdapter } from './opencode-agent.mjs';
import { prepareReadOnlyWorkspace } from './readonly-workspace.mjs';
export { prepareReadOnlyWorkspace };

const DEFAULT_MODEL = process.env.CABINET_READONLY_MODEL || 'magpie/auto/deepseek-v4.1-flash';
const DEFAULT_TIMEOUT = 5 * 60 * 1000;
const newSessionId = () => 'ses_ro_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export function buildSnapshotContext(meta) {
  const lines = [
    '【只读分析快照】',
    '这是 Cabinet 生成的临时快照，不包含 .git、密钥、日志、数据库和依赖目录。'
  ];
  for (const repo of meta.repos || []) {
    const at = repo.name && repo.name !== '.' ? repo.name : '仓库';
    const version = repo.head_short ? `${repo.branch || 'detached'}@${repo.head_short}` : '非 Git 目录';
    const dirty = repo.dirty ? `，工作区有 ${repo.dirty_files} 个未提交改动` : '';
    lines.push(`- ${at}: ${version}${dirty}`);
  }
  lines.push('引用出处时使用快照内的相对路径和行号；版本以上面的 HEAD 为准。', '');
  return lines.join('\n');
}

export async function runReadOnlyAnalysis(opts = {}) {
  const prompt = String(opts.prompt || '').trim();
  if (!prompt) throw new Error('分析问题不能为空');

  const prepared = opts.prepared || prepareReadOnlyWorkspace({
    dirs: opts.dirs,
    baseDir: opts.baseDir,
    runId: opts.runId,
    maxFileBytes: opts.maxFileBytes,
    maxFiles: opts.maxFiles
  });

  const eventsFile = path.join(prepared.root, 'events.jsonl');
  const stream = fs.createWriteStream(eventsFile, { flags: 'a' });
  const onEvent = (ev) => {
    try { stream.write(JSON.stringify(ev) + '\n'); } catch { /* ignore */ }
    if (typeof opts.onEvent === 'function') {
      try { opts.onEvent(ev); } catch { /* ignore */ }
    }
  };

  const session = {
    id: newSessionId(),
    external_session_id: opts.sessionId || newSessionId(),
    working_directory: prepared.workspace,
    model: opts.model || DEFAULT_MODEL,
    read_only: true,
    readonly_config: prepared.configPath
  };

  const adapter = opts.adapter || createOpenCodeAdapter({
    readOnlyAgent: 'cabinet-readonly',
    env: opts.env || process.env
  });

  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  let result = null;
  let error = null;
  try {
    result = await adapter.runTurn({
      session,
      text: buildSnapshotContext(prepared.meta) + prompt,
      onEvent,
      signal: controller.signal
    });
  } catch (e) {
    error = e;
  } finally {
    clearTimeout(timer);
    await new Promise((resolve) => stream.end(resolve));
  }

  const keepWorkspace = !!(opts.prepared || opts.keep === true);
  if (!keepWorkspace) prepared.cleanupWorkspace();
  const output = {
    id: prepared.id,
    root: prepared.root,
    workspace: keepWorkspace ? prepared.workspace : null,
    eventsFile,
    metaPath: prepared.metaPath,
    meta: prepared.meta,
    sessionId: session.external_session_id,
    text: result?.resultText || '',
    result,
    error: error ? String(error.message || error) : '',
    timedOut,
    aborted: controller.signal.aborted && !timedOut,
    cleanup: () => prepared.cleanup()
  };

  if (error) throw Object.assign(error, { output });
  return output;
}
