// test-codex-agent.mjs —— Codex Adapter 的会话/JSONL/只读参数
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodexAdapter, parseCodexEventLine, summarizeCodex } from './codex-agent.mjs';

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
  const u = summarizeCodex([{ type: 'thread.started', threadId: 't1' }], 0);
  eq('缺终态 unknown', u.status, 'unknown');
}

console.log('\n=== 2. 新会话与 resume ===');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-'));
  const adapter = createCodexAdapter({
    command: process.execPath, args: [FIXTURE],
    env: { ...process.env }
  });
  const first = await adapter.runTurn({
    session: { working_directory: tmp, external_session_id: null, role: 'review', read_only: true },
    text: '第一轮', onEvent: () => {}, signal: new AbortController().signal
  });
  eq('新会话完成', first.status, 'completed');
  eq('返回 thread ID', first.externalSessionId, 'thread_fake_001');
  ok('只读参数进入命令行', first.resultText.includes('-s read-only'));
  ok('prompt 走 stdin', first.resultText.includes('第一轮'));
  const second = await adapter.runTurn({
    session: { working_directory: tmp, external_session_id: 'thread_fake_001', role: 'review', read_only: true },
    text: '第二轮', onEvent: () => {}, signal: new AbortController().signal
  });
  ok('resume 带原 thread', second.resultText.includes('resume thread_fake_001'));
  eq('resume 后 thread 不变', second.externalSessionId, 'thread_fake_001');
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
