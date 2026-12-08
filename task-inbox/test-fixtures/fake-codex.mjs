import fs from 'node:fs';
// 假 codex CLI：验证新会话/原 thread resume、JSONL 和只读参数。
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
const lastFile = outIdx >= 0 ? args[outIdx + 1] : '';
const resumeIdx = args.indexOf('resume');
const thread = resumeIdx >= 0 ? args[resumeIdx + 1] : 'thread_fake_001';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const emit = (x) => process.stdout.write(JSON.stringify(x) + '\n');
  emit({ type: 'thread.started', thread_id: thread });
  emit({ type: 'turn.started' });
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'FAKE:' + args.join(' ') + '|' + input.trim() } });
  emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  if (lastFile) {
    try { fs.writeFileSync(lastFile, 'FAKE_LAST'); } catch { /* ignore */ }
  }
  if (input.includes('HANG_AFTER_TURN')) setInterval(() => {}, 1000);
  else process.exit(input.includes('FAIL_AFTER_TURN') ? 1 : 0);
});
