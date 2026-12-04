// readonly-analysis.mjs —— 一次只读分析的编排层
//
// 它把三件事串起来：
//   1. readonly-workspace.mjs 准备干净快照
//   2. opencode-agent.mjs 用专用只读 Agent 跑一轮
//   3. 原始事件落盘，结果和版本信息一起返回
//
// 这里不决定「这条需求要不要查」，那是 1B 的触发逻辑；也不写 TaskContext。
// 先把「能安全地查、查得到、查完不留痕」证明出来。

import fs from 'node:fs';
import path from 'node:path';

import { createOpenCodeAdapter } from './opencode-agent.mjs';
import { prepareReadOnlyWorkspace } from './readonly-workspace.mjs';
export { prepareReadOnlyWorkspace };

const DEFAULT_MODEL = process.env.CABINET_READONLY_MODEL || 'magpie/auto/deepseek-v4.1-flash';
const DEFAULT_TIMEOUT = 5 * 60 * 1000;

export function buildSnapshotContext(meta) {
  const lines = ['【只读分析快照】'];
  lines.push('这是 Cabinet 生成的临时快照，不包含 .git、密钥、日志、数据库和依赖目录。');
  for (const repo of meta.repos || []) {
    const at = repo.name && repo.name !== '.' ? repo.name : '仓库';
    const version = repo.head_short ? `${repo.branch || 'detached'}@${repo.head_short}` : '非 Git 目录';
    const dirty = repo.dirty ? `，工作区有 ${repo.dirty_files} 个未提交改动` : '';
    lines.push(`- ${at}: ${version}${dirty}`);
  }
  lines.push('引用出处时使用快照内的相对路径和行号；版本以上面的 HEAD 为准。');
  lines.push('');
  return lines.join('\n');
}

function newSessionId() {
  return 'ses_ro_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * 跑一次只读分析。
 *
 * @param {object} opts
 * @param {string[]} opts.dirs          项目目录
 * @param {string} opts.prompt          给分析 Agent 的问题
 * @param {string} [opts.model]
 * @param {string} [opts.baseDir]       快照/事件父目录
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.sessionId]     复用同一外部会话时传入
 * @param {boolean} [opts.keep]         保留快照（默认清理）
 * @param {function} [opts.onEvent]
 */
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
    try { stream.write(JSON.stringify(ev) + '\n'); } catch { /* 事件文件写不进去不阻断分析 */ }
    if (typeof opts.onEvent === 'function') {
      try { opts.onEvent(ev); } catch { /* 回调失败不阻断 */ }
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

  const output = {
    id: prepared.id,
    root: prepared.root,
    workspace: prepared.workspace,
    eventsFile,
    metaPath: prepared.metaPath,
    meta: prepared.meta,
    sessionId: session.external_session_id,
    text: result && result.resultText ? result.resultText : '',
    result,
    error: error ? String(error.message || error) : '',
    timedOut,
    aborted: controller.signal.aborted && !timedOut
  };

  // prepared 由调用方拥有：验证结束后它还要校验引用，再由调用方清理。
  if (opts.prepared) {
    output.workspace = prepared.workspace;
    output.cleanup = () => prepared.cleanup();
  } else if (opts.keep === true) {
    output.cleanup = () => prepared.cleanup();
  } else {
    prepared.cleanupWorkspace();
    output.workspace = null;
    output.cleanup = () => prepared.cleanup();
  }

  if (error) throw Object.assign(error, { output });
  return output;
}
