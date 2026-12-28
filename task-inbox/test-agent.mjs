// test-agent.mjs —— 阶段 1A 的解析层与运行器自测
//
// 不碰真模型：运行器用假 Adapter 验状态机；Adapter 的 spawn 用一个
// 假的 opencode 脚本验「stdin + JSONL + 多 step + 退出码」。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createCore } from './core.mjs';
import { createAgentRunner, buildTaskContext, buildContextUpdate } from './agent.mjs';
import { redactSecrets } from './redact.mjs';
import { createOpenCodeAdapter, parseEventLine, summarizeExport } from './opencode-agent.mjs';
import { resolveCliBin } from './backend.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'test-fixtures', 'fake-opencode.mjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-agent-test-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const core = createCore(tmp);
core.init();
const task = core.add({ title: '阶段 1A 会话测试宿主', project: 'Cabinet' });

function newSession(role = 'dev') {
  return core.createSession({
    taskId: task.id, role, agent: 'opencode', workingDirectory: tmp,
    model: 'provider/model-a'
  });
}

function fakeAdapter(mode = 'ok', summary = null) {
  return {
    kind: 'opencode',
    async available() { return true; },
    async ensureSession({ session }) {
      return {
        externalSessionId: session.external_session_id || 'ses_fake_' + session.id,
        created: !session.external_session_id
      };
    },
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
  };
}

console.log('\n=== 1. 事件解析 ===');
eq('step_start 取 sessionID',
  parseEventLine('{"type":"step_start","sessionID":"ses_x","part":{"messageID":"msg_1"}}').sessionID, 'ses_x');
eq('step_start 取 messageID',
  parseEventLine('{"type":"step_start","sessionID":"ses_x","part":{"messageID":"msg_1"}}').messageID, 'msg_1');
eq('text 取正文',
  parseEventLine('{"type":"text","text":"收到","part":{}}').text, '收到');
eq('step_finish 取 reason',
  parseEventLine('{"type":"step_finish","part":{"reason":"stop"}}').finishReason, 'stop');
for (const [fields, message] of [
  [{ error: { message: 'provider error', data: { message: 'fallback' } } }, 'provider error'],
  [{ error: { data: { message: 'nested error' } } }, 'nested error'],
  [{ error: 'string error' }, 'string error'],
  [{ error: {}, message: 'event error' }, 'event error']
]) {
  eq('error 提取 ' + message, parseEventLine(JSON.stringify({ type: 'error', ...fields })).error, message);
}
eq('坏 JSON 返回 null', parseEventLine('not json'), null);
eq('空行返回 null', parseEventLine('   '), null);

console.log('\n=== 2. 导出摘要 ===');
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
eq('导出保留项目目录', summarizeExport({
  info: { outcome: 'succeeded', directory: '/x/project', time: { busy: 10, idle: 20 } },
  messages: []
}).directory, '/x/project');
eq('导出兼容 location.directory', summarizeExport({
  info: { outcome: 'succeeded', location: { directory: '/y/project' }, time: { busy: 10, idle: 20 } },
  messages: []
}).directory, '/y/project');
eq('导出带消息索引', summarizeExport(okExport).messages[0].id, 'msg_1');
eq('消息 completed 标记', summarizeExport(okExport).messages[0].completed, true);

const busyExport = { info: { outcome: 'running', time: { busy: 30, idle: 20 } }, messages: [] };
eq('busy > idle 判为 busy', summarizeExport(busyExport).status, 'busy');
eq('导出失败结果给 unknown', summarizeExport({ info: { outcome: 'failed', time: {} } }).status, 'unknown');

// 固化一份脱敏的真实导出形状，防止以后只按假数据改解析
const realExport = JSON.parse(fs.readFileSync(
  path.join(HERE, 'test-fixtures', 'opencode-export.json'), 'utf8'));
eq('真实导出 fixture outcome', summarizeExport(realExport).outcome, 'succeeded');
eq('真实导出 fixture 助手 message id', summarizeExport(realExport).messages[1].id, 'msg_assistant_1');
eq('真实导出 fixture 助手正文', summarizeExport(realExport).lastText, '收到');

console.log('\n=== 3. 运行器：正常完成 ===');
{
  const sess = newSession('dev');
  const runner = createAgentRunner({
    core, dataDir: tmp, adapters: [fakeAdapter('ok')], timeoutMs: 2000
  });
  const { turn, done } = runner.start({ sessionId: sess.id, text: '只回复收到' });
  await done;
  eq('Turn completed', core.getTurn(turn.id).status, 'completed');
  eq('结果落库', core.getTurn(turn.id).result_text, '收到');
  eq('会话回 idle', core.getSession(sess.id).status, 'idle');
  eq('外部 Session 已绑定', core.getSession(sess.id).external_session_id, 'ses_fake_' + sess.id);
  ok('事件文件存在且有 step_start',
    fs.readFileSync(path.join(tmp, core.getTurn(turn.id).events_file), 'utf8').includes('step_start'));
  ok('事件文件路径用 POSIX 分隔符',
    /^sessions\/[^\\]+\.jsonl$/.test(core.getTurn(turn.id).events_file),
    core.getTurn(turn.id).events_file);
  ok('外部 messageID 对回这一轮', core.getTurn(turn.id).external_ref === 'msg_1');
  runner.close();
}

console.log('\n=== 4. 运行器：退出 0 但没有 step_finish → unknown ===');
{
  const sess = newSession('review');
  const runner = createAgentRunner({
    core, dataDir: tmp, adapters: [fakeAdapter('no-finish')], timeoutMs: 2000
  });
  const { turn, done } = runner.start({ sessionId: sess.id, text: '半截' });
  await done;
  eq('没有终态时不能冒充 completed', core.getTurn(turn.id).status, 'unknown');
  eq('半截结果仍保留', core.getTurn(turn.id).result_text, '半截');
  eq('会话标成 unknown', core.getSession(sess.id).status, 'unknown');
  ok('错误说清待核对', /待核对/.test(core.getTurn(turn.id).error));
  runner.close();
}

console.log('\n=== 5. 运行器：非零退出 → failed ===');
{
  const sess = newSession('test');
  const runner = createAgentRunner({
    core, dataDir: tmp, adapters: [fakeAdapter('fail')], timeoutMs: 2000
  });
  const { turn, done } = runner.start({ sessionId: sess.id, text: '会失败' });
  await done;
  eq('非零退出落 failed', core.getTurn(turn.id).status, 'failed');
  ok('错误带退出码', /1/.test(core.getTurn(turn.id).error), core.getTurn(turn.id).error);
  ok('错误带 stderr 尾部', /boom/.test(core.getTurn(turn.id).error), core.getTurn(turn.id).error);
  eq('失败后会话仍可用', core.getSession(sess.id).status, 'idle');
  runner.close();
}

console.log('\n=== 5b. 运行器：JSONL error 优先于退出码、stderr 和已有 step reason ===');
{
  const sess = newSession('test');
  const runner = createAgentRunner({ core, adapters: [fakeAdapter('provider-error')], timeoutMs: 2000 });
  const { turn, done } = runner.start({ sessionId: sess.id, text: '模型不可用' });
  await done;
  eq('退出 0 的 provider error 落 failed', core.getTurn(turn.id).status, 'failed');
  eq('任务保留真实 provider 错误', core.getTurn(turn.id).error, 'Model unavailable');
  runner.close();
}

console.log('\n=== 6. 运行器：超时 → failed，会话不永久 busy ===');
{
  const sess = newSession('plan');
  const runner = createAgentRunner({
    core, dataDir: tmp, adapters: [fakeAdapter('hang')], timeoutMs: 60
  });
  const { turn, done } = runner.start({ sessionId: sess.id, text: '永远不返回' });
  await done;
  eq('超时落 failed', core.getTurn(turn.id).status, 'failed');
  ok('错误说清超时', /超时/.test(core.getTurn(turn.id).error), core.getTurn(turn.id).error);
  eq('会话不留在 busy', core.getSession(sess.id).status, 'idle');
  runner.close();
}

console.log('\n=== 7. 运行器：同会话并发 + 中断 ===');
{
  const sess = newSession('dev');
  const runner = createAgentRunner({
    core, dataDir: tmp, adapters: [fakeAdapter('hang')], timeoutMs: 5000
  });
  const first = runner.start({ sessionId: sess.id, text: '第一轮慢慢跑' });
  let refused = false;
  try { runner.start({ sessionId: sess.id, text: '第二轮插队' }); } catch { refused = true; }
  ok('同一会话第二次发送被拒', refused);
  runner.interrupt(first.turn.id);
  await first.done;
  eq('中断后 Turn interrupted', core.getTurn(first.turn.id).status, 'interrupted');
  eq('中断后会话回 idle', core.getSession(sess.id).status, 'idle');
  runner.close();
}

console.log('\n=== 8. 运行器：重启后按导出核对 unknown Turn ===');
{
  const sess = newSession('review');
  const turn = core.startTurn(sess.id, '重启前没跑完');
  core.markTurnRunning(turn.id, { externalRef: 'msg_1', eventsFile: 'sessions/' + turn.id + '.jsonl' });
  core.recoverOpenTurns();
  eq('先落 unknown', core.getTurn(turn.id).status, 'unknown');

  const runner = createAgentRunner({
    core, dataDir: tmp,
    adapters: [fakeAdapter('ok', {
      outcome: 'succeeded', status: 'idle', lastText: '收到', messageCount: 2,
      messages: [{ id: 'msg_1', type: 'assistant', text: '收到', completed: true }]
    })],
    timeoutMs: 2000
  });
  const r = await runner.reconcile(sess.id);
  eq('核对后 Turn completed', core.getTurn(turn.id).status, 'completed');
  eq('核对结果正文', core.getTurn(turn.id).result_text, '收到');
  eq('核对后会话 idle', core.getSession(sess.id).status, 'idle');
  ok('返回里带会话', !!r.session);
  runner.close();
}

console.log('\n=== 9. 运行器：导出失败不能把 unknown 改成成功 ===');
{
  const sess = newSession('test');
  const turn = core.startTurn(sess.id, '导出会失败');
  core.markTurnRunning(turn.id, { externalRef: 'msg_x' });
  core.recoverOpenTurns();
  const runner = createAgentRunner({
    core, dataDir: tmp, adapters: [fakeAdapter('ok', null)], timeoutMs: 2000
  });
  const r = await runner.reconcile(sess.id);
  eq('Turn 仍是 unknown', core.getTurn(turn.id).status, 'unknown');
  ok('返回里有错误给 UI', /导出失败/.test(r.error || ''));
  runner.close();
}

console.log('\n=== 10. OpenCode Adapter：真实 spawn 假 CLI ===');
{
  const adapter = createOpenCodeAdapter({
    command: process.execPath,
    args: [FIXTURE],
    env: { ...process.env, FAKE_OPENCODE_MODE: 'multi' }
  });
  const events = [];
  const r = await adapter.runTurn({
    session: { working_directory: tmp, external_session_id: 'ses_fixture', model: null },
    text: '多 step',
    onEvent: (e) => events.push(e),
    signal: new AbortController().signal
  });
  eq('多 step 的最终 reason 是 stop', r.finalReason, 'stop');
  eq('只取最后一个有文本的 step', r.resultText, '收到');
  eq('外部 ref 是最后一个 messageID', r.externalRef, 'msg_2');
  eq('事件里有两个 step_start', events.filter((e) => e.type === 'step_start').length, 2);
  eq('工具调用的 step_finish 也保留', events.filter((e) => e.type === 'step_finish').length, 2);
  eq('多步用量合并，OpenCode 输入含缓存读写', r.usage, {
    input_tokens: 17027, output_tokens: 99, reasoning_tokens: 180, cache_read_tokens: 16143,
    cache_write_tokens: 5, total_tokens: 17308, cost: 0.375
  });
  ok('多步返回最后一步真实上下文 token，不等于累加和', typeof r.contextTokens === 'number' && r.contextTokens > 0 && r.contextTokens < r.usage.input_tokens);
  ok('缓存读量占输入不超过 100%', r.usage?.cache_read_tokens <= r.usage?.input_tokens);

  // OpenCode 用 PWD 判定项目目录；spawn 的 cwd 不一定会改 PWD。
  // 回归：普通 Session 也必须把 PWD 指到自己的工作目录。
  const pwdAdapter = createOpenCodeAdapter({
    command: process.execPath,
    args: [FIXTURE],
    env: { ...process.env, FAKE_OPENCODE_MODE: 'pwd', PWD: '/definitely-not-the-session-dir' }
  });
  const pwdRun = await pwdAdapter.runTurn({
    session: { working_directory: tmp, external_session_id: 'ses_fixture', model: null },
    text: '看看 PWD',
    onEvent: () => {},
    signal: new AbortController().signal
  });
  eq('普通 Session 的 PWD 指向工作目录', pwdRun.resultText, 'PWD=' + tmp);
  eq('完成事件缺少 token 字段返回 null', pwdRun.usage, null);

  const exportAdapter = createOpenCodeAdapter({
    command: process.execPath,
    args: [FIXTURE],
    env: { ...process.env, FAKE_OPENCODE_MODE: 'export' }
  });
  const sum = await exportAdapter.exportSession({
    session: { working_directory: tmp, external_session_id: 'ses_fixture', model: null }
  });
  eq('导出 outcome', sum.outcome, 'succeeded');
  eq('导出 lastText', sum.lastText, '收到');
  eq('导出 messages 索引', sum.messages[0].id, 'msg_1');

  const failAdapter = createOpenCodeAdapter({
    command: process.execPath,
    args: [FIXTURE],
    env: { ...process.env, FAKE_OPENCODE_MODE: 'fail' }
  });
  const failed = await failAdapter.runTurn({
    session: { working_directory: tmp, external_session_id: 'ses_fixture', model: null },
    text: '失败',
    onEvent: () => {},
    signal: new AbortController().signal
  });
  eq('非零退出码保留', failed.exitCode, 1);
  ok('stderr 通过 onEvent 出来', failed.stderr.includes('boom'), failed.stderr);
}

console.log('\n=== 10b. 旧会话项目目录不符：发消息前拦下 ===');
{
  const sess = newSession('dev');
  core.bindExternalSession(sess.id, 'ses_wrong_project');
  let ran = false;
  const mismatch = {
    kind: 'opencode',
    async available() { return true; },
    async ensureSession() {
      return { externalSessionId: 'ses_wrong_project', created: false };
    },
    async runTurn() { ran = true; return { resultText: '不该跑', exitCode: 0 }; },
    async exportSession() {
      return { outcome: 'idle', status: 'idle', directory: '/definitely/wrong', messages: [] };
    }
  };
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [mismatch], timeoutMs: 2000 });
  const { done } = runner.start({ sessionId: sess.id, text: '继续' });
  const turn = await done;
  eq('目录不符时 Turn failed', turn.status, 'failed');
  ok('错误说清两个目录', /创建在.*不在当前工作目录/.test(turn.error), turn.error);
  eq('没有真的执行', ran, false);
  runner.close();
}

console.log('\n=== 11. 核心：显式设置会话状态 ===');
{
  const sess = newSession('dev');
  core.setSessionStatus(sess.id, 'unavailable');
  eq('unavailable 能落库', core.getSession(sess.id).status, 'unavailable');
  let bad = false;
  try { core.setSessionStatus(sess.id, 'nope'); } catch { bad = true; }
  ok('非法状态被拒', bad);
}

console.log('\n=== 12. CLI 解析：优先 @opencode/cli 的真身 ===');
{
  // 真机上踩过：opencode-ai/bin/opencode.exe 只有 479 字节，是壳；
  // 真正的 278MB 二进制在 @opencode/cli。先命中壳会让 spawn 直接 UNKNOWN。
  const root = path.join(tmp, 'npm-global');
  const real = process.platform === 'win32'
    ? path.join(root, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
    : path.join(root, 'node_modules', '@opencode', 'cli', 'bin', 'opencode');
  const stub = process.platform === 'win32'
    ? path.join(root, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe')
    : path.join(root, 'node_modules', 'opencode-ai', 'bin', 'opencode');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(real, 'real');
  fs.writeFileSync(stub, 'stub');

  const old = process.env.NPM_GLOBAL_DIR;
  process.env.NPM_GLOBAL_DIR = root;
  try {
    const bin = resolveCliBin('opencode');
    eq('命中 @opencode/cli 的真身', bin.command, real);
    ok('没有落到 479 字节的壳', !bin.command.includes('opencode-ai'));
  } finally {
    if (old === undefined) delete process.env.NPM_GLOBAL_DIR;
    else process.env.NPM_GLOBAL_DIR = old;
  }
}

console.log('\n=== 13. CLI 早退：stdin EPIPE 不能杀进程 ===');
{
  const adapter = createOpenCodeAdapter({
    command: process.execPath,
    args: [FIXTURE],
    env: { ...process.env, FAKE_OPENCODE_MODE: 'early-exit' }
  });
  const r = await adapter.runTurn({
    session: { working_directory: tmp, external_session_id: 'ses_x', model: null },
    text: 'x'.repeat(6 * 1024 * 1024),
    onEvent: () => {},
    signal: new AbortController().signal
  });
  ok('子进程早退后主进程还活着', true);
  ok('stdin 错误被记录，或子进程正常退出', !!r.stdinError || r.exitCode === 0,
    JSON.stringify({ stdin: r.stdinError, exit: r.exitCode }));

  const sess = newSession('test');
  const fake = {
    ...fakeAdapter('ok'),
    async runTurn() {
      return { stdinError: 'write EOF', exitCode: 0, resultText: '', finalReason: null };
    }
  };
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [fake], timeoutMs: 2000 });
  const { turn, done } = runner.start({ sessionId: sess.id, text: 'x' });
  await done;
  eq('stdin 错误落 failed', core.getTurn(turn.id).status, 'failed');
  ok('错误说清没读到消息', /没有读到消息/.test(core.getTurn(turn.id).error));
  runner.close();
}

console.log('\n=== 14. 工作目录：删除后拒绝 / 相对路径拒绝 ===');
{
  const d = path.join(tmp, 'will-delete');
  fs.mkdirSync(d, { recursive: true });
  const s = core.createSession({
    taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: d
  });
  fs.rmSync(d, { recursive: true, force: true });
  const runner = createAgentRunner({
    core, dataDir: tmp, adapters: [fakeAdapter('ok')], timeoutMs: 2000
  });
  let threw = false;
  try { runner.start({ sessionId: s.id, text: 'x' }); } catch (e) {
    threw = /工作目录不存在/.test(e.message);
  }
  ok('工作目录没了时拒绝发送', threw);
  eq('会话仍是 idle', core.getSession(s.id).status, 'idle');

  let rel = false;
  try {
    core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: '.' });
  } catch (e) { rel = /绝对路径/.test(e.message); }
  ok('相对路径被拒', rel);
  runner.close();
}

console.log('\n=== 15. 结果超 200 KB 截断 ===');
{
  const sess = newSession('plan');
  const big = 'x'.repeat(210 * 1024);
  const fake = {
    ...fakeAdapter('ok'),
    async runTurn({ onEvent }) {
      onEvent({ type: 'text', text: big });
      return { externalRef: 'msg_big', resultText: big, exitCode: 0, finalReason: 'stop' };
    }
  };
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [fake], timeoutMs: 2000 });
  const { turn, done } = runner.start({ sessionId: sess.id, text: 'big' });
  await done;
  const t = core.getTurn(turn.id);
  ok('结果截到 200 KB 以内', t.result_text.length < 210 * 1024, String(t.result_text.length));
  ok('带截断标记', /超过 200 KB/.test(t.result_text));
  runner.close();
}

console.log('\n=== 16. 导出没对上 messageID：不误判、不清结果 ===');
{
  const sess = newSession('review');
  const turn = core.startTurn(sess.id, 'no match');
  core.markTurnRunning(turn.id, {
    externalRef: 'msg_real', eventsFile: 'sessions/' + turn.id + '.jsonl'
  });
  core.recoverOpenTurns();
  const evAbs = path.join(tmp, 'sessions', turn.id + '.jsonl');
  fs.mkdirSync(path.dirname(evAbs), { recursive: true });
  fs.writeFileSync(evAbs, '{"keep":true}\n');
  core.conn().run('UPDATE session_turns SET result_text = ? WHERE id = ?', ['半截', turn.id]);

  const runner = createAgentRunner({
    core, dataDir: tmp,
    adapters: [fakeAdapter('ok', {
      outcome: 'failed', status: 'unknown', lastText: '', messageCount: 0, messages: []
    })],
    timeoutMs: 2000
  });
  await runner.reconcile(sess.id);
  eq('Turn 仍是 unknown', core.getTurn(turn.id).status, 'unknown');
  eq('Session 仍是 unknown', core.getSession(sess.id).status, 'unknown');
  eq('半截结果没被清空', core.getTurn(turn.id).result_text, '半截');
  eq('事件文件没被动', fs.readFileSync(evAbs, 'utf8'), '{"keep":true}\n');
  runner.close();
}

console.log('\n=== 17. 导出坏 JSON / 非零 / 超时 ===');
{
  const s = { working_directory: tmp, external_session_id: 'ses_fixture', model: null };
  const bad = createOpenCodeAdapter({
    command: process.execPath, args: [FIXTURE],
    env: { ...process.env, FAKE_OPENCODE_MODE: 'bad-export' }
  });
  let badErr = null;
  try { await bad.exportSession({ session: s }); } catch (e) { badErr = e.message; }
  ok('坏 JSON 导出抛错', /不是 JSON/.test(badErr || ''), badErr);

  const fail = createOpenCodeAdapter({
    command: process.execPath, args: [FIXTURE],
    env: { ...process.env, FAKE_OPENCODE_MODE: 'fail-export' }
  });
  let failErr = null;
  try { await fail.exportSession({ session: s }); } catch (e) { failErr = e.message; }
  ok('非零退出导出抛错', /导出失败/.test(failErr || ''), failErr);

  const hang = createOpenCodeAdapter({
    command: process.execPath, args: [FIXTURE],
    env: { ...process.env, FAKE_OPENCODE_MODE: 'hang-export' },
    exportTimeoutMs: 100
  });
  let hangErr = null;
  try { await hang.exportSession({ session: s }); } catch (e) { hangErr = e.message; }
  ok('导出超时抛错', /导出失败/.test(hangErr || ''), hangErr);
}

console.log('\n=== 18. PATH 上的裸 opencode 命令 ===');
{
  const bin = path.join(tmp, 'fakebin');
  fs.mkdirSync(bin, { recursive: true });
  const file = process.platform === 'win32'
    ? path.join(bin, 'opencode.cmd')
    : path.join(bin, 'opencode');
  fs.writeFileSync(file, process.platform === 'win32'
    ? '@echo off\r\necho 1.0.0\r\n'
    : '#!/bin/sh\necho 1.0.0\n');
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  const old = process.env.PATH;
  process.env.PATH = bin + path.delimiter + old;
  try {
    const a = createOpenCodeAdapter({ command: 'opencode' });
    ok('PATH 上的命令可用', await a.available());
  } finally {
    process.env.PATH = old;
  }
}

console.log('\n=== 19. 首轮任务上下文：新会话带、老会话补一次 ===');
{
  const ctxTask = core.add({ title: '上下文任务', project: 'Cabinet' });
  core.patch(ctxTask.id, { payload: { text: '原始需求 A' } });
  core.setBrief(ctxTask.id, '## 目标\n把 A 改成 B\n\n## 验收\n刷新后仍是 B');
  const ctxSess = core.createSession({
    taskId: ctxTask.id, role: 'dev', agent: 'opencode', workingDirectory: tmp
  });

  const ctx = buildTaskContext(core.getTask(ctxTask.id), ctxSess);
  ok('上下文含标题', ctx.includes('上下文任务'), ctx.slice(0, 120));
  ok('上下文含原始描述', ctx.includes('原始需求 A'));
  ok('上下文含 brief', ctx.includes('把 A 改成 B'));
  ok('上下文含角色', ctx.includes('dev'));

  const longCtx = buildTaskContext({
    title: '长需求', project: 'P',
    payload: { text: 'x'.repeat(20000) + 'PAYLOAD_TAIL_END' }, brief: ''
  }, { role: 'dev', working_directory: tmp });
  ok('超长原始描述完整保留', longCtx.includes('PAYLOAD_TAIL_END') && !/已截断/.test(longCtx), String(longCtx.length));
  const longBriefCtx = buildTaskContext({
    title: '长方案', project: 'P', payload: {}, brief: 'b'.repeat(24000) + 'BRIEF_TAIL_END'
  }, { role: 'dev', working_directory: tmp });
  ok('超长 brief 完整保留', longBriefCtx.includes('BRIEF_TAIL_END') && !/已截断/.test(longBriefCtx));
  const longConsensus = buildTaskContext({ title: '长共识', project: 'P', payload: {}, brief: '' },
    { role: 'dev', working_directory: tmp }, { version: 5, body: 'c'.repeat(24000) + 'CONSENSUS_TAIL_END' });
  ok('首轮任务上下文完整保留共识', longConsensus.includes('CONSENSUS_TAIL_END') && !/已截断/.test(longConsensus));
  const longUpdate = buildContextUpdate({ version: 6, body: 'u'.repeat(24000) + 'UPDATE_TAIL_END' });
  ok('共识更新完整保留', longUpdate.includes('UPDATE_TAIL_END') && !/已截断/.test(longUpdate));
  const dedupBody = '## 共识\n' + 'd'.repeat(20000) + 'DEDUP_ONLY_ONCE';
  const dedupCtx = buildTaskContext({ title: '去重', project: 'P', payload: {}, brief: dedupBody },
    { role: 'dev', working_directory: tmp }, { version: 5, body: dedupBody });
  eq('brief 与共识相同时只注入一次', dedupCtx.split('DEDUP_ONLY_ONCE').length - 1, 1);

  const seen = [];
  const promptAdapter = {
    ...fakeAdapter('ok'),
    async runTurn({ text, onEvent }) {
      seen.push(text);
      onEvent({ type: 'step_start', sessionID: 'ses_ctx', part: { messageID: 'msg_ctx' } });
      onEvent({ type: 'text', text: '收到', part: {} });
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { externalRef: 'msg_ctx', resultText: '收到', exitCode: 0, finalReason: 'stop' };
    }
  };
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [promptAdapter], timeoutMs: 2000 });

  const first = runner.start({ sessionId: ctxSess.id, text: '第一轮用户话' });
  await first.done;
  ok('首轮 prompt 含任务标题', seen[0].includes('上下文任务'), seen[0].slice(0, 160));
  ok('首轮 prompt 含原始描述', seen[0].includes('原始需求 A'));
  ok('首轮 prompt 含 brief', seen[0].includes('把 A 改成 B'));
  ok('首轮 prompt 含用户原话', seen[0].includes('第一轮用户话'));
  ok('首轮后标记 context_seeded_at', !!core.getSession(ctxSess.id).context_seeded_at);

  const second = runner.start({ sessionId: ctxSess.id, text: '第二轮用户话' });
  await second.done;
  eq('第二轮只发用户原话', seen[1], '第二轮用户话');

  // 模拟本次补丁之前就存在的会话：有历史 turn，但 context_seeded_at 为空
  const oldSess = core.createSession({
    taskId: ctxTask.id, role: 'dev', agent: 'opencode', workingDirectory: tmp
  });
  const oldTurn = core.startTurn(oldSess.id, '历史一轮');
  core.finishTurn(oldTurn.id, { status: 'completed', resultText: '旧结果' });
  eq('老会话默认未 seed', core.getSession(oldSess.id).context_seeded_at, null);
  const third = runner.start({ sessionId: oldSess.id, text: '补上下文' });
  await third.done;
  ok('老会话下一条自动补上下文', seen[2].includes('上下文任务') && seen[2].includes('补上下文'));
  ok('老会话补完也标记', !!core.getSession(oldSess.id).context_seeded_at);

  runner.close();
}

console.log('\n=== 19b. 只读 plan 会话：可持久化且不占工作区锁 ===');
{
  const planDir = path.join(tmp, 'plan-concurrent');
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(path.join(planDir, 'README.md'), 'baseline\n');
  const git = (...args) => execFileSync('git', ['-C', planDir, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=Cabinet', '-c', 'user.email=cabinet@example.test', 'commit', '-qm', 'baseline');

  const lead = core.createSession({
    taskId: task.id, role: 'plan', agent: 'opencode', workingDirectory: planDir, model: 'lead-model'
  });
  const peer = core.createSession({
    taskId: task.id, role: 'plan', agent: 'opencode', workingDirectory: planDir,
    model: 'peer-model', slot: 'plan_peer', readOnly: true
  });
  eq('plan 会话可以持久化 read_only', peer.read_only, true);
  eq('Lead plan 不是只读', lead.read_only, false);

  const active = new Map();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const concurrent = {
    kind: 'opencode',
    async available() { return true; },
    async ensureSession({ session }) {
      return {
        externalSessionId: session.external_session_id || 'ses_' + session.id,
        created: !session.external_session_id
      };
    },
    async runTurn({ session, onEvent }) {
      active.set(session.id, session);
      onEvent({ type: 'step_start', part: { messageID: 'msg_' + session.id } });
      await gate;
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return {
        externalRef: 'msg_' + session.id, resultText: '方案', exitCode: 0, finalReason: 'stop'
      };
    },
    async exportSession() { return {}; }
  };
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [concurrent], timeoutMs: 3000 });
  const leadRun = runner.start({ sessionId: lead.id, text: '主控方案' });
  const peerRun = runner.start({ sessionId: peer.id, text: '异构对照方案', readOnly: true });
  for (let i = 0; i < 100 && active.size < 2; i++) await delay(10);
  eq('Lead plan 与只读 plan 同时执行', active.size, 2);
  ok('只读 plan 走隔离快照', active.get(peer.id).working_directory
    .startsWith(path.join(tmp, 'review-snapshots') + path.sep), active.get(peer.id).working_directory);
  eq('Lead plan 仍在真实工作目录', active.get(lead.id).working_directory, planDir);
  release();
  await Promise.all([leadRun.done, peerRun.done]);
  eq('Lead plan 完成', core.getTurn(leadRun.turn.id).status, 'completed');
  eq('只读 plan 完成', core.getTurn(peerRun.turn.id).status, 'completed');
  eq('plan 会话不采集写模式 Diff', core.listArtifacts(task.id, { kind: 'diff' }).length, 0);
  runner.close();
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n=== 20. TaskContext 注入后续发送 ===');
{
  const t = core.add({ title: '共识注入测试', project: 'Cabinet' });
  const sess = core.createSession({
    taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: tmp
  });
  const c1 = core.saveTaskContext(t.id, {
    body: '目标：先做 A', structured: { goals: ['A'] }, expectedVersion: 0
  });
  const seen = [];
  const adapter = {
    kind: 'opencode',
    async available() { return true; },
    async ensureSession() { return { externalSessionId: 'ses_ctx_' + sess.id, created: true }; },
    async runTurn({ text, onEvent }) {
      seen.push(text);
      onEvent({ type: 'step_start', part: { messageID: 'msg_ctx' } });
      onEvent({ type: 'text', text: '收到', part: {} });
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { resultText: '收到', exitCode: 0, finalReason: 'stop' };
    },
    async exportSession() { throw new Error('no'); }
  };
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [adapter], timeoutMs: 2000 });
  await runner.start({ sessionId: sess.id, text: '第一轮' }).done;
  ok('首轮带当前共识', seen[0].includes('当前共识 v' + c1.version));
  core.saveTaskContext(t.id, {
    body: '目标：改为 B', structured: { goals: ['B'] }, expectedVersion: c1.version
  });
  await runner.start({ sessionId: sess.id, text: '第二轮' }).done;
  ok('共识更新后下一轮带更新块', seen[1].includes('当前共识更新 v2'));
  ok('第二轮不再重复完整任务背景', !seen[1].includes('【Cabinet 任务上下文】'));
  eq('会话记录已发送版本', core.getSession(sess.id).context_version, 2);
  runner.close();
}

console.log('\n=== 21. 项目级 AGENTS.md 注入与受保护分支门禁 ===');
{
  const repo = path.join(tmp, 'agents-branch-repo');
  const sub = path.join(repo, 'packages', 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'ROOT_RULE: 禁止在 master 开发');
  fs.writeFileSync(path.join(sub, 'AGENTS.md'), 'SUB_RULE: 子目录规则');
  fs.writeFileSync(path.join(sub, 'AGENTS.override.md'), 'SUB_OVERRIDE: 覆盖子目录规则');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'master');
  git('add', '-A');
  git('-c', 'user.name=Cabinet', '-c', 'user.email=cabinet@example.test', 'commit', '-qm', 'init');

  const subCtx = buildTaskContext({ title: '规范注入', project: 'P', payload: {}, brief: '' },
    { role: 'dev', working_directory: sub });
  ok('注入根目录 AGENTS.md', subCtx.includes('ROOT_RULE: 禁止在 master 开发'));
  ok('同目录 AGENTS.override.md 覆盖 AGENTS.md',
    subCtx.includes('SUB_OVERRIDE: 覆盖子目录规则') && !subCtx.includes('SUB_RULE: 子目录规则'));
  ok('根目录规则排在子目录之前',
    subCtx.indexOf('ROOT_RULE') < subCtx.indexOf('SUB_OVERRIDE'));
  ok('标注项目级硬约束', subCtx.includes('【项目级 AGENTS.md（硬约束'));

  const bigRepo = path.join(tmp, 'agents-big');
  fs.mkdirSync(bigRepo, { recursive: true });
  fs.writeFileSync(path.join(bigRepo, 'AGENTS.md'), 'A'.repeat(40000));
  const bigCtx = buildTaskContext({ title: '超长规范', project: 'P', payload: {}, brief: '' },
    { role: 'dev', working_directory: bigRepo });
  ok('超 32KB 的 AGENTS.md 给出提示', bigCtx.includes('超出 32KB 上限'));

  const seen = [];
  const adapter = {
    ...fakeAdapter('ok'),
    async runTurn({ text, onEvent }) {
      seen.push(text);
      onEvent({ type: 'step_start', part: { messageID: 'msg_br' } });
      onEvent({ type: 'text', text: 'ok', part: {} });
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { resultText: 'ok', exitCode: 0, finalReason: 'stop' };
    }
  };
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [adapter], timeoutMs: 2000 });
  const t = core.add({ title: '分支门禁测试', project: 'P' });
  const devSess = core.createSession({ taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: repo });
  const planSess = core.createSession({ taskId: t.id, role: 'plan', agent: 'opencode', workingDirectory: repo });

  let blockedErr = null;
  try { runner.start({ sessionId: devSess.id, text: '开始改代码' }); }
  catch (e) { blockedErr = e; }
  ok('dev 在 master 分支被拦截', !!blockedErr && /master/.test(blockedErr.message) && /受保护分支/.test(blockedErr.message));
  eq('被拦截时不创建 turn', core.listTurns(devSess.id, 10).length, 0);

  await runner.start({ sessionId: planSess.id, text: '做规划' }).done;
  ok('plan 在 master 分支允许执行', seen.length === 1 && seen[0].includes('ROOT_RULE'));

  git('switch', '-q', '-c', 'feat/demo');
  await runner.start({ sessionId: devSess.id, text: '开始改代码' }).done;
  eq('dev 切换到 feat 分支后放行', core.listTurns(devSess.id, 10).length, 1);

  const prevEnv = process.env.CABINET_PROTECTED_BRANCHES;
  process.env.CABINET_PROTECTED_BRANCHES = 'feat/demo';
  let customErr = null;
  try { runner.start({ sessionId: devSess.id, text: '继续改' }); }
  catch (e) { customErr = e; }
  if (prevEnv === undefined) delete process.env.CABINET_PROTECTED_BRANCHES;
  else process.env.CABINET_PROTECTED_BRANCHES = prevEnv;
  ok('支持 CABINET_PROTECTED_BRANCHES 覆盖', !!customErr && /feat\/demo/.test(customErr.message));

  runner.close();
}

console.log('\n=== 22. 敏感信息落盘脱敏与任务活跃时间更新 ===');
{
  const sample = 'PGPASSWORD=supersecret psql postgres://odoo:dbpass123@127.0.0.1:5432/db -H "Authorization: Bearer tok_1234567890abcdef" sk-abcdefghijklmnop1234 PGPASSWORD=$ENV_VAR';
  const masked = redactSecrets(sample);
  ok('脱敏环境变量口令', masked.includes('PGPASSWORD=***') && !masked.includes('supersecret'));
  ok('脱敏数据库连接串口令', masked.includes('postgres://odoo:***@127.0.0.1:5432/db') && !masked.includes('dbpass123'));
  ok('脱敏 Bearer 令牌', masked.includes('Bearer ***') && !masked.includes('tok_1234567890abcdef'));
  ok('脱敏 sk- 密钥', !masked.includes('sk-abcdefghijklmnop1234'));
  ok('保留 shell 变量引用不误伤', masked.includes('PGPASSWORD=$ENV_VAR'));

  const t = core.add({ title: '脱敏与活跃时间测试', project: 'P' });
  const oldTime = '2026-01-01T00:00:00.000Z';
  core.conn().run('UPDATE tasks SET updated_at = ? WHERE id = ?', [oldTime, t.id]);
  const s = core.createSession({ taskId: t.id, role: 'plan', agent: 'opencode', workingDirectory: tmp });
  const secretAdapter = {
    ...fakeAdapter('ok'),
    async runTurn({ onEvent }) {
      onEvent({ type: 'step_start', part: { messageID: 'msg_sec' } });
      onEvent({ type: 'tool_use', part: { tool: 'shell', state: { input: { command: 'PGPASSWORD=my_secret_pw psql' } } } });
      onEvent({ type: 'text', text: 'PGPASSWORD=my_secret_pw 已执行', part: {} });
      onEvent({ type: 'step_finish', part: { reason: 'stop' } });
      return { externalRef: 'msg_sec', resultText: '结果 PGPASSWORD=my_secret_pw', exitCode: 0, finalReason: 'stop' };
    }
  };
  const runner = createAgentRunner({ core, dataDir: tmp, adapters: [secretAdapter], timeoutMs: 2000 });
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

console.log('\n=== OpenCode 停止：子进程组及真实退出 ===');
if (process.platform !== 'win32') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-agent-tree-'));
  try {
    // 子进程故意忽略 SIGTERM，父进程会先退。若只杀父进程或没有
    // 清理残余进程组，子进程随后会写入 orphan.txt。
    const child = "const fs=require('node:fs');process.on('SIGTERM',()=>{});"
      + "fs.writeFileSync('ready.txt','1');setTimeout(()=>fs.writeFileSync('orphan.txt','1'),1000);";
    const script = "import fs from 'node:fs';import {spawn} from 'node:child_process';"
      + "spawn(process.execPath,['-e'," + JSON.stringify(child) + "],{stdio:'ignore'});"
      + "setInterval(()=>{if(fs.existsSync('ready.txt'))process.stdout.write(JSON.stringify({type:'step_start',part:{messageID:'ready'}})+'\\n')},20);";
    const fake = path.join(dir, 'fake-tree.mjs');
    fs.writeFileSync(fake, script);
    const adapter = createOpenCodeAdapter({ command:process.execPath, args:[fake] });
    const controller = new AbortController();
    const result = await adapter.runTurn({
      session:{ external_session_id:'ses_tree_test', working_directory:dir },
      text:'fake process tree', signal:controller.signal,
      onEvent: event => { if (event.type === 'step_start') controller.abort(); }
    });
    ok('OpenCode 停止等待真实退出', result.aborted && fs.existsSync(path.join(dir,'ready.txt')));
    await delay(1100);
    ok('忽略 SIGTERM 的子进程也停止', !fs.existsSync(path.join(dir,'orphan.txt')));
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}

console.log('\n────────────────────────');
console.log(`通过 ${pass} / 共 ${pass + fail}` + (fail ? `  失败 ${fail}` : '  全绿'));
process.exit(fail ? 1 : 0);
