// test-handoff.mjs —— 1C-1 H4 Handoff crash windows
import { createSuite, openCore, runFakeTurn } from './test-helpers.mjs';

const { ok, eq, section, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-handoff-');
const task = core.add({ title: 'H4 交接', project: 'Cabinet' });
const session = core.createSession({ taskId: task.id, role: 'review', agent: 'codex', workingDirectory: tmp });
let seq = 0;
const makeHandoff = (status, extra = {}) => core.createHandoff({
  taskId: task.id, role: 'review', targetSessionId: session.id, targetAgent: 'codex',
  materialHash: 'h' + (++seq), body: '固定材料', refs: {}, idempotencyKey: 'k' + seq,
  status, ...extra
});
const turnWith = (status) => runFakeTurn(core, session.id, '测试', { status, resultText: '' });

section('1. 保存前崩溃：created 不动');
const h1 = makeHandoff('created');
ok('恢复扫描执行', core.recoverHandoffs() >= 0);
eq('created 保持可重试', core.getHandoff(h1.id).status, 'created');

section('2-5. recoverHandoffs 崩溃窗口状态机');
for (const [label, initStatus, turnStatus, expectStatus, checkExtra] of [
  ['sending 无完成 Turn 变 unknown', 'sending', 'unknown', 'unknown',
    (h) => ok('错误说明不自动重发', /不自动重发/.test(h.error))],
  ['完成 Turn 收成 delivered', 'sending', 'completed', 'delivered',
    (h, t) => ok('回执记录 Turn', h.receipt.includes(t.id))],
  ['failed+turn 变 unknown', 'failed', 'failed', 'unknown', null],
  ['无 turn 的 failed 保持 failed', 'failed', null, 'failed',
    (h) => eq('可安全重试', h.turn_id, null)]
]) {
  const h = makeHandoff(initStatus);
  const t = turnStatus ? turnWith(turnStatus) : null;
  if (t) core.updateHandoff(h.id, { turnId: t.id });
  core.recoverHandoffs();
  const got = core.getHandoff(h.id);
  eq(label, got.status, expectStatus);
  if (checkExtra) checkExtra(got, t);
}

section('5b. failed + turn_id 不能被重置重发');
const h5 = makeHandoff('created');
const t5 = turnWith('failed');
core.updateHandoff(h5.id, { status: 'failed', turnId: t5.id });
const same = makeHandoff('created', { materialHash: 'h-reset', body: '不应重发', idempotencyKey: h5.idempotency_key });
eq('带 Turn 的 failed 不被重置', same.status, 'failed');
eq('Turn 仍保留', same.turn_id, t5.id);
eq('材料未被改写', same.material_hash, h5.material_hash);

section('6. 幂等键不重复创建');
const h6 = makeHandoff('created');
const again = makeHandoff('created', { materialHash: h6.material_hash, body: h6.body, idempotencyKey: h6.idempotency_key });
eq('同幂等键同一条', again.id, h6.id);

done(cleanup);
