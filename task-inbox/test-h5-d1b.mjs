#!/usr/bin/env node
// test-h5-d1b.mjs —— 1C-1 H5 D1B 联合验收（隔离数据目录/假 Adapter）
//
// 覆盖：
//   1. 关窗/重开
//   2. Runtime 被 SIGKILL（模拟断电）后恢复
//   3. 外部 Session 不可用
//   4. 工作目录变化被拒
//   5. 授权撤销阻止已排队查证
//   6. 不确定交接不重复发送
//
// 真实 OpenCode/Codex 的 H3 已有单独真实脚本；这里专门验 D1B 生命周期。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openRuntime } from './runtime.mjs';
import { createVerificationQueue } from './verification.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-h5-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const fast = {
  kind: 'opencode',
  async available() { return true; },
  async ensureSession({ session }) { return { externalSessionId: session.external_session_id || 'ses_h5_fast', created: true }; },
  async runTurn({ onEvent }) {
    onEvent({ type: 'step_start', part: { messageID: 'msg_h5' } });
    onEvent({ type: 'text', text: '完成', part: {} });
    onEvent({ type: 'step_finish', part: { reason: 'stop' } });
    return { resultText: '完成', exitCode: 0, finalReason: 'stop' };
  },
  async exportSession() { return { outcome: 'succeeded', status: 'idle', messages: [] }; }
};
const unavailable = {
  kind: 'opencode',
  async available() { return false; },
  async ensureSession() { throw new Error('不应该走到'); },
  async runTurn() { throw new Error('不应该走到'); },
  async exportSession() { throw new Error('不应该走到'); }
};

console.log('\n=== 1. 关窗 / 重开 ===');
{
  const data = path.join(tmp, 'reopen');
  let rt = await openRuntime({ dataDir: data, port: 46480, startOptions: { ports: [46480], adapters: [fast], summarize: false }, log: () => {} });
  const t = rt.core.add({ title: '重开任务', project: 'Cabinet' });
  await rt.stop();
  rt = await openRuntime({ dataDir: data, port: 46480, startOptions: { ports: [46480], adapters: [fast], summarize: false }, log: () => {} });
  ok('重开后任务还在', !!rt.core.getTask(t.id));
  ok('重开后锁可用', fs.existsSync(path.join(data, 'server.lock')));
  await rt.stop();
}

console.log('\n=== 2. 外部 Session 不可用 ===');
{
  const data = path.join(tmp, 'unavailable');
  const rt = await openRuntime({ dataDir: data, port: 46481, startOptions: { ports: [46481], adapters: [unavailable], summarize: false }, log: () => {} });
  const t = rt.core.add({ title: '不可用任务', project: 'Cabinet' });
  const s = rt.core.createSession({ taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: data });
  const { done } = rt.started.runner.start({ sessionId: s.id, text: '做点事' });
  const turn = await done;
  eq('不可用时 Turn failed', turn.status, 'failed');
  ok('错误说清不可用', /不可用/.test(turn.error), turn.error);
  eq('没有留下运行中 Turn', rt.core.countOpenTurns(), 0);
  await rt.stop();
}

console.log('\n=== 3. 工作目录变化被拒 ===');
{
  const data = path.join(tmp, 'dirchange');
  const other = path.join(tmp, 'other');
  fs.mkdirSync(other, { recursive: true });
  const rt = await openRuntime({ dataDir: data, port: 46482, startOptions: { ports: [46482], adapters: [fast], summarize: false }, log: () => {} });
  const t = rt.core.add({ title: '目录变化任务', project: 'Cabinet' });
  const s = rt.core.createSession({ taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: data });
  await rt.started.runner.start({ sessionId: s.id, text: '一轮' }).done;
  let err = null;
  try { rt.core.updateSession(s.id, { working_directory: other }); } catch (e) { err = e.message; }
  ok('首次发送后改目录被拒', /不能改/.test(String(err)), String(err));
  await rt.stop();
}

console.log('\n=== 4. 授权撤销阻止已排队查证 ===');
{
  const data = path.join(tmp, 'auth');
  const rt = await openRuntime({ dataDir: data, port: 46483, startOptions: { ports: [46483], adapters: [fast], summarize: false }, log: () => {} });
  const p = rt.core.addProject('H5 授权项目', { dirs: [{ path: data }] });
  rt.core.updateProject(p.id, { verify_enabled: true, verify_dirs: [data], verify_model: 'fake' });
  const t = rt.core.add({ title: '撤销查证任务', project: p.name, project_id: p.id, category: '开发', text: '查一下' });
  const q = createVerificationQueue(rt.core, {
    run: async () => { throw new Error('不该启动'); },
    model: 'fake', baseDir: path.join(data, 'verifications')
  });
  const prepared = q.prepare(t.id);
  ok('查证已准备', prepared.skipped === false);
  rt.core.updateProject(p.id, { verify_enabled: false });
  const r = await q.runPrepared(prepared);
  eq('撤销后不启动并失败', r.verification.state, 'failed');
  ok('失败说明授权变化', /撤销|变更/.test(r.verification.error));
  await rt.stop();
}

console.log('\n=== 5. SIGKILL / 模拟断电后恢复 ===');
{
  const data = path.join(tmp, 'power');
  const childFile = path.join(tmp, 'power-child.mjs');
  const runtimeUrl = pathToFileURL(path.join(HERE, 'runtime.mjs')).href;
  fs.writeFileSync(childFile, `
import { openRuntime } from ${JSON.stringify(runtimeUrl)};
const data = process.argv[2];
const hang = {
  kind: 'opencode',
  async available() { return true; },
  async ensureSession({ session }) { return { externalSessionId: 'ses_h5_power', created: true }; },
  async runTurn() { return new Promise(() => {}); },
  async exportSession() { throw new Error('no'); }
};
const rt = await openRuntime({ dataDir: data, port: 46488, startOptions: { ports: [46488], adapters: [hang], summarize: false }, log: () => {} });
const p = rt.core.addProject('H5 断电项目', { dirs: [{ path: data }] });
const t = rt.core.add({ title: '断电任务', project: p.name, project_id: p.id, category: '开发' });
const s = rt.core.createSession({ taskId: t.id, role: 'review', agent: 'opencode', workingDirectory: data });
const turn = rt.core.startTurn(s.id, '挂起的一轮');
rt.core.markTurnRunning(turn.id, { eventsFile: 'sessions/' + turn.id + '.jsonl' });
const h = rt.core.createHandoff({
  taskId: t.id, role: 'review', targetSessionId: s.id, targetAgent: 'opencode',
  materialHash: 'power-hash', body: '断电材料', refs: {}, idempotencyKey: 'power-key', status: 'sending'
});
rt.core.updateHandoff(h.id, { turnId: turn.id });
// 不调用 rt.stop()，直接 SIGKILL 自己：锁/DB/事件文件都停在断电瞬间。
console.log('READY');
process.kill(process.pid, 'SIGKILL');
`, 'utf8');

  const child = spawn(process.execPath, [childFile, data], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child 没退出: ' + out)), 15000);
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  }).catch((e) => { console.error(e.message); return null; });
  ok('子进程被 SIGKILL', exit && exit.signal === 'SIGKILL', JSON.stringify(exit));
  ok('断电留下锁文件', fs.existsSync(path.join(data, 'server.lock')));
  const rt = await openRuntime({ dataDir: data, port: 46489, startOptions: { ports: [46489], adapters: [fast], summarize: false }, log: () => {} });
  const t = rt.core.list({ include_archived: 1 }).tasks?.find((x) => x.title === '断电任务');
  ok('重启后任务还在', !!t);
  eq('重启后没有运行中 Turn', rt.core.countOpenTurns(), 0);
  const turns = rt.core.listSessions(t.id).flatMap((s) => rt.core.listTurns(s.id, 10));
  eq('挂起 Turn 收成 unknown', turns[0]?.status, 'unknown');
  const hs = rt.core.listHandoffs(t.id);
  eq('发送中交接收成 unknown', hs[0]?.status, 'unknown');
  eq('接管后交接仍只有一条', hs.length, 1);
  eq('再次恢复不重复处理', rt.core.recoverHandoffs(), 0);
  await rt.stop();
}

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
