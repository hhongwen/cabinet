// test-handoff.mjs —— 1C-1 H4 Handoff crash windows
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-handoff-'));
const core = createCore(tmp); core.init();
const task = core.add({ title: 'H4 交接', project: 'Cabinet' });
const session = core.createSession({ taskId: task.id, role: 'review', agent: 'codex', workingDirectory: tmp });
let seq = 0;
function makeHandoff(status, opts = {}) {
  return core.createHandoff({
    taskId: task.id, role: 'review', targetSessionId: session.id, targetAgent: 'codex',
    materialHash: 'h' + (++seq), body: '固定材料', refs: {}, idempotencyKey: 'k' + seq,
    status
  });
}
function turnWith(status) {
  const t = core.startTurn(session.id, '测试');
  core.markTurnRunning(t.id, { eventsFile: null });
  core.finishTurn(t.id, { status, resultText: '' });
  return t;
}

console.log('\n=== 1. 保存前崩溃：created 不动 ===');
{
  const h = makeHandoff('created');
  const n = core.recoverHandoffs();
  ok('恢复扫描执行', n >= 0);
  eq('created 保持可重试', core.getHandoff(h.id).status, 'created');
}

console.log('\n=== 2. 已发送未回执：sending → unknown ===');
{
  const h = makeHandoff('sending');
  const t = turnWith('unknown');
  core.updateHandoff(h.id, { turnId: t.id });
  core.recoverHandoffs();
  eq('sending 无完成 Turn 变 unknown', core.getHandoff(h.id).status, 'unknown');
  ok('错误说明不自动重发', /不自动重发/.test(core.getHandoff(h.id).error));
}

console.log('\n=== 3. 回执已落但 Turn 完成：sending → delivered ===');
{
  const h = makeHandoff('sending');
  const t = turnWith('completed');
  core.updateHandoff(h.id, { turnId: t.id });
  core.recoverHandoffs();
  eq('完成 Turn 收成 delivered', core.getHandoff(h.id).status, 'delivered');
  ok('回执记录 Turn', core.getHandoff(h.id).receipt.includes(t.id));
}

console.log('\n=== 4. failed 带 turn_id：材料可能已发 → unknown ===');
{
  const h = makeHandoff('failed');
  const t = turnWith('failed');
  core.updateHandoff(h.id, { turnId: t.id });
  core.recoverHandoffs();
  eq('failed+turn 变 unknown', core.getHandoff(h.id).status, 'unknown');
}

console.log('\n=== 5. failed 无 turn_id：确认未发送，可重试 ===');
{
  const h = makeHandoff('failed');
  core.recoverHandoffs();
  eq('无 turn 的 failed 保持 failed', core.getHandoff(h.id).status, 'failed');
  eq('可安全重试', core.getHandoff(h.id).turn_id, null);
}

console.log('\n=== 5b. failed + turn_id 不能被重置重发 ===');
{
  const h = makeHandoff('created');
  const t = turnWith('failed');
  core.updateHandoff(h.id, { status: 'failed', turnId: t.id });
  const same = core.createHandoff({
    taskId: task.id, role: 'review', targetSessionId: session.id, targetAgent: 'codex',
    materialHash: 'h-reset', body: '不应重发', refs: {}, idempotencyKey: h.idempotency_key,
    status: 'created'
  });
  eq('带 Turn 的 failed 不被重置', same.status, 'failed');
  eq('Turn 仍保留', same.turn_id, t.id);
  eq('材料未被改写', same.material_hash, h.material_hash);
}

console.log('\n=== 6. 幂等键不重复创建 ===');
{
  const h = makeHandoff('created');
  const again = core.createHandoff({
    taskId: task.id, role: 'review', targetSessionId: session.id, targetAgent: 'codex',
    materialHash: h.material_hash, body: h.body, refs: {}, idempotencyKey: h.idempotency_key,
    status: 'created'
  });
  eq('同幂等键同一条', again.id, h.id);
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
