// test-agent.mjs —— 阶段 1A 的解析层与运行器自测
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { createAgentRunner, buildTaskContext, buildContextUpdate } from './agent.mjs';
import { redactSecrets } from './redact.mjs';
import { createOpenCodeAdapter, parseEventLine, summarizeExport } from './opencode-agent.mjs';
import { resolveCliBin } from './backend.mjs';
import { createSuite, fakeAdapter as makeAdapter, initGitRepo, mkTmp, openCore, rmDir, writeFiles } from './test-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'test-fixtures', 'fake-opencode.mjs');

const { ok, eq, throws, section, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-agent-test-');
const task = core.add({ title: '阶段 1A 会话测试宿主', project: 'Cabinet' });
const newSession = (role = 'dev') => core.createSession({
  taskId: task.id, role, agent: 'opencode', workingDirectory: tmp, model: 'provider/model-a'
});

function fakeAdapter(mode = 'ok', summary = null) {
  return makeAdapter({
    kind: 'opencode',
    async runTurn({ onEvent, signal }) {
      if (mode === 'ok') {
        onEvent({ type: 'step_start', sessionID: 'ses_fake', part: { messageID: 'msg_1' } });
        onEvent({ type: 'text', text: '收到', part: {} });
        onEvent({ type: 'step_finish', part: { reason: 'stop' } });
        return { externalRef: 'msg_1', resultText: '收到', exitCode: 0, finalReason: 'stop', timedOut: false };
      }
      if (mode === 'no-finish') {
        onEvent({ type: 'step_start', sessionID: 'ses_fake', part: { messageID: 'msg_2' } });
        onEvent({ type: 'text', text: '半截', part: {} });
        return { externalRef: 'msg_2', resultText: '半截', exitCode: 0, finalReason: null, timedOut: false };
      }
      if (mode === 'fail') {
        onEvent({ type: 'stderr', text: 'boom' });
        return { externalRef: null, resultText: '', exitCode: 1, finalReason: null, timedOut: false };
      }
      if (mode === 'provider-error') {
        return { exitCode: 0, finalReason: 'tool-calls', stderr: 'stderr fallback', error: 'Model unavailable' };
      }
      if (mode === 'hang') {
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({
            externalRef: 'msg_h', resultText: '', exitCode: null, finalReason: null, timedOut: false
          }), { once: true });
        });
      }
      throw new Error('未知 fake mode: ' + mode);
    },
    async exportSession() {
      if (!summary) throw new Error('导出失败');
      return summary;
    }
  });
}

const runWith = (adapter, timeoutMs = 2000) => createAgentRunner({ core, dataDir: tmp, adapters: [adapter], timeoutMs });
const fixtureAdapter = (mode, extra = {}) => createOpenCodeAdapter({
  command: process.execPath, args: [FIXTURE], env: { ...process.env, FAKE_OPENCODE_MODE: mode, ...extra.env }, ...extra.opts
});

section('1. 事件解析');
eq('step_start 取 sessionID', parseEventLine('{"type":"step_start","sessionID":"ses_x","part":{"messageID":"msg_1"}}').sessionID, 'ses_x');
eq('step_start 取 messageID', parseEventLine('{"type":"step_start","sessionID":"ses_x","part":{"messageID":"msg_1"}}').messageID, 'msg_1');
eq('text 取正文', parseEventLine('{"type":"text","text":"收到","part":{}}').text, '收到');
eq('step_finish 取 reason', parseEventLine('{"type":"step_finish","part":{"reason":"stop"}}').finishReason, 'stop');
for (const [fields, message] of [
  [{ error: { message: 'provider error', data: { message: 'fallback' } } }, 'provider error'],
  [{ error: { data: { message: 'nested error' } } }, 'nested error'],
  [{ error: 'string error' }, 'string error'],
  [{ error: {}, message: 'event error' }, 'event error']
]) eq('error 提取 ' + message, parseEventLine(JSON.stringify({ type: 'error', ...fields })).error, message);
eq('坏 JSON 返回 null', parseEventLine('not json'), null);
eq('空行返回 null', parseEventLine('   '), null);

section('2. 导出摘要');
const okExport = {
  info: { outcome: 'succeeded', time: { busy: 10, idle: 20 } },
  messages: [
    { id: 'msg_1', type: 'assistant', time: { completed: 15 }, content: [{ type: 'text', text: '收到' }] },
    { type: 'idle', outcome: 'succeeded' }
  ]
};
eq('导出成功识别 succeeded', summarizeExport(okExport).outcome, 'succeeded');
eq('非 busy 时状态 idle', summarizeExport(okExport).status, 'idle');
eq('导出取最后一段助手正文', summarizeExport(okExport).lastText, '收到');
eq('导出保留项目目录', summarizeExport({ info: { outcome: 'succeeded', directory: '/x/project', time: { busy: 10, idle: 20 } }, messages: [] }).directory, '/x/project');
eq('导出兼容 location.directory', summarizeExport({ info: { outcome: 'succeeded', location: { directory: '/y/project' }, time: { busy: 10, idle: 20 } }, messages: [] }).directory, '/y/project');
eq('导出带消息索引', summarizeExport(okExport).messages[0].id, 'msg_1');
eq('消息 completed 标记', summarizeExport(okExport).messages[0].completed, true);
eq('busy > idle 判为 busy', summarizeExport({ info: { outcome: 'running', time: { busy: 30, idle: 20 } }, messages: [] }).status, 'busy');
eq('导出失败结果给 unknown', summarizeExport({ info: { outcome: 'failed', time: {} } }).status, 'unknown');

const realExport = JSON.parse(fs.readFileSync(path.join(HERE, 'test-fixtures', 'opencode-export.json'), 'utf8'));
eq('真实导出 fixture outcome', summarizeExport(realExport).outcome, 'succeeded');
eq('真实导出 fixture 助手 message id', summarizeExport(realExport).messages[1].id, 'msg_assistant_1');
eq('真实导出 fixture 助手正文', summarizeExport(realExport).lastText, '收到');

section('3-6. 运行器核心状态机');
{
  const sess = newSession('dev');
  const runner = runWith(fakeAdapter('ok'));
  const { turn, done: fin } = runner.start({ sessionId: sess.id, text: '只回复收到' });
  await fin;
  const got = core.getTurn(turn.id);
  eq('Turn completed', got.status, 'completed');
  eq('结果落库', got.result_text, '收到');
  eq('会话回 idle', core.getSession(sess.id).status, 'idle');
  eq('外部 Session 已绑定', core.getSession(sess.id).external_session_id, 'ses_opencode_' + sess.id);
  ok('事件文件存在且有 step_start', fs.readFileSync(path.join(tmp, got.events_file), 'utf8').includes('step_start'));
  ok('事件文件路径用 POSIX 分隔符', /^sessions\/[^\\]+\.jsonl$/.test(got.events_file), got.events_file);
  ok('外部 messageID 对回这一轮', got.external_ref === 'msg_1');
  runner.close();
}

for (const [role, mode, timeoutMs, text, expectStatus, expectSess, errRe, extra] of [
  ['review', 'no-finish', 2000, '半截', 'unknown', 'unknown', /待核对/, (t) => eq('半截结果仍保留', t.result_text, '半截')],
  ['test', 'fail', 2000, '会失败', 'failed', 'idle', /1/, (t) => ok('错误带 stderr 尾部', /boom/.test(t.error), t.error)],
  ['test', 'provider-error', 2000, '模型不可用', 'failed', 'idle', /^Model unavailable$/, null],
  ['plan', 'hang', 60, '永远不返回', 'failed', 'idle', /超时/, null]
]) {
  const sess = newSession(role);
  const runner = runWith(fakeAdapter(mode), timeoutMs);
  const { turn, done: fin } = runner.start({ sessionId: sess.id, text });
  await fin;
  const got = core.getTurn(turn.id);
  eq(`${mode} Turn 状态`, got.status, expectStatus);
  eq(`${mode} 会话状态`, core.getSession(sess.id).status, expectSess);
  ok(`${mode} 错误信息`, errRe.test(got.error || ''), got.error);
  if (extra) extra(got);
  runner.close();
}

section('7. 同会话并发 + 中断');
{
  const sess = newSession('dev');
  const runner = runWith(fakeAdapter('hang'), 5000);
  const first = runner.start({ sessionId: sess.id, text: '第一轮慢慢跑' });
  throws('同一会话第二次发送被拒', () => runner.start({ sessionId: sess.id, text: '第二轮插队' }));
  runner.interrupt(first.turn.id);
  await first.done;
  eq('中断后 Turn interrupted', core.getTurn(first.turn.id).status, 'interrupted');
  eq('中断后会话回 idle', core.getSession(sess.id).status, 'idle');
  runner.close();
}

section('8-9. 重启后核对 unknown Turn');
{
  const sess = newSession('review');
  const turn = core.startTurn(sess.id, '重启前没跑完');
  core.markTurnRunning(turn.id, { externalRef: 'msg_1', eventsFile: 'sessions/' + turn.id + '.jsonl' });
  core.recoverOpenTurns();
  eq('先落 unknown', core.getTurn(turn.id).status, 'unknown');
  const runner = runWith(fakeAdapter('ok', {
    outcome: 'succeeded', status: 'idle', lastText: '收到', messageCount: 2,
    messages: [{ id: 'msg_1', type: 'assistant', text: '收到', completed: true }]
  }));
  const r = await runner.reconcile(sess.id);
  eq('核对后 Turn completed', core.getTurn(turn.id).status, 'completed');
  eq('核对结果正文', core.getTurn(turn.id).result_text, '收到');
  eq('核对后会话 idle', core.getSession(sess.id).status, 'idle');
  ok('返回里带会话', !!r.session);
  runner.close();

  const sess2 = newSession('test');
  const turn2 = core.startTurn(sess2.id, '导出会失败');
  core.markTurnRunning(turn2.id, { externalRef: 'msg_x' });
  core.recoverOpenTurns();
  const runner2 = runWith(fakeAdapter('ok', null));
  const r2 = await runner2.reconcile(sess2.id);
  eq('Turn 仍是 unknown', core.getTurn(turn2.id).status, 'unknown');
  ok('返回里有错误给 UI', /导出失败/.test(r2.error || ''));
  runner2.close();
}

section('10. OpenCode Adapter：真实 spawn 假 CLI');
{
  const events = [];
  const baseSess = { working_directory: tmp, external_session_id: 'ses_fixture', model: null };
  const r = await fixtureAdapter('multi').runTurn({ session: baseSess, text: '多 step', onEvent: e => events.push(e), signal: new AbortController().signal });
  eq('多 step 的最终 reason 是 stop', r.finalReason, 'stop');
  eq('只取最后一个有文本的 step', r.resultText, '收到');
  eq('外部 ref 是最后一个 messageID', r.externalRef, 'msg_2');
  eq('事件里有两个 step_start', events.filter(e => e.type === 'step_start').length, 2);
  eq('工具调用的 step_finish 也保留', events.filter(e => e.type === 'step_finish').length, 2);
  eq('多步用量合并，OpenCode 输入含缓存读写', r.usage, {
    input_tokens: 17027, output_tokens: 99, reasoning_tokens: 180, cache_read_tokens: 16143,
    cache_write_tokens: 5, total_tokens: 17308, cost: 0.375
  });
  ok('多步返回最后一步真实上下文 token，不等于累加和', typeof r.contextTokens === 'number' && r.contextTokens > 0 && r.contextTokens < r.usage.input_tokens);
  ok('缓存读量占输入不超过 100%', r.usage?.cache_read_tokens <= r.usage?.input_tokens);

  const pwdRun = await fixtureAdapter('pwd', { env: { PWD: '/definitely-not-the-session-dir' } })
    .runTurn({ session: baseSess, text: '看看 PWD', onEvent: () => {}, signal: new AbortController().signal });
  eq('普通 Session 的 PWD 指向工作目录', pwdRun.resultText, 'PWD=' + tmp);
  eq('完成事件缺少 token 字段返回 null', pwdRun.usage, null);

  const sum = await fixtureAdapter('export').exportSession({ session: baseSess });
  eq('导出 outcome', sum.outcome, 'succeeded');
  eq('导出 lastText', sum.lastText, '收到');
  eq('导出 messages 索引', sum.messages[0].id, 'msg_1');

  const failed = await fixtureAdapter('fail').runTurn({ session: baseSess, text: '失败', onEvent: () => {}, signal: new AbortController().signal });
  eq('非零退出码保留', failed.exitCode, 1);
  ok('stderr 通过 onEvent 出来', failed.stderr.includes('boom'), failed.stderr);
}

section('10b-12. 目录不符、会话状态与 CLI 真身解析');
{
  const sess = newSession('dev');
  core.bindExternalSession(sess.id, 'ses_wrong_project');
  let ran = false;
  const runner = runWith(makeAdapter({
    ensureSession: async () => ({ externalSessionId: 'ses_wrong_project', created: false }),
    runTurn: async () => { ran = true; return { resultText: '不该跑', exitCode: 0 }; },
    exportSession: async () => ({ outcome: 'idle', status: 'idle', directory: '/definitely/wrong', messages: [] })
  }));
  const turn = await runner.start({ sessionId: sess.id, text: '继续' }).done;
  eq('目录不符时 Turn failed', turn.status, 'failed');
  ok('错误说清两个目录', /创建在.*不在当前工作目录/.test(turn.error), turn.error);
  eq('没有真的执行', ran, false);
  runner.close();

  const s2 = newSession('dev');
  core.setSessionStatus(s2.id, 'unavailable');
  eq('unavailable 能落库', core.getSession(s2.id).status, 'unavailable');
  throws('非法状态被拒', () => core.setSessionStatus(s2.id, 'nope'));

  const npmRoot = path.join(tmp, 'npm-global');
  const ext = process.platform === 'win32' ? '.exe' : '';
  const real = path.join(npmRoot, 'node_modules', '@opencode', 'cli', 'bin', 'opencode' + ext);
  writeFiles(npmRoot, {
    [`node_modules/@opencode/cli/bin/opencode${ext}`]: 'real',
    [`node_modules/opencode-ai/bin/opencode${ext}`]: 'stub'
  });
  const old = process.env.NPM_GLOBAL_DIR;
  process.env.NPM_GLOBAL_DIR = npmRoot;
  try {
    const bin = resolveCliBin('opencode');
    eq('命中 @opencode/cli 的真身', bin.command, real);
    ok('没有落到 479 字节的壳', !bin.command.includes('opencode-ai'));
  } finally {
    if (old === undefined) delete process.env.NPM_GLOBAL_DIR;
    else process.env.NPM_GLOBAL_DIR = old;
  }
}

section('13-18. 早退/工作目录/截断/导出边界/PATH');
{
  const r = await fixtureAdapter('early-exit').runTurn({
    session: { working_directory: tmp, external_session_id: 'ses_x', model: null },
    text: 'x'.repeat(6 * 1024 * 1024), onEvent: () => {}, signal: new AbortController().signal
  });
  ok('子进程早退后主进程还活着', true);
  ok('stdin 错误被记录，或子进程正常退出', !!r.stdinError || r.exitCode === 0);

  const sess = newSession('test');
  const runner = runWith(makeAdapter({ runTurn: async () => ({ stdinError: 'write EOF', exitCode: 0, resultText: '', finalReason: null }) }));
  const { turn, done: fin } = runner.start({ sessionId: sess.id, text: 'x' });
  await fin;
  eq('stdin 错误落 failed', core.getTurn(turn.id).status, 'failed');
  ok('错误说清没读到消息', /没有读到消息/.test(core.getTurn(turn.id).error));
  runner.close();

  const d = path.join(tmp, 'will-delete');
  fs.mkdirSync(d, { recursive: true });
  const sDel = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: d });
  rmDir(d);
  const rDel = runWith(fakeAdapter('ok'));
  throws('工作目录没了时拒绝发送', () => rDel.start({ sessionId: sDel.id, text: 'x' }), /工作目录不存在/);
  eq('会话仍是 idle', core.getSession(sDel.id).status, 'idle');
  throws('相对路径被拒', () => core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: '.' }), /绝对路径/);
  rDel.close();

  const sBig = newSession('plan');
  const big = 'x'.repeat(210 * 1024);
  const rBig = runWith(makeAdapter({ runTurn: async ({ onEvent }) => { onEvent({ type: 'text', text: big }); return { externalRef: 'msg_big', resultText: big, exitCode: 0, finalReason: 'stop' }; } }));
  const { turn: tBig, done: finBig } = rBig.start({ sessionId: sBig.id, text: 'big' });
  await finBig;
  const gotBig = core.getTurn(tBig.id);
  ok('结果截到 200 KB 以内', gotBig.result_text.length < 210 * 1024);
  ok('带截断标记', /超过 200 KB/.test(gotBig.result_text));
  rBig.close();

  const sNoMatch = newSession('review');
  const tNoMatch = core.startTurn(sNoMatch.id, 'no match');
  core.markTurnRunning(tNoMatch.id, { externalRef: 'msg_real', eventsFile: 'sessions/' + tNoMatch.id + '.jsonl' });
  core.recoverOpenTurns();
  const evAbs = path.join(tmp, 'sessions', tNoMatch.id + '.jsonl');
  writeFiles(tmp, { [`sessions/${tNoMatch.id}.jsonl`]: '{"keep":true}\n' });
  core.conn().run('UPDATE session_turns SET result_text = ? WHERE id = ?', ['半截', tNoMatch.id]);
  const rNoMatch = runWith(fakeAdapter('ok', { outcome: 'failed', status: 'unknown', lastText: '', messageCount: 0, messages: [] }));
  await rNoMatch.reconcile(sNoMatch.id);
  eq('Turn 仍是 unknown', core.getTurn(tNoMatch.id).status, 'unknown');
  eq('Session 仍是 unknown', core.getSession(sNoMatch.id).status, 'unknown');
  eq('半截结果没被清空', core.getTurn(tNoMatch.id).result_text, '半截');
  eq('事件文件没被动', fs.readFileSync(evAbs, 'utf8'), '{"keep":true}\n');
  rNoMatch.close();

  const expSess = { working_directory: tmp, external_session_id: 'ses_fixture', model: null };
  for (const [label, mode, re, opts] of [
    ['坏 JSON 导出抛错', 'bad-export', /不是 JSON/, {}],
    ['非零退出导出抛错', 'fail-export', /导出失败/, {}],
    ['导出超时抛错', 'hang-export', /导出失败/, { exportTimeoutMs: 100 }]
  ]) {
    let err = '';
    try { await fixtureAdapter(mode, { opts }).exportSession({ session: expSess }); } catch (e) { err = e.message; }
    ok(label, re.test(err), err);
  }

  const binDir = path.join(tmp, 'fakebin');
  const isWin = process.platform === 'win32';
  const binFile = path.join(binDir, isWin ? 'opencode.cmd' : 'opencode');
  writeFiles(binDir, { [isWin ? 'opencode.cmd' : 'opencode']: isWin ? '@echo off\r\necho 1.0.0\r\n' : '#!/bin/sh\necho 1.0.0\n' });
  if (!isWin) fs.chmodSync(binFile, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = binDir + path.delimiter + oldPath;
  try { ok('PATH 上的命令可用', await createOpenCodeAdapter({ command: 'opencode' }).available()); }
  finally { process.env.PATH = oldPath; }
}

section('19-20. 任务上下文与共识注入');
{
  const ctxTask = core.add({ title: '上下文任务', project: 'Cabinet' });
  core.patch(ctxTask.id, { payload: { text: '原始需求 A' } });
  core.setBrief(ctxTask.id, '## 目标\n把 A 改成 B\n\n## 验收\n刷新后仍是 B');
  const ctxSess = core.createSession({ taskId: ctxTask.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  const ctx = buildTaskContext(core.getTask(ctxTask.id), ctxSess);
  for (const [label, needle] of [['上下文含标题', '上下文任务'], ['上下文含原始描述', '原始需求 A'], ['上下文含 brief', '把 A 改成 B'], ['上下文含角色', 'dev']]) {
    ok(label, ctx.includes(needle));
  }

  const dummySess = { role: 'dev', working_directory: tmp };
  const longCtx = buildTaskContext({ title: '长需求', project: 'P', payload: { text: 'x'.repeat(20000) + 'PAYLOAD_TAIL_END' }, brief: '' }, dummySess);
  ok('超长原始描述完整保留', longCtx.includes('PAYLOAD_TAIL_END') && !/已截断/.test(longCtx));
  const longBrief = buildTaskContext({ title: '长方案', project: 'P', payload: {}, brief: 'b'.repeat(24000) + 'BRIEF_TAIL_END' }, dummySess);
  ok('超长 brief 完整保留', longBrief.includes('BRIEF_TAIL_END') && !/已截断/.test(longBrief));
  const longCons = buildTaskContext({ title: '长共识', project: 'P', payload: {}, brief: '' }, dummySess, { version: 5, body: 'c'.repeat(24000) + 'CONSENSUS_TAIL_END' });
  ok('首轮任务上下文完整保留共识', longCons.includes('CONSENSUS_TAIL_END') && !/已截断/.test(longCons));
  const longUpd = buildContextUpdate({ version: 6, body: 'u'.repeat(24000) + 'UPDATE_TAIL_END' });
  ok('共识更新完整保留', longUpd.includes('UPDATE_TAIL_END') && !/已截断/.test(longUpd));
  const dedupBody = '## 共识\n' + 'd'.repeat(20000) + 'DEDUP_ONLY_ONCE';
  eq('brief 与共识相同时只注入一次', buildTaskContext({ title: '去重', project: 'P', payload: {}, brief: dedupBody }, dummySess, { version: 5, body: dedupBody }).split('DEDUP_ONLY_ONCE').length - 1, 1);

  const seen = [];
  const runner = runWith(makeAdapter({
    async runTurn({ text, onEvent }) {
      seen.push(text);
      onEvent({ type: 'step_start', sessionID: 'ses_ctx', part: { messageID: 'msg_ctx' } });
      onEvent({ type: 'text', text: '收到', part: {} });
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { externalRef: 'msg_ctx', resultText: '收到', exitCode: 0, finalReason: 'stop' };
    }
  }));
  await runner.start({ sessionId: ctxSess.id, text: '第一轮用户话' }).done;
  for (const [label, needle] of [['首轮 prompt 含任务标题', '上下文任务'], ['首轮 prompt 含原始描述', '原始需求 A'], ['首轮 prompt 含 brief', '把 A 改成 B'], ['首轮 prompt 含用户原话', '第一轮用户话']]) {
    ok(label, seen[0].includes(needle));
  }
  ok('首轮后标记 context_seeded_at', !!core.getSession(ctxSess.id).context_seeded_at);
  await runner.start({ sessionId: ctxSess.id, text: '第二轮用户话' }).done;
  eq('第二轮只发用户原话', seen[1], '第二轮用户话');

  const oldSess = core.createSession({ taskId: ctxTask.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  const oldTurn = core.startTurn(oldSess.id, '历史一轮');
  core.finishTurn(oldTurn.id, { status: 'completed', resultText: '旧结果' });
  eq('老会话默认未 seed', core.getSession(oldSess.id).context_seeded_at, null);
  await runner.start({ sessionId: oldSess.id, text: '补上下文' }).done;
  ok('老会话下一条自动补上下文', seen[2].includes('上下文任务') && seen[2].includes('补上下文'));
  ok('老会话补完也标记', !!core.getSession(oldSess.id).context_seeded_at);

  const tCtx = core.add({ title: '共识注入测试', project: 'Cabinet' });
  const sCtx = core.createSession({ taskId: tCtx.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  const c1 = core.saveTaskContext(tCtx.id, { body: '目标：先做 A', structured: { goals: ['A'] }, expectedVersion: 0 });
  const baseIdx = seen.length;
  await runner.start({ sessionId: sCtx.id, text: '第一轮' }).done;
  ok('首轮带当前共识', seen[baseIdx].includes('当前共识 v' + c1.version));
  core.saveTaskContext(tCtx.id, { body: '目标：改为 B', structured: { goals: ['B'] }, expectedVersion: c1.version });
  await runner.start({ sessionId: sCtx.id, text: '第二轮' }).done;
  ok('共识更新后下一轮带更新块', seen[baseIdx + 1].includes('当前共识更新 v2'));
  ok('第二轮不再重复完整任务背景', !seen[baseIdx + 1].includes('【Cabinet 任务上下文】'));
  eq('会话记录已发送版本', core.getSession(sCtx.id).context_version, 2);
  runner.close();
}

section('19b. 只读 plan 会话：可持久化且不占工作区锁');
{
  const planDir = initGitRepo(path.join(tmp, 'plan-concurrent'), { 'README.md': 'baseline\n' }, 'baseline').dir;
  const lead = core.createSession({ taskId: task.id, role: 'plan', agent: 'opencode', workingDirectory: planDir, model: 'lead-model' });
  const peer = core.createSession({ taskId: task.id, role: 'plan', agent: 'opencode', workingDirectory: planDir, model: 'peer-model', slot: 'plan_peer', readOnly: true });
  eq('plan 会话可以持久化 read_only', peer.read_only, true);
  eq('Lead plan 不是只读', lead.read_only, false);

  const active = new Map();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const runner = runWith(makeAdapter({
    async runTurn({ session, onEvent }) {
      active.set(session.id, session);
      onEvent({ type: 'step_start', part: { messageID: 'msg_' + session.id } });
      await gate;
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { externalRef: 'msg_' + session.id, resultText: '方案', exitCode: 0, finalReason: 'stop' };
    },
    exportSession: async () => ({})
  }), 3000);
  const leadRun = runner.start({ sessionId: lead.id, text: '主控方案' });
  const peerRun = runner.start({ sessionId: peer.id, text: '异构对照方案', readOnly: true });
  for (let i = 0; i < 100 && active.size < 2; i++) await delay(10);
  eq('Lead plan 与只读 plan 同时执行', active.size, 2);
  ok('只读 plan 走隔离快照', active.get(peer.id).working_directory.startsWith(path.join(tmp, 'review-snapshots') + path.sep));
  eq('Lead plan 仍在真实工作目录', active.get(lead.id).working_directory, planDir);
  release();
  await Promise.all([leadRun.done, peerRun.done]);
  eq('Lead plan 完成', core.getTurn(leadRun.turn.id).status, 'completed');
  eq('只读 plan 完成', core.getTurn(peerRun.turn.id).status, 'completed');
  eq('plan 会话不采集写模式 Diff', core.listArtifacts(task.id, { kind: 'diff' }).length, 0);
  runner.close();
}

section('21. 项目级 AGENTS.md 注入与受保护分支门禁');
{
  const repo = path.join(tmp, 'agents-branch-repo');
  const sub = path.join(repo, 'packages', 'sub');
  const { git } = initGitRepo(repo, {
    'AGENTS.md': 'ROOT_RULE: 禁止在 master 开发',
    'packages/sub/AGENTS.md': 'SUB_RULE: 子目录规则',
    'packages/sub/AGENTS.override.md': 'SUB_OVERRIDE: 覆盖子目录规则'
  }, 'init');
  git('branch', '-M', 'master');

  const subCtx = buildTaskContext({ title: '规范注入', project: 'P', payload: {}, brief: '' }, { role: 'dev', working_directory: sub });
  ok('注入根目录 AGENTS.md', subCtx.includes('ROOT_RULE: 禁止在 master 开发'));
  ok('同目录 AGENTS.override.md 覆盖 AGENTS.md', subCtx.includes('SUB_OVERRIDE: 覆盖子目录规则') && !subCtx.includes('SUB_RULE: 子目录规则'));
  ok('根目录规则排在子目录之前', subCtx.indexOf('ROOT_RULE') < subCtx.indexOf('SUB_OVERRIDE'));
  ok('标注项目级硬约束', subCtx.includes('【项目级 AGENTS.md（硬约束'));

  const bigRepo = path.join(tmp, 'agents-big');
  writeFiles(bigRepo, { 'AGENTS.md': 'A'.repeat(40000) });
  ok('超 32KB 的 AGENTS.md 给出提示', buildTaskContext({ title: '超长规范', project: 'P', payload: {}, brief: '' }, { role: 'dev', working_directory: bigRepo }).includes('超出 32KB 上限'));

  const seen = [];
  const runner = runWith(makeAdapter({
    async runTurn({ text, onEvent }) {
      seen.push(text);
      onEvent({ type: 'step_start', part: { messageID: 'msg_br' } });
      onEvent({ type: 'text', text: 'ok', part: {} });
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { resultText: 'ok', exitCode: 0, finalReason: 'stop' };
    }
  }));
  const t = core.add({ title: '分支门禁测试', project: 'P' });
  const devSess = core.createSession({ taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: repo });
  const planSess = core.createSession({ taskId: t.id, role: 'plan', agent: 'opencode', workingDirectory: repo });

  throws('dev 在 master 分支被拦截', () => runner.start({ sessionId: devSess.id, text: '开始改代码' }), /master.*受保护分支|受保护分支.*master/);
  eq('被拦截时不创建 turn', core.listTurns(devSess.id, 10).length, 0);
  await runner.start({ sessionId: planSess.id, text: '做规划' }).done;
  ok('plan 在 master 分支允许执行', seen.length === 1 && seen[0].includes('ROOT_RULE'));

  git('switch', '-q', '-c', 'feat/demo');
  await runner.start({ sessionId: devSess.id, text: '开始改代码' }).done;
  eq('dev 切换到 feat 分支后放行', core.listTurns(devSess.id, 10).length, 1);

  const prevEnv = process.env.CABINET_PROTECTED_BRANCHES;
  process.env.CABINET_PROTECTED_BRANCHES = 'feat/demo';
  throws('支持 CABINET_PROTECTED_BRANCHES 覆盖', () => runner.start({ sessionId: devSess.id, text: '继续改' }), /feat\/demo/);
  if (prevEnv === undefined) delete process.env.CABINET_PROTECTED_BRANCHES;
  else process.env.CABINET_PROTECTED_BRANCHES = prevEnv;
  runner.close();
}

section('22. 敏感信息落盘脱敏与任务活跃时间更新');
{
  const masked = redactSecrets('PGPASSWORD=supersecret psql postgres://odoo:dbpass123@127.0.0.1:5432/db -H "Authorization: Bearer tok_1234567890abcdef" sk-abcdefghijklmnop1234 PGPASSWORD=$ENV_VAR');
  ok('脱敏环境变量口令', masked.includes('PGPASSWORD=***') && !masked.includes('supersecret'));
  ok('脱敏数据库连接串口令', masked.includes('postgres://odoo:***@127.0.0.1:5432/db') && !masked.includes('dbpass123'));
  ok('脱敏 Bearer 令牌', masked.includes('Bearer ***') && !masked.includes('tok_1234567890abcdef'));
  ok('脱敏 sk- 密钥', !masked.includes('sk-abcdefghijklmnop1234'));
  ok('保留 shell 变量引用不误伤', masked.includes('PGPASSWORD=$ENV_VAR'));

  const t = core.add({ title: '脱敏与活跃时间测试', project: 'P' });
  const oldTime = '2026-01-01T00:00:00.000Z';
  core.conn().run('UPDATE tasks SET updated_at = ? WHERE id = ?', [oldTime, t.id]);
  const s = core.createSession({ taskId: t.id, role: 'plan', agent: 'opencode', workingDirectory: tmp });
  const runner = runWith(makeAdapter({
    async runTurn({ onEvent }) {
      onEvent({ type: 'step_start', part: { messageID: 'msg_sec' } });
      onEvent({ type: 'tool_use', part: { tool: 'shell', state: { input: { command: 'PGPASSWORD=my_secret_pw psql' } } } });
      onEvent({ type: 'text', text: 'PGPASSWORD=my_secret_pw 已执行', part: {} });
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { externalRef: 'msg_sec', resultText: '结果 PGPASSWORD=my_secret_pw', exitCode: 0, finalReason: 'stop' };
    }
  }));
  const finished = await runner.start({ sessionId: s.id, text: '执行检查' }).done;
  ok('Turn 结果正文已脱敏', finished.result_text.includes('PGPASSWORD=***') && !finished.result_text.includes('my_secret_pw'));
  const evRaw = fs.readFileSync(path.join(tmp, finished.events_file), 'utf8');
  ok('事件文件已脱敏', evRaw.includes('PGPASSWORD=***') && !evRaw.includes('my_secret_pw'));
  ok('Turn 完成后同步更新任务 updated_at', core.getTask(t.id).updated_at > oldTime);

  const ho = core.createHandoff({
    taskId: t.id, role: 'review', targetSessionId: s.id, targetAgent: 'opencode',
    body: '命令 PGPASSWORD=handoff_pw', refs: {}, materialHash: 'h1', idempotencyKey: 'k_redact_1'
  });
  ok('Handoff 正文已脱敏', ho.body.includes('PGPASSWORD=***') && !ho.body.includes('handoff_pw'));
  core.conn().run('UPDATE tasks SET updated_at = ? WHERE id = ?', [oldTime, t.id]);
  core.saveTaskContext(t.id, { body: '新共识', expectedVersion: 0 });
  ok('保存共识后同步更新任务 updated_at', core.getTask(t.id).updated_at > oldTime);
  runner.close();
}

section('OpenCode 停止：子进程组及真实退出');
if (process.platform !== 'win32') {
  const dir = mkTmp('ti-agent-tree-');
  try {
    const child = "const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync('ready.txt','1');setTimeout(()=>fs.writeFileSync('orphan.txt','1'),1000);";
    const script = `import fs from 'node:fs';import {spawn} from 'node:child_process';spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'ignore'});setInterval(()=>{if(fs.existsSync('ready.txt'))process.stdout.write(JSON.stringify({type:'step_start',part:{messageID:'ready'}})+'\\n')},20);`;
    const fake = path.join(dir, 'fake-tree.mjs');
    fs.writeFileSync(fake, script);
    const controller = new AbortController();
    const result = await createOpenCodeAdapter({ command: process.execPath, args: [fake] }).runTurn({
      session: { external_session_id: 'ses_tree_test', working_directory: dir },
      text: 'fake process tree', signal: controller.signal,
      onEvent: ev => { if (ev.type === 'step_start') controller.abort(); }
    });
    ok('OpenCode 停止等待真实退出', result.aborted && fs.existsSync(path.join(dir, 'ready.txt')));
    await delay(1100);
    ok('忽略 SIGTERM 的子进程也停止', !fs.existsSync(path.join(dir, 'orphan.txt')));
  } finally { rmDir(dir); }
}

done(cleanup);
