// test-codex-agent.mjs —— Codex Adapter 的会话/JSONL/只读参数
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  codexReasoningEffort, createCodexAdapter, parseCodexEventLine, summarizeCodex
} from './codex-agent.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'test-fixtures', 'fake-codex.mjs');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

console.log('\n=== 1. JSONL 解析 ===');
{
  eq('thread.started', parseCodexEventLine('{"type":"thread.started","thread_id":"t1"}').threadId, 't1');
  eq('item 文本', parseCodexEventLine('{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}').item.text, 'OK');
  eq('error 顶层 message', parseCodexEventLine('{"type":"error","message":"Reconnecting... 2/5 (timeout)"}').message, 'Reconnecting... 2/5 (timeout)');
  eq('坏行 null', parseCodexEventLine('nope'), null);
  const s = summarizeCodex([
    { type: 'thread.started', threadId: 't1' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'OK' } },
    { type: 'turn.completed' }
  ], 0);
  eq('完成状态', s.status, 'completed');
  eq('取 thread ID', s.externalSessionId, 't1');
  eq('取最后正文', s.resultText, 'OK');
  eq('完成事件没有用量时返回 null', s.usage, null);
  const completed = [
    { input_tokens: 100, cached_input_tokens: 90, output_tokens: 20 },
    { input_tokens: 20, cached_input_tokens: 40, output_tokens: 5 }
  ].map(usage => parseCodexEventLine(JSON.stringify({ type: 'turn.completed', usage })));
  eq('只合并完成事件，避免重复计入缓存和推理', summarizeCodex([
    { type: 'item.completed', usage: { input_tokens: 500 } }, ...completed
  ], 0).usage, {
    input_tokens: 120, output_tokens: 25, reasoning_tokens: null, cache_read_tokens: 110,
    cache_write_tokens: null, total_tokens: 145, cost: null
  });
  const u = summarizeCodex([{ type: 'thread.started', threadId: 't1' }], 0);
  eq('缺终态 unknown', u.status, 'unknown');
}

console.log('\n=== 2. 新会话与 resume ===');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-'));
  const adapter = createCodexAdapter({
    command: process.execPath, args: [FIXTURE],
    env: { ...process.env }, exitGraceMs: 100
  });
  const schemaPath = path.join(tmp, 'review.schema.json');
  const first = await adapter.runTurn({
    session: {
      working_directory: tmp, external_session_id: null, role: 'review',
      read_only: true, effort: 'high'
    },
    text: '第一轮', onEvent: () => {}, signal: new AbortController().signal,
    outputSchemaPath: schemaPath
  });
  eq('新会话完成', first.status, 'completed');
  eq('返回 thread ID', first.externalSessionId, 'thread_fake_001');
  eq('runTurn 返回归一化用量', first.usage, {
    input_tokens: 1, output_tokens: 1, reasoning_tokens: null, cache_read_tokens: null,
    cache_write_tokens: null, total_tokens: 2, cost: null
  });
  ok('只读参数进入命令行', first.resultText.includes('-s read-only'));
  ok('自动只读不允许升级权限', first.resultText.includes('approval_policy="never"'));
  ok('推理档位进入命令行', first.resultText.includes('-c model_reasoning_effort=high'));
  ok('结构化输出进入命令行', first.resultText.includes('--output-schema ' + schemaPath));
  ok('prompt 走 stdin', first.resultText.includes('第一轮'));
  const second = await adapter.runTurn({
    session: {
      working_directory: tmp, external_session_id: 'thread_fake_001', role: 'review',
      read_only: true, effort: 'max'
    },
    text: '第二轮', onEvent: () => {}, signal: new AbortController().signal,
    outputSchemaPath: schemaPath
  });
  ok('resume 带原 thread', second.resultText.includes('resume thread_fake_001'));
  ok('max 映射为 xhigh', second.resultText.includes('-c model_reasoning_effort=xhigh'));
  ok('resume 也带结构化输出', second.resultText.includes('--output-schema ' + schemaPath));
  eq('resume 后 thread 不变', second.externalSessionId, 'thread_fake_001');
  eq('档位映射函数', codexReasoningEffort('max'), 'xhigh');
  const stuck = await adapter.runTurn({
    session: { working_directory: tmp, role: 'review' }, text: 'HANG_AFTER_TURN'
  });
  eq('已结束模型回合的挂起 CLI 被回收', stuck.completedBeforeCleanup, true);
  eq('仍保留实际进程退出码', stuck.exitCode, null);
  eq('已收到结束事件时保留正文', stuck.resultText.includes('HANG_AFTER_TURN'), true);
  const failed = await adapter.runTurn({
    session: { working_directory: tmp, role: 'review' }, text: 'FAIL_AFTER_TURN'
  });
  eq('自然退出非零仍算失败', failed.status, 'failed');
  eq('自然失败不冒充清理', failed.completedBeforeCleanup, false);
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
