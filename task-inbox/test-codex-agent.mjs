// test-codex-agent.mjs —— Codex Adapter 的会话/JSONL/只读参数
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexReasoningEffort, createCodexAdapter, parseCodexEventLine, summarizeCodex } from './codex-agent.mjs';
import { createSuite, mkTmp, rmDir } from './test-helpers.mjs';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-codex.mjs');
const { ok, eq, section, done } = createSuite();

section('1. JSONL 解析');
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
eq('缺终态 unknown', summarizeCodex([{ type: 'thread.started', threadId: 't1' }], 0).status, 'unknown');

section('2. 新会话与 resume');
const tmp = mkTmp('codex-adapter-');
const adapter = createCodexAdapter({ command: process.execPath, args: [FIXTURE], env: { ...process.env }, exitGraceMs: 100 });
const schemaPath = path.join(tmp, 'review.schema.json');
const run = (session, text, extra = {}) => adapter.runTurn({
  session: { working_directory: tmp, role: 'review', ...session },
  text, onEvent: () => {}, signal: new AbortController().signal, ...extra
});

const first = await run({ external_session_id: null, read_only: true, effort: 'high' }, '第一轮', { outputSchemaPath: schemaPath });
eq('新会话完成', first.status, 'completed');
eq('返回 thread ID', first.externalSessionId, 'thread_fake_001');
eq('runTurn 返回归一化用量', first.usage, {
  input_tokens: 1, output_tokens: 1, reasoning_tokens: null, cache_read_tokens: null,
  cache_write_tokens: null, total_tokens: 2, cost: null
});
for (const [label, needle] of [
  ['只读参数进入命令行', '-s read-only'],
  ['自动只读不允许升级权限', 'approval_policy="never"'],
  ['推理档位进入命令行', '-c model_reasoning_effort=high'],
  ['结构化输出进入命令行', '--output-schema ' + schemaPath],
  ['prompt 走 stdin', '第一轮']
]) ok(label, first.resultText.includes(needle));

const second = await run({ external_session_id: 'thread_fake_001', read_only: true, effort: 'max' }, '第二轮', { outputSchemaPath: schemaPath });
for (const [label, needle] of [
  ['resume 带原 thread', 'resume thread_fake_001'],
  ['max 映射为 xhigh', '-c model_reasoning_effort=xhigh'],
  ['resume 也带结构化输出', '--output-schema ' + schemaPath]
]) ok(label, second.resultText.includes(needle));
eq('resume 后 thread 不变', second.externalSessionId, 'thread_fake_001');
eq('档位映射函数', codexReasoningEffort('max'), 'xhigh');

const stuck = await run({}, 'HANG_AFTER_TURN');
eq('已结束模型回合的挂起 CLI 被回收', stuck.completedBeforeCleanup, true);
eq('仍保留实际进程退出码', stuck.exitCode, null);
eq('已收到结束事件时保留正文', stuck.resultText.includes('HANG_AFTER_TURN'), true);

const failed = await run({}, 'FAIL_AFTER_TURN');
eq('自然退出非零仍算失败', failed.status, 'failed');
eq('自然失败不冒充清理', failed.completedBeforeCleanup, false);

done(() => rmDir(tmp));
