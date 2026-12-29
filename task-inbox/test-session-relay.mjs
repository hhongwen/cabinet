// test-session-relay.mjs —— 外部会话挂载、会话级超时与 mode='relay' 一键接力自测
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { createCore } from './core.mjs';
import { createAgentRunner } from './agent.mjs';
import { createHandler } from './server.mjs';
import { SCHEMA_VERSION } from './storage.mjs';
import { createSuite, openCore, mkTmp, rmDir, fakeAdapter, memHttp } from './test-helpers.mjs';

const { ok, eq, section, done } = createSuite();

section('1. v34 → v35 迁移');
{
  const migDir = mkTmp('ti-mig34-');
  const c1 = createCore(migDir); c1.init(); c1.close();
  const raw = new DatabaseSync(path.join(migDir, 'tasks.db'));
  raw.exec('ALTER TABLE agent_sessions DROP COLUMN timeout_ms');
  raw.prepare("UPDATE meta SET value = '34' WHERE key = 'schema_version'").run();
  ok('降级后不含 timeout_ms', !raw.prepare('PRAGMA table_info(agent_sessions)').all().some((c) => c.name === 'timeout_ms'));
  raw.close();

  const c2 = createCore(migDir); c2.init();
  eq('迁移后版本号正确', c2.conn().get("SELECT value FROM meta WHERE key = 'schema_version'").value, String(SCHEMA_VERSION));
  ok('迁移后补回 timeout_ms', c2.conn().all('PRAGMA table_info(agent_sessions)').some((c) => c.name === 'timeout_ms'));
  c2.close(); rmDir(migDir);
}

const { tmp, core, cleanup } = openCore('ti-relay-');
const otherDir = mkTmp('ti-relay-other-');
const task = core.add({ title: '实验优化任务', project: 'yolo_dev' });
core.saveTaskContext(task.id, { body: '已有共识内容', source: 'manual' });
const task2 = core.add({ title: '另一张任务', project: 'yolo_dev' });

const sentPrompts = [];
let nextDelayMs = 10, codexFailLock = false, opencodeExportDir = tmp;

const makeFakeAdapter = (kind) => ({
  ...fakeAdapter({
    kind,
    ensureSession: async ({ session }) => ({
      externalSessionId: session.external_session_id || (kind === 'opencode' ? 'ses_auto_12345' : null),
      created: !session.external_session_id
    }),
    exportSession: kind === 'opencode'
      ? async () => ({ status: 'idle', outcome: 'succeeded', directory: opencodeExportDir, messages: [] })
      : undefined,
    runTurn: async ({ session, text, onEvent, signal }) => {
      sentPrompts.push({ kind, sessionId: session.id, extId: session.external_session_id, text });
      onEvent?.({ type: 'step_start', part: { messageID: 'msg_' + sentPrompts.length } });
      if (kind === 'codex' && codexFailLock) {
        return { status: 'failed', externalSessionId: null, exitCode: 1, error: 'thread locked by Codex Desktop' };
      }
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        const t = setTimeout(resolve, nextDelayMs);
        signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
      if (signal?.aborted) return { aborted: true, status: 'interrupted' };
      return {
        status: 'completed', finalReason: 'completed', exitCode: 0,
        externalSessionId: session.external_session_id || '01a2726b-5fdc-7613-82df-0611f2fe3e7c',
        resultText: kind === 'codex' ? '分析完成。\n\n```text\n请跑 Phase 4.3\n```' : 'Phase 4 完成'
      };
    }
  }),
  capabilityInfo: async () => ({ adapter: kind, available: true, roles: ['dev', 'review', 'plan', 'test'] })
});

const runner = createAgentRunner({
  core, dataDir: tmp, timeoutMs: 120,
  adapters: [makeFakeAdapter('opencode'), makeFakeAdapter('codex')]
});
const handler = createHandler(core, { runner, dataDir: tmp });
const call = (method, url, body) => memHttp(handler, method, url, body, { 'content-type': 'application/json', host: '127.0.0.1:46001' });

section('2. 外部会话挂载');
const codexUuid = '01a2726b-5fdc-7613-82df-0611f2fe3e7c';
const ocId = 'ses_d8d779b03ffegC1gvnARdD5Qdk';
let sCodex, sOc;
{
  const bad1 = await call('POST', `/api/tasks/${task.id}/sessions`, { role: 'review', agent: 'codex', working_directory: tmp, external_session_id: 'not-a-uuid' });
  eq('非法 Codex ID 返回 400', bad1.status, 400);
  const bad2 = await call('POST', `/api/tasks/${task.id}/sessions`, { role: 'dev', agent: 'opencode', working_directory: tmp, external_session_id: 'bad_id' });
  eq('非法 OpenCode ID 返回 400', bad2.status, 400);

  const r1 = await call('POST', `/api/tasks/${task.id}/sessions`, {
    role: 'review', agent: 'codex', working_directory: tmp, external_session_id: 'codex://threads/' + codexUuid
  });
  eq('挂载 Codex 返回 200', r1.status, 200);
  ok('created=true', r1.body.created === true);
  eq('codex://threads/ 前缀已归一化', r1.body.session.external_session_id, codexUuid);
  ok('挂载后已标记 context_seeded_at', Boolean(r1.body.session.context_seeded_at));
  eq('挂载后 context_version 对齐当前共识', r1.body.session.context_version, 1);
  sCodex = r1.body.session;

  const dup = await call('POST', `/api/tasks/${task2.id}/sessions`, { role: 'review', agent: 'codex', working_directory: tmp, external_session_id: codexUuid });
  eq('重复挂载同一外部会话返回 409', dup.status, 409);

  const r2 = await call('POST', `/api/tasks/${task.id}/sessions`, { role: 'dev', agent: 'opencode', working_directory: tmp, external_session_id: ocId, timeout_ms: 0 });
  eq('挂载 OpenCode 返回 200', r2.status, 200);
  eq('timeout_ms=0 已持久化', r2.body.session.timeout_ms, 0);
  sOc = r2.body.session;

  sentPrompts.length = 0;
  await runner.start({ sessionId: sCodex.id, text: '你好审计' }).done;
  eq('挂载会话首轮只发纯文本（不灌任务背景）', sentPrompts[0].text, '你好审计');

  codexFailLock = true;
  const lockTurn = await runner.start({ sessionId: sCodex.id, text: '再试' }).done;
  codexFailLock = false;
  eq('占锁失败标 failed', lockTurn.status, 'failed');
  eq('占锁失败保持原 external_session_id', core.getSession(sCodex.id).external_session_id, codexUuid);
  ok('错误包含占锁提示', /locked|failed/.test(lockTurn.error || ''));

  const mismatch = await call('POST', `/api/tasks/${task2.id}/sessions`, { role: 'dev', agent: 'opencode', working_directory: tmp, external_session_id: 'ses_mismatch_dir_1' });
  eq('挂载 OpenCode 临时会话返回 200', mismatch.status, 200);
  opencodeExportDir = otherDir;
  const mismatchTurn = await runner.start({ sessionId: mismatch.body.session.id, text: '测试' }).done;
  opencodeExportDir = tmp;
  eq('目录不匹配首轮标 failed', mismatchTurn.status, 'failed');
  ok('目录不匹配报错明确', /不在当前工作目录/.test(mismatchTurn.error || ''));
}

section('3. 会话级超时与 PATCH /api/sessions/:id');
{
  eq('低于 1 分钟的超时返回 400', (await call('PATCH', `/api/sessions/${sCodex.id}`, { timeout_ms: 5000 })).status, 400);
  const p1 = await call('PATCH', `/api/sessions/${sCodex.id}`, { timeout_ms: 2 * 3600000 });
  eq('PATCH 更新超时返回 200', p1.status, 200);
  eq('更新后 timeout_ms=7200000', p1.body.session.timeout_ms, 2 * 3600000);
  eq('PATCH 恢复默认 NULL', (await call('PATCH', `/api/sessions/${sCodex.id}`, { timeout_ms: null })).body.session.timeout_ms, null);

  nextDelayMs = 200;
  const ocRun = runner.start({ sessionId: sOc.id, text: '长训练' });
  await delay(40);
  const st = await call('GET', `/api/sessions/${sOc.id}`);
  eq('GET session state 返回 200', st.status, 200);
  ok('运行中含 last_event_at', Boolean(st.body.last_event_at));
  eq('effective_timeout_ms=0', st.body.effective_timeout_ms, 0);
  eq('timeout_ms=0 超过默认 120ms 仍成功完成', (await ocRun.done).status, 'completed');

  nextDelayMs = 300;
  const codexTimeout = await runner.start({ sessionId: sCodex.id, text: '超时测试' }).done;
  eq('timeout_ms=NULL 走默认 120ms 超时', codexTimeout.status, 'failed');
  ok('超时报错文案正确', /超时/.test(codexTimeout.error || ''));
  nextDelayMs = 10;
}

section('4. mode=relay 自由文本接力');
{
  const handoffUrl = `/api/tasks/${task.id}/handoffs`;
  eq('固定材料缺 previewId 仍返回 400', (await call('POST', handoffUrl, { targetSessionId: sCodex.id, role: 'review' })).status, 400);
  eq('relay 空内容返回 400', (await call('POST', handoffUrl, { mode: 'relay', targetSessionId: sOc.id, text: '   ' })).status, 400);

  sentPrompts.length = 0;
  const relayBody = { mode: 'relay', targetSessionId: sOc.id, sourceSessionId: sCodex.id, sourceTurnId: 'turn_src_1', text: '请跑 Phase 4.3' };
  const r = await call('POST', handoffUrl, relayBody);
  eq('relay 返回 202', r.status, 202);
  eq('queued=true', r.body.queued, true);
  eq('refs.kind=relay', r.body.handoff.refs.kind, 'relay');
  eq('refs.sourceTurnId 保留', r.body.handoff.refs.sourceTurnId, 'turn_src_1');
  await delay(60);
  eq('发给目标会话的正文原样（raw）', sentPrompts[0]?.text, '请跑 Phase 4.3');

  const dup = await call('POST', handoffUrl, relayBody);
  eq('重复 relay 返回 200', dup.status, 200);
  eq('重复 relay queued=false', dup.body.queued, false);

  nextDelayMs = 200;
  const busyRun = runner.start({ sessionId: sOc.id, text: '占着' });
  const busyRes = await call('POST', handoffUrl, { mode: 'relay', targetSessionId: sOc.id, sourceTurnId: 'turn_src_2', text: '新指令' });
  eq('目标会话忙碌返回 409', busyRes.status, 409);
  await busyRun.done;
}

if (runner.close) await runner.close();
done(() => { cleanup(); rmDir(otherDir); });
