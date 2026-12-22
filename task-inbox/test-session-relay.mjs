// test-session-relay.mjs —— 外部会话挂载、会话级超时与 mode='relay' 一键接力自测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';

import { createCore } from './core.mjs';
import { createAgentRunner } from './agent.mjs';
import { createHandler } from './server.mjs';
import { SCHEMA_VERSION } from './storage.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

function makeReqRes(method, url, bodyObj) {
  const req = new PassThrough();
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json', host: '127.0.0.1:46001' };
  req.socket = { remoteAddress: '127.0.0.1' };
  if (bodyObj !== undefined) req.end(JSON.stringify(bodyObj));
  else req.end();

  let status = 200;
  const headers = {};
  const chunks = [];
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const res = {
    writeHead(code, hdrs = {}) { status = code; Object.assign(headers, hdrs); return res; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); return true; },
    end(c) {
      if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      res.writableEnded = true;
      resolveDone({ status, headers, text: Buffer.concat(chunks).toString('utf8') });
    },
    writableEnded: false
  };
  return { req, res, done };
}

async function call(handler, method, url, body) {
  const { req, res, done } = makeReqRes(method, url, body);
  await handler(req, res);
  const out = await done;
  let json = null;
  try { json = JSON.parse(out.text); } catch { /* plain text */ }
  return { status: out.status, json, text: out.text };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-relay-'));
const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-relay-other-'));

console.log('\n=== 1. v34 → v35 迁移 ===');
{
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-mig34-'));
  const c1 = createCore(migDir); c1.init();
  c1.close();
  const dbPath = path.join(migDir, 'tasks.db');
  const raw = new DatabaseSync(dbPath);
  raw.exec('ALTER TABLE agent_sessions DROP COLUMN timeout_ms');
  raw.prepare("UPDATE meta SET value = '34' WHERE key = 'schema_version'").run();
  const colsBefore = raw.prepare('PRAGMA table_info(agent_sessions)').all().map(c => c.name);
  ok('降级后不含 timeout_ms', !colsBefore.includes('timeout_ms'));
  raw.close();

  const c2 = createCore(migDir); c2.init();
  const ver = c2.conn().get("SELECT value FROM meta WHERE key = 'schema_version'").value;
  eq('迁移后版本号正确', ver, String(SCHEMA_VERSION));
  const colsAfter = c2.conn().all('PRAGMA table_info(agent_sessions)').map(c => c.name);
  ok('迁移后补回 timeout_ms', colsAfter.includes('timeout_ms'));
  c2.close();
  fs.rmSync(migDir, { recursive: true, force: true });
}

const core = createCore(tmp); core.init();
const task = core.add({ title: '实验优化任务', project: 'yolo_dev' });
core.saveTaskContext(task.id, { body: '已有共识内容', source: 'manual' });
const task2 = core.add({ title: '另一张任务', project: 'yolo_dev' });

const sentPrompts = [];
let nextDelayMs = 10;
let emitEventBeforeFinish = true;
let codexFailLock = false;
let opencodeExportDir = tmp;

function makeFakeAdapter(kind) {
  return {
    kind,
    available: async () => true,
    capabilityInfo: async () => ({ adapter: kind, available: true, roles: ['dev', 'review', 'plan', 'test'] }),
    ensureSession: async ({ session }) => ({
      externalSessionId: session.external_session_id || (kind === 'opencode' ? 'ses_auto_12345' : null),
      created: !session.external_session_id
    }),
    exportSession: kind === 'opencode' ? async () => ({
      status: 'idle', outcome: 'succeeded', directory: opencodeExportDir, messages: []
    }) : undefined,
    runTurn: async ({ session, text, onEvent, signal }) => {
      sentPrompts.push({ kind, sessionId: session.id, extId: session.external_session_id, text });
      if (emitEventBeforeFinish && onEvent) {
        onEvent({ type: 'step_start', part: { messageID: 'msg_' + sentPrompts.length } });
      }
      if (kind === 'codex' && codexFailLock) {
        return {
          status: 'failed',
          externalSessionId: null,
          exitCode: 1,
          error: 'thread locked by Codex Desktop'
        };
      }
      await new Promise((resolve, reject) => {
        if (signal?.aborted) return resolve();
        const t = setTimeout(resolve, nextDelayMs);
        signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
      if (signal?.aborted) return { aborted: true, status: 'interrupted' };
      return {
        status: 'completed',
        finalReason: 'completed',
        externalSessionId: session.external_session_id || '01a2726b-5fdc-7613-82df-0611f2fe3e7c',
        resultText: kind === 'codex' ? '分析完成。\n\n```text\n请跑 Phase 4.3\n```' : 'Phase 4 完成',
        exitCode: 0
      };
    }
  };
}

const runner = createAgentRunner({
  core,
  dataDir: tmp,
  timeoutMs: 120,
  adapters: [makeFakeAdapter('opencode'), makeFakeAdapter('codex')]
});
const handler = createHandler(core, { runner, dataDir: tmp });

console.log('\n=== 2. 外部会话挂载 ===');
const codexUuid = '01a2726b-5fdc-7613-82df-0611f2fe3e7c';
const ocId = 'ses_d8d779b03ffegC1gvnARdD5Qdk';
let sCodex, sOc;
{
  // 非法格式拒掉
  const bad1 = await call(handler, 'POST', `/api/tasks/${task.id}/sessions`, {
    role: 'review', agent: 'codex', working_directory: tmp, external_session_id: 'not-a-uuid'
  });
  eq('非法 Codex ID 返回 400', bad1.status, 400);

  const bad2 = await call(handler, 'POST', `/api/tasks/${task.id}/sessions`, {
    role: 'dev', agent: 'opencode', working_directory: tmp, external_session_id: 'bad_id'
  });
  eq('非法 OpenCode ID 返回 400', bad2.status, 400);

  // 正常挂载（带 codex://threads/ 前缀）
  const r1 = await call(handler, 'POST', `/api/tasks/${task.id}/sessions`, {
    role: 'review', agent: 'codex', working_directory: tmp,
    external_session_id: 'codex://threads/' + codexUuid
  });
  eq('挂载 Codex 返回 200', r1.status, 200);
  ok('created=true', r1.json.created === true);
  eq('codex://threads/ 前缀已归一化', r1.json.session.external_session_id, codexUuid);
  ok('挂载后已标记 context_seeded_at', Boolean(r1.json.session.context_seeded_at));
  eq('挂载后 context_version 对齐当前共识', r1.json.session.context_version, 1);
  sCodex = r1.json.session;

  // 重复挂载返回 409
  const dup = await call(handler, 'POST', `/api/tasks/${task2.id}/sessions`, {
    role: 'review', agent: 'codex', working_directory: tmp, external_session_id: codexUuid
  });
  eq('重复挂载同一外部会话返回 409', dup.status, 409);

  // 挂载 OpenCode 并带自定义超时
  const r2 = await call(handler, 'POST', `/api/tasks/${task.id}/sessions`, {
    role: 'dev', agent: 'opencode', working_directory: tmp,
    external_session_id: ocId, timeout_ms: 0
  });
  eq('挂载 OpenCode 返回 200', r2.status, 200);
  eq('timeout_ms=0 已持久化', r2.json.session.timeout_ms, 0);
  sOc = r2.json.session;

  // 挂载会话首轮发送不注入任务背景模板
  sentPrompts.length = 0;
  const started = runner.start({ sessionId: sCodex.id, text: '你好审计' });
  await started.done;
  eq('挂载会话首轮只发纯文本（不灌任务背景）', sentPrompts[0].text, '你好审计');

  // Codex Desktop 占锁失败：不新建也不清空 external_session_id
  codexFailLock = true;
  const lockTurn = await runner.start({ sessionId: sCodex.id, text: '再试' }).done;
  codexFailLock = false;
  eq('占锁失败标 failed', lockTurn.status, 'failed');
  eq('占锁失败保持原 external_session_id', core.getSession(sCodex.id).external_session_id, codexUuid);
  ok('错误包含占锁提示', /locked|failed/.test(lockTurn.error || ''));

  // OpenCode 挂载目录不匹配的外部会话：首轮被拦截
  const mismatch = await call(handler, 'POST', `/api/tasks/${task2.id}/sessions`, {
    role: 'dev', agent: 'opencode', working_directory: tmp,
    external_session_id: 'ses_mismatch_dir_1'
  });
  eq('挂载 OpenCode 临时会话返回 200', mismatch.status, 200);
  opencodeExportDir = otherDir;
  const mismatchTurn = await runner.start({ sessionId: mismatch.json.session.id, text: '测试' }).done;
  opencodeExportDir = tmp;
  eq('目录不匹配首轮标 failed', mismatchTurn.status, 'failed');
  ok('目录不匹配报错明确', /不在当前工作目录/.test(mismatchTurn.error || ''));
}

console.log('\n=== 3. 会话级超时与 PATCH /api/sessions/:id ===');
{
  const badPatch = await call(handler, 'PATCH', `/api/sessions/${sCodex.id}`, { timeout_ms: 5000 });
  eq('低于 1 分钟的超时返回 400', badPatch.status, 400);

  const p1 = await call(handler, 'PATCH', `/api/sessions/${sCodex.id}`, { timeout_ms: 2 * 3600000 });
  eq('PATCH 更新超时返回 200', p1.status, 200);
  eq('更新后 timeout_ms=7200000', p1.json.session.timeout_ms, 2 * 3600000);

  const p2 = await call(handler, 'PATCH', `/api/sessions/${sCodex.id}`, { timeout_ms: null });
  eq('PATCH 恢复默认 NULL', p2.json.session.timeout_ms, null);

  // OpenCode timeout_ms=0 超过全局默认 120ms 仍不被中止，且 state 含 last_event_at
  nextDelayMs = 200;
  const ocRun = runner.start({ sessionId: sOc.id, text: '长训练' });
  await new Promise(r => setTimeout(r, 40));
  const st = await call(handler, 'GET', `/api/sessions/${sOc.id}`);
  eq('GET session state 返回 200', st.status, 200);
  ok('运行中含 last_event_at', Boolean(st.json.last_event_at));
  eq('effective_timeout_ms=0', st.json.effective_timeout_ms, 0);
  const ocDone = await ocRun.done;
  eq('timeout_ms=0 超过默认 120ms 仍成功完成', ocDone.status, 'completed');

  // Codex timeout_ms=NULL 走默认 120ms 超时中止
  nextDelayMs = 300;
  const codexTimeout = await runner.start({ sessionId: sCodex.id, text: '超时测试' }).done;
  eq('timeout_ms=NULL 走默认 120ms 超时', codexTimeout.status, 'failed');
  ok('超时报错文案正确', /超时/.test(codexTimeout.error || ''));
  nextDelayMs = 10;
}

console.log('\n=== 4. mode=relay 自由文本接力 ===');
{
  // 原有固定材料 handoff 仍必须带 previewId
  const fixedBad = await call(handler, 'POST', `/api/tasks/${task.id}/handoffs`, {
    targetSessionId: sCodex.id, role: 'review'
  });
  eq('固定材料缺 previewId 仍返回 400', fixedBad.status, 400);

  // relay 空内容拒掉
  const relayEmpty = await call(handler, 'POST', `/api/tasks/${task.id}/handoffs`, {
    mode: 'relay', targetSessionId: sOc.id, text: '   '
  });
  eq('relay 空内容返回 400', relayEmpty.status, 400);

  // 正常 relay
  sentPrompts.length = 0;
  const r = await call(handler, 'POST', `/api/tasks/${task.id}/handoffs`, {
    mode: 'relay',
    targetSessionId: sOc.id,
    sourceSessionId: sCodex.id,
    sourceTurnId: 'turn_src_1',
    text: '请跑 Phase 4.3'
  });
  eq('relay 返回 202', r.status, 202);
  eq('queued=true', r.json.queued, true);
  eq('refs.kind=relay', r.json.handoff.refs.kind, 'relay');
  eq('refs.sourceTurnId 保留', r.json.handoff.refs.sourceTurnId, 'turn_src_1');
  eq('发给目标会话的正文原样（raw）', sentPrompts[0].text, '请跑 Phase 4.3');
  await new Promise(res => setTimeout(res, 60));

  // 同 sourceTurnId + 同正文双击去重
  const dup = await call(handler, 'POST', `/api/tasks/${task.id}/handoffs`, {
    mode: 'relay',
    targetSessionId: sOc.id,
    sourceSessionId: sCodex.id,
    sourceTurnId: 'turn_src_1',
    text: '请跑 Phase 4.3'
  });
  eq('重复 relay 返回 200', dup.status, 200);
  eq('重复 relay queued=false', dup.json.queued, false);

  // 目标会话忙碌返回 409
  nextDelayMs = 200;
  const busyRun = runner.start({ sessionId: sOc.id, text: '占着' });
  const busyRes = await call(handler, 'POST', `/api/tasks/${task.id}/handoffs`, {
    mode: 'relay',
    targetSessionId: sOc.id,
    sourceTurnId: 'turn_src_2',
    text: '新指令'
  });
  eq('目标会话忙碌返回 409', busyRes.status, 409);
  await busyRun.done;
}

if (runner.close) await runner.close();
core.close();
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(otherDir, { recursive: true, force: true });

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail > 0) process.exit(1);
