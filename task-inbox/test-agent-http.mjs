// test-agent-http.mjs —— 阶段 1A 的 HTTP 接口自测
//
// 用真 handler + 假 Adapter，不碰真 OpenCode，也不写真实数据目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

import { createCore } from './core.mjs';
import { createAgentRunner } from './agent.mjs';
import { createHandler, acquireDataLock } from './server.mjs';
import { requirementHash, authorizationSnapshot } from './verification.mjs';
import { sourceVersionHash } from './readonly-workspace.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-agent-http-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const core = createCore(tmp);
core.init();
const project = core.addProject('HTTP 测试项目', {
  dirs: [{ path: tmp, note: '测试目录', primary: true }]
});
core.updateProject(project.id, {
  default_agent: 'opencode',
  default_model: 'provider/model-http',
  verify_enabled: true,
  verify_dirs: [tmp],
  verify_model: 'fake/model'
});
const task = core.add({ title: 'HTTP 会话宿主', project: 'HTTP 测试项目' });
core.patch(task.id, { payload: { text: 'HTTP 原始需求' } });
core.setBrief(task.id, '## 目标\nHTTP 上下文验证');

// 假 Adapter：第一轮故意慢 150ms，好让「运行中再发」稳定撞到 409。
const seenTexts = [];
const fake = {
  kind: 'opencode',
  async available() { return true; },
  async ensureSession({ session }) {
    return {
      externalSessionId: session.external_session_id || 'ses_http_1',
      created: !session.external_session_id
    };
  },
  async runTurn({ text, session, onEvent }) {
    seenTexts.push(text);
    if (text.includes('AUTO_DIFF') && session?.working_directory) {
      const target = path.join(session.working_directory, 'base.txt');
      fs.appendFileSync(target, 'auto diff ' + Date.now() + '\n', 'utf8');
      onEvent({ type: 'tool_use', part: { tool: 'edit', state: { status: 'completed', input: { filePath: target } } } });
    }
    await new Promise((r) => setTimeout(r, 150));
    onEvent({ type: 'step_start', sessionID: 'ses_http_1', part: { messageID: 'msg_http_1' } });
    onEvent({ type: 'text', text: '收到', part: {} });
    onEvent({ type: 'step_finish', part: { reason: 'stop' } });
    return { externalRef: 'msg_http_1', resultText: '收到', exitCode: 0, finalReason: 'stop' };
  },
  async exportSession() {
    return {
      outcome: 'succeeded', status: 'idle', lastText: '收到', messageCount: 2,
      messages: [{ id: 'msg_http_1', type: 'assistant', text: '收到', completed: true }]
    };
  }
};

const runner = createAgentRunner({ core, dataDir: tmp, adapters: [fake], timeoutMs: 5000 });
const httpProject = core.getProject(project.id);
const httpAuth = authorizationSnapshot(httpProject);
const httpTask = core.getTask(task.id);
const httpVerification = core.ensureVerification({
  taskId: task.id,
  requirementHash: requirementHash(httpTask, httpProject, { filesDir: core.filesDir, imagesDir: core.imagesDir }),
  authorizationHash: httpAuth.hash,
  sourceHash: sourceVersionHash(httpAuth.dirs)
});
let verifyUnauthorized = false;
const verificationRequests = [];
const verifyQueue = {
  enqueue(id) {
    verificationRequests.push(id);
    if (verifyUnauthorized) {
      return { skipped: true, reason: '项目未开启查证授权，请先在项目设置中显式授权' };
    }
    return { skipped: false, verification: httpVerification, queued: true };
  }
};
const httpSummarizer = {
  async summarize(id) {
    return core.setTurnSummary(id, { state: 'done', summary: 'HTTP 摘要', model: 'fake' });
  }
};
const handler = createHandler(core, { runner, queue: null, verifyQueue, summarizer: httpSummarizer });
const server = http.createServer((req, res) => {
  handler(req, res).catch((e) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

async function call(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

console.log('\n=== 1. Agent 能力清单 ===');
{
  const r = await call('GET', '/api/agents');
  eq('GET /api/agents 200', r.status, 200);
  eq('注册了 OpenCode', r.data.agents?.map((a) => a.kind), ['opencode']);
  eq('OpenCode 可用', r.data.agents?.[0]?.available, true);
  ok('角色清单包含 dev', (r.data.roles || []).includes('dev'));
}

console.log('\n=== 2. 建会话：继承项目默认值 ===');
let sid = null;
{
  const r = await call('POST', '/api/tasks/' + task.id + '/sessions', {});
  eq('建会话 200', r.status, 200);
  eq('created=true', r.data.created, true);
  eq('继承 Agent', r.data.session.agent, 'opencode');
  eq('继承模型', r.data.session.model, 'provider/model-http');
  eq('继承主工作目录', r.data.session.working_directory, tmp);
  eq('默认角色 dev', r.data.session.role, 'dev');
  eq('外部 ID 先为空', r.data.session.external_session_id, null);
  sid = r.data.session.id;

  const again = await call('POST', '/api/tasks/' + task.id + '/sessions', {});
  eq('重复建返回已有', again.data.session.id, sid);
  eq('created=false', again.data.created, false);

  const list = await call('GET', '/api/tasks/' + task.id + '/sessions');
  eq('任务会话列表 1 条', list.data.sessions.length, 1);

  const bad = await call('POST', '/api/tasks/' + task.id + '/sessions', { agent: 'codex' });
  eq('未接入的 Agent 被拒', bad.status, 400);
  ok('错误说清未接入', /还没有接入|不可用/.test(bad.data.error || ''), bad.data.error);
}

console.log('\n=== 3. 发送 Turn：202 + 并发 409 ===');
{
  const r = await call('POST', '/api/sessions/' + sid + '/turns', { text: '只回复收到' });
  eq('发送 202', r.status, 202);
  eq('Turn 先落 queued/running', ['queued', 'running'].includes(r.data.turn.status) || r.data.turn.status === 'queued', true);

  const second = await call('POST', '/api/sessions/' + sid + '/turns', { text: '插队' });
  eq('同一会话并发 409', second.status, 409);

  const empty = await call('POST', '/api/sessions/' + sid + '/turns', { text: '   ' });
  eq('空消息 400', empty.status, 400);
}

console.log('\n=== 4. 轮询状态与核对 ===');
{
  await new Promise((r) => setTimeout(r, 300));
  const r = await call('GET', '/api/sessions/' + sid);
  eq('会话状态 idle', r.data.session.status, 'idle');
  eq('Turn 已记录', r.data.turns.length, 1);
  eq('Turn completed', r.data.turns[0].status, 'completed');
  eq('结果正文', r.data.turns[0].result_text, '收到');
  eq('外部 Session 已绑定', r.data.session.external_session_id, 'ses_http_1');
  ok('首轮 prompt 含任务标题', seenTexts[0]?.includes('HTTP 会话宿主'), seenTexts[0]?.slice(0, 160));
  ok('首轮 prompt 含原始需求', seenTexts[0]?.includes('HTTP 原始需求'));
  ok('首轮 prompt 含 brief', seenTexts[0]?.includes('HTTP 上下文验证'));
  ok('首轮 prompt 含用户原话', seenTexts[0]?.includes('只回复收到'));
  ok('首轮后 context_seeded_at 有值', !!r.data.session.context_seeded_at);

  const rec = await call('POST', '/api/sessions/' + sid + '/reconcile');
  eq('核对 200', rec.status, 200);
  eq('核对后仍 idle', rec.data.session.status, 'idle');

  const miss = await call('GET', '/api/sessions/nope');
  eq('不存在的会话 404', miss.status, 404);

  const noTurn = await call('POST', '/api/turns/nope/interrupt');
  eq('不存在的 Turn 404', noTurn.status, 404);
}

console.log('\n=== 4b. 第二轮不再重复带上下文 ===');
{
  const before = seenTexts.length;
  const r = await call('POST', '/api/sessions/' + sid + '/turns', { text: '第二轮只发这句' });
  eq('第二轮 202', r.status, 202);
  await new Promise((r2) => setTimeout(r2, 300));
  ok('第二轮 prompt 不带上下文', !seenTexts[before].includes('【Cabinet 任务上下文】'),
    seenTexts[before].slice(0, 160));
  eq('第二轮 prompt 是用户原话', seenTexts[before], '第二轮只发这句');
}

console.log('\n=== 5. 项目归档参数 ===');
{
  const spare = core.addProject('HTTP 归档项目');
  core.updateProject(spare.id, { archived_at: new Date().toISOString() });
  const withArch = await call('GET', '/api/projects?include_archived=1');
  ok('include_archived 带归档项目', withArch.data.projects.some((p) => p.archived_at));
  const without = await call('GET', '/api/projects');
  ok('默认列表不含归档项目', !without.data.projects.some((p) => p.id === spare.id));
}

console.log('\n=== 6. 运行中任务 / 会话的删除保护 ===');
{
  const host = core.add({ title: '删除保护任务', project: 'HTTP 测试项目' });
  const sess = core.createSession({
    taskId: host.id, role: 'dev', agent: 'opencode', workingDirectory: tmp
  });
  const turn = core.startTurn(sess.id, '运行中');
  core.markTurnRunning(turn.id, {
    externalRef: 'msg_guard', eventsFile: 'sessions/' + turn.id + '.jsonl'
  });

  const delTask = await call('DELETE', '/api/tasks/' + host.id);
  eq('运行中任务删除 409', delTask.status, 409);

  const delSess = await call('DELETE', '/api/sessions/' + sess.id);
  eq('运行中会话删除 409', delSess.status, 409);

  core.finishTurn(turn.id, { status: 'interrupted', error: '测试' });
  const okSess = await call('DELETE', '/api/sessions/' + sess.id);
  eq('结束后会话删除 200', okSess.status, 200);
  const gone = await call('GET', '/api/sessions/' + sess.id);
  eq('会话已不存在', gone.status, 404);
  const okTask = await call('DELETE', '/api/tasks/' + host.id);
  eq('结束后任务删除 200', okTask.status, 200);
}

console.log('\n=== 6b. 需求查证接口 ===');
{
  const legacy = core.add({ title: '旧任务自动查证', project: project.name });
  core.conn().run('UPDATE tasks SET project_id = NULL WHERE id = ?', [legacy.id]);
  const enabled = await call('PATCH', '/api/tasks/' + legacy.id, { verify_auto: true });
  eq('没有项目 ID 的旧任务可以打开查证', enabled.status, 200);
  ok('按项目名找到授权并自动入队', verificationRequests.includes(legacy.id));

  const r = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/verify', { force: true });
  eq('POST verify 202', r.status, 202);
  eq('返回 queued', r.data.queued, true);
  eq('返回 pending 记录', r.data.verification.state, 'pending');

  const one = await call('GET', '/api/tasks/' + encodeURIComponent(task.id));
  eq('单条任务带查证', one.data.verification.id, httpVerification.id);

  const list = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/verifications');
  eq('查证列表 200', list.status, 200);
  eq('列表含当前记录', list.data.verifications[0].id, httpVerification.id);

  verifyUnauthorized = true;
  const denied = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/verify', { force: true });
  eq('未授权手动查证 403', denied.status, 403);
  ok('错误说清授权', /未开启查证授权/.test(denied.data.error), denied.data.error);
  verifyUnauthorized = false;

  // 用户决定接口：模型的问题不能自己改 dev_ready，只有这里能。
  core.finishVerification(httpVerification.id, {
    state: 'done',
    findings: { facts: [], suggestions: [],
      questions: [{ question: 'A 还是 B？', options: ['A', 'B'], impact: '时效' }],
      unverified: [] },
    model: 'fake'
  });
  eq('有未决问题标阻塞', core.getTask(task.id).verify_blocked, true);
  const decision = await call('POST', '/api/verifications/' + encodeURIComponent(httpVerification.id) + '/decision',
    { decision: 'blocked', note: '需要先确认' });
  eq('决定接口 200', decision.status, 200);
  eq('转待澄清 dev_ready=0', decision.data.task.dev_ready, false);
  eq('决定已记录', decision.data.verification.user_decision, 'blocked');
}

console.log('\n=== 6c. 证据与版本化共识 ===');
{
  const arts = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/artifacts');
  eq('证据列表 200', arts.status, 200);
  ok('Turn 自动登记事件证据', (arts.data.artifacts || []).some((a) => a.kind === 'events' && a.source_kind === 'turn'));
  const a = (arts.data.artifacts || []).find((x) => x.kind === 'events');
  ok('证据有 hash/大小', !!a && /^[0-9a-f]{64}$/.test(a.sha256) && a.bytes > 0);
  const content = await fetch(base + '/api/artifacts/' + encodeURIComponent(a.id));
  eq('证据内容可读取', content.status, 200);
  ok('证据内容非空', (await content.text()).length > 0);

  const c1 = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '目标：验证共识', structured: { goals: ['A'] }, expectedVersion: 0
  });
  eq('共识 v1 创建', c1.status, 200);
  eq('共识版本 1', c1.data.context.version, 1);
  const conflict = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '旧窗口覆盖', expectedVersion: 0
  });
  eq('旧版本写入 409', conflict.status, 409);
  const c2 = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '目标：验证共识 v2', expectedVersion: 1
  });
  eq('共识 v2 追加', c2.data.context.version, 2);
  const got = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/context');
  eq('读取最新共识', got.data.context.version, 2);
  eq('历史保留 v1', got.data.versions.find((x) => x.version === 1)?.body, '目标：验证共识');
}

console.log('\n=== 6c1. 能力登记与角色 Prompt 版本 ===');
{
  const caps = await call('GET', '/api/capabilities');
  eq('能力清单 200', caps.status, 200);
  ok('登记了 OpenCode 能力', (caps.data.capabilities || []).some((x) => x.adapter === 'opencode'));
  const roles = await call('GET', '/api/roles');
  eq('角色 Prompt 200', roles.status, 200);
  const dev1 = (roles.data.roles || []).filter((x) => x.role === 'dev').sort((a,b) => b.version - a.version)[0];
  eq('dev 默认 v1', dev1.version, 1);
  const saved = await call('POST', '/api/roles/dev', { prompt: '开发 v2：只做已确认范围' });
  eq('角色 Prompt 保存 200', saved.status, 200);
  eq('角色 Prompt 版本 +1', saved.data.prompt.version, 2);
  const roles2 = await call('GET', '/api/roles');
  const dev2 = (roles2.data.roles || []).filter((x) => x.role === 'dev').sort((a,b) => b.version - a.version)[0];
  eq('最新角色 Prompt 是 v2', dev2.version, 2);
  eq('旧版本仍保留', (roles2.data.roles || []).some((x) => x.role === 'dev' && x.version === 1), true);
}

console.log('\n=== 6c2. 角色材料与协作动态 ===');
{
  const made = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/materials', { role: 'review' });
  eq('材料预览 200', made.status, 200);
  ok('材料带审阅职责', String(made.data.preview.body).includes('审阅职责'));
  ok('材料有 hash', /^[0-9a-f]{64}$/.test(made.data.preview.hash));
  const got = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/materials?role=review');
  eq('材料可回查', got.data.preview.hash, made.data.preview.hash);
  const devMat = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/materials', { role: 'dev' });
  eq('材料使用最新角色 Prompt 版本', devMat.data.preview.refs.role_prompt_version, 2);
  ok('材料正文使用 v2 Prompt', String(devMat.data.preview.body).includes('开发 v2'));
  const tl = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/timeline');
  eq('动态 200', tl.status, 200);
  ok('动态包含材料', (tl.data.items || []).some((x) => x.kind === 'material'));
  const intents = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/intents');
  eq('意图列表 200', intents.status, 200);
  ok('意图列表是数组', Array.isArray(intents.data.intents));
}

console.log('\n=== 6c3. 固定材料交接 ===');
{
  const review = core.createSession({
    taskId: task.id, role: 'review', agent: 'opencode', workingDirectory: tmp,
    model: 'provider/model-http'
  });
  const missing = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs', {
    role: 'review', targetSessionId: review.id
  });
  eq('缺预览不能发送', missing.status, 400);
  ok('错误要求先预览', /预览/.test(missing.data.error), missing.data.error);
  const prepared = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/materials', { role: 'review' });
  const made = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs', {
    role: 'review', targetSessionId: review.id, previewId: prepared.data.preview.id
  });
  eq('交接 202', made.status, 202);
  eq('交接正文与预览一致', made.data.handoff.body, prepared.data.preview.body);
  ok('交接固定材料 hash', /^[0-9a-f]{64}$/.test(made.data.handoff.material_hash));
  eq('交接状态 sending 或已落终态', ['sending', 'delivered', 'completed'].includes(made.data.handoff.status), true);
  await new Promise((r) => setTimeout(r, 400));
  const list = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
  const h = (list.data.handoffs || [])[0];
  eq('交接送达', h.status, 'delivered');
  ok('交接有回执', String(h.receipt).includes('turn_'));
  const again = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs', {
    role: 'review', targetSessionId: review.id, previewId: prepared.data.preview.id
  });
  eq('重复点击不重复创建', again.data.handoff.id, h.id);
  eq('重复点击不再次排队', again.data.queued, false);

  // 发送必须绑定用户实际预览过的材料；依据变了就要重新预览。
  const reviewed = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/materials', { role: 'review' });
  core.setBrief(task.id, core.getTask(task.id).brief + '\n\n新增约束：必须保留旧行为');
  const drifted = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs', {
    role: 'review', targetSessionId: review.id, previewId: reviewed.data.preview.id
  });
  eq('材料依据变化后旧预览不能再发', drifted.status, 409);
  ok('错误要求重新预览', /重新预览/.test(drifted.data.error), drifted.data.error);
  core.setBrief(task.id, core.getTask(task.id).brief.replace('\n\n新增约束：必须保留旧行为', ''));
}

console.log('\n=== 6c3b. 接收 Agent 不可用不得记 delivered ===');
{
  const unavailable = core.createSession({
    taskId: task.id, role: 'review', agent: 'codex', workingDirectory: tmp
  });
  const preview = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/materials', { role: 'review' });
  const r = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs', {
    role: 'review', targetSessionId: unavailable.id, previewId: preview.data.preview.id
  });
  eq('不可用 Agent 发送失败', r.status, 400);
  eq('失败交接不是 delivered', r.data.handoff.status, 'failed');
  eq('失败交接没有送达时间', r.data.handoff.delivered_at, null);
  ok('错误说明 Agent 不可用', /Agent|不可用|adapter|支持/i.test(r.data.error), r.data.error);
}

console.log('\n=== 6c4. H4 交接重试边界 ===');
{
  const review = core.createSession({
    taskId: task.id, role: 'review', agent: 'opencode', workingDirectory: tmp
  });
  const pending = core.createHandoff({
    taskId: task.id, role: 'review', targetSessionId: review.id, targetAgent: 'opencode',
    materialHash: 'retry-hash', body: '固定重试材料', refs: {}, idempotencyKey: 'retry-key-1',
    status: 'created'
  });
  const retry = await call('POST', '/api/handoffs/' + encodeURIComponent(pending.id) + '/retry');
  eq('未发送 created 可重试 202', retry.status, 202);
  await new Promise((r) => setTimeout(r, 300));
  const afterRetry = core.getHandoff(pending.id);
  eq('重试后送达', afterRetry.status, 'delivered');
  ok('重试记录 Turn', !!afterRetry.turn_id);

  const unknown = core.createHandoff({
    taskId: task.id, role: 'review', targetSessionId: review.id, targetAgent: 'opencode',
    materialHash: 'unknown-hash', body: '未知材料', refs: {}, idempotencyKey: 'retry-key-2',
    status: 'sending'
  });
  core.updateHandoff(unknown.id, { status: 'unknown', error: '待核对' });
  const denied = await call('POST', '/api/handoffs/' + encodeURIComponent(unknown.id) + '/retry');
  eq('unknown 拒绝自动重发 409', denied.status, 409);

  const t = core.startTurn(review.id, '失败轮');
  core.markTurnRunning(t.id, { eventsFile: null });
  core.finishTurn(t.id, { status: 'failed', error: '失败' });
  const failedTurn = core.createHandoff({
    taskId: task.id, role: 'review', targetSessionId: review.id, targetAgent: 'opencode',
    materialHash: 'failed-turn-hash', body: '失败材料', refs: {}, idempotencyKey: 'retry-key-3',
    status: 'failed'
  });
  core.updateHandoff(failedTurn.id, { turnId: t.id });
  const denied2 = await call('POST', '/api/handoffs/' + encodeURIComponent(failedTurn.id) + '/retry');
  eq('带 Turn 的 failed 拒绝重发 409', denied2.status, 409);
}

console.log('\n=== 6c5. 决策卡确认回到原 Session ===');
{
  const target = core.createSession({
    taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp
  });
  const created = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/decisions', {
    question: '选 A 还是 B？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    evidence: { artifact_ids: [] }, recommendation: 'A',
    targetSessionId: target.id
  });
  eq('决策创建 200', created.status, 200);
  const dec = created.data.decision;
  eq('决策 pending', dec.status, 'pending');
  const other = core.createSession({
    taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp
  });
  const wrongTarget = await call('POST', '/api/decisions/' + encodeURIComponent(dec.id) + '/resolve', {
    optionId: 'a', targetSessionId: other.id
  });
  eq('确认不能改用新 Session', wrongTarget.status, 400);
  ok('拒绝原因说清原目标', /原目标 Session/.test(wrongTarget.data.error), wrongTarget.data.error);
  eq('被拒后决策仍未定', core.getDecision(dec.id).status, 'pending');
  const resolved = await call('POST', '/api/decisions/' + encodeURIComponent(dec.id) + '/resolve', {
    optionId: 'a', note: '按 A 做', targetSessionId: target.id
  });
  eq('确认决策 202', resolved.status, 202);
  eq('决策 resolved', resolved.data.decision.status, 'resolved');
  eq('关联固定 Handoff', !!resolved.data.handoff?.id, true);
  await new Promise((r) => setTimeout(r, 400));
  const h = core.getHandoff(resolved.data.handoff.id);
  eq('续办 Handoff 送达', h.status, 'delivered');
  const again = await call('POST', '/api/decisions/' + encodeURIComponent(dec.id) + '/resolve', {
    optionId: 'a', note: '重复点击'
  });
  eq('重复确认不重复 Handoff', again.data.handoff.id, h.id);
  eq('重复确认不再次排队', again.data.queued, false);
}

console.log('\n=== 6c5b. 续办启动失败保留同一决策 ===');
{
  const target = core.createSession({
    taskId: task.id, role: 'dev', agent: 'codex', workingDirectory: tmp
  });
  const created = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/decisions', {
    question: '失败后能否重试？',
    options: [{ id: 'a', label: '重试' }, { id: 'b', label: '放弃' }],
    targetSessionId: target.id
  });
  const dec = created.data.decision;
  const failed = await call('POST', '/api/decisions/' + encodeURIComponent(dec.id) + '/resolve', {
    optionId: 'a'
  });
  eq('不可用 Agent 返回 502', failed.status, 502);
  ok('错误说明已记录待发送', /待发送/.test(failed.data.error), failed.data.error);
  eq('决策仍已确认', failed.data.decision.status, 'resolved');
  eq('待发送记录仍在', failed.data.handoff.status, 'created');
  eq('待发送记录绑定原目标', failed.data.handoff.target_session_id, target.id);
  ok('共识已记录决定', String(core.getTaskContext(task.id).body).includes('决策 ' + dec.id));
  const again = core.confirmDecision(dec.id, { optionId: 'a' });
  eq('同一决策可再次确认取回', again.handoff.id, failed.data.handoff.id);
}

console.log('\n=== 6c5c. 真实测试结果进入结案 ===');
{
  fs.mkdirSync(path.join(tmp, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'artifacts/http-test.diff'), 'diff --git a/x b/x\n', 'utf8');
  const makeTask = async (name) => {
    const t = core.add({ title: name, project: 'HTTP 测试项目' });
    core.saveTaskContext(t.id, { body: '目标：让测试结果可结案', expectedVersion: 0 });
    const diff = core.addArtifact({
      taskId: t.id, sourceKind: 'task', kind: 'diff',
      path: 'artifacts/http-test.diff', checkState: 'checked', meta: { source: 'test' }
    });
    return { t, diff };
  };

  const good = await makeTask('真实测试通过');
  const recorded = await call('POST', '/api/tasks/' + encodeURIComponent(good.t.id) + '/test-evidence', {
    command: 'node test.js', exitCode: 0, log: 'test passed\n',
    diffArtifactId: good.diff.id
  });
  eq('登记测试证据 200', recorded.status, 200);
  eq('测试证据绑定 Diff', recorded.data.artifact.meta.diff_id, good.diff.id);
  eq('测试证据保留退出码', recorded.data.artifact.meta.exitCode, 0);
  eq('测试证据种类是 test', recorded.data.artifact.kind, 'test');
  await call('POST', '/api/tasks/' + encodeURIComponent(good.t.id) + '/review-policies', {
    acceptance: '真实测试通过', autoClose: true, maxRounds: 2
  });
  const goodReview = await call('POST', '/api/tasks/' + encodeURIComponent(good.t.id) + '/review/start', {});
  const covered = await call('POST', '/api/reviews/' + goodReview.data.review.id + '/acceptance', {
    itemId: 'a1', mode: 'evidence', artifactId: recorded.data.artifact.id
  });
  eq('真实通过结果和验收项齐全可自主结案', covered.data.review.status, 'closed');

  const bad = await makeTask('真实测试失败');
  const failed = await call('POST', '/api/tasks/' + encodeURIComponent(bad.t.id) + '/test-evidence', {
    command: 'node test.js', exitCode: 1, log: 'FAIL\n', diffArtifactId: bad.diff.id
  });
  eq('失败测试也能留证', failed.status, 200);
  await call('POST', '/api/tasks/' + encodeURIComponent(bad.t.id) + '/review-policies', {
    acceptance: '真实测试通过', autoClose: true, maxRounds: 2
  });
  const badReview = await call('POST', '/api/tasks/' + encodeURIComponent(bad.t.id) + '/review/start', {});
  eq('失败结果不能自主结案', badReview.data.review.status, 'waiting_decision');

  const noDiff = await call('POST', '/api/tasks/' + encodeURIComponent(bad.t.id) + '/test-evidence', {
    command: 'node test.js', exitCode: 0, log: 'ok', diffArtifactId: 'art_missing'
  });
  eq('没有可绑定 Diff 时拒绝', noDiff.status, 400);
}

console.log('\n=== 6c5d. 有效开发结果自动送固定审阅 ===');
{
  const repo = path.join(tmp, 'auto-review-repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'project-test.mjs'), 'console.log("configured-project-test");\n', 'utf8');
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'feat/test']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'auto@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Auto']);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'baseline']);

  const second = path.join(tmp, 'auto-review-repo-b');
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(second, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(second, 'other-test.mjs'), 'console.log("second-project-test");\n');
  execFileSync('git', ['-C', second, 'init', '-q', '-b', 'feat/test']);
  execFileSync('git', ['-C', second, 'add', '-A']);
  execFileSync('git', ['-C', second, '-c', 'user.email=auto@example.com', '-c', 'user.name=Auto', 'commit', '-qm', 'baseline']);
  const configured = await call('POST', '/api/projects', {
    name: 'HTTP 送审与项目测试', dirs: [{ path: path.dirname(repo), primary: true }], test_command: 'node unconfigured-command.mjs',
    test_targets: [{ workspace: repo, command: 'node project-test.mjs' }, { workspace: second, command: 'node other-test.mjs' }]
  });
  const t = core.add({ title: '自动送审任务', project_id: configured.data.id });
  core.saveTaskContext(t.id, { body: '目标：开发结果自动送审', expectedVersion: 0 });
  const dev = core.createSession({ taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: repo });
  const review = core.createSession({ taskId: t.id, role: 'review', agent: 'codex', workingDirectory: repo });
  const bad = await call('PATCH', '/api/tasks/' + encodeURIComponent(t.id), {
    auto_review_session_id: dev.id
  });
  eq('自动送审目标必须是 review', bad.status, 400);
  const openReview = core.createSession({ taskId: t.id, role: 'review', agent: 'opencode', workingDirectory: repo });
  const unsafe = await call('PATCH', '/api/tasks/' + encodeURIComponent(t.id), {
    auto_review_session_id: openReview.id
  });
  eq('普通 OpenCode review 不能作为自动送审目标', unsafe.status, 400);
  ok('错误说明需要只读沙箱', /只读沙箱/.test(unsafe.data.error), unsafe.data.error);
  const saved = await call('PATCH', '/api/tasks/' + encodeURIComponent(t.id), {
    auto_review_session_id: review.id
  });
  eq('保存自动送审目标', saved.data.auto_review_session_id, review.id);

  await call('POST', '/api/sessions/' + encodeURIComponent(dev.id) + '/turns', {
    text: 'AUTO_DIFF 请产生一个真实改动'
  });
  await new Promise((res) => setTimeout(res, 400));
  const [diff] = core.listArtifacts(t.id, { kind: 'diff' });
  const tested = await call('POST', '/api/tasks/' + t.id + '/run-tests', {
    diffArtifactId: diff.id, command: 'node unconfigured-command.mjs'
  });
  eq('运行已配置项目测试 200', tested.status, 200);
  eq('执行采用项目配置的命令', tested.data.artifact?.meta.command, 'node project-test.mjs');
  eq('执行结果登记为 Cabinet 证据', tested.data.artifact?.meta.test_origin, 'cabinet');
  eq('执行日志确实来自子进程', fs.readFileSync(core.artifactPath(tested.data.artifact.id), 'utf8').trim(),
    'configured-project-test');
  const secondTask = core.add({ title: '第二仓库任务', project_id: configured.data.id });
  core.saveTaskContext(secondTask.id, { body: '目标：第二仓库', expectedVersion: 0 });
  const secondDev = core.createSession({ taskId: secondTask.id, role: 'dev', agent: 'opencode', workingDirectory: second });
  await call('POST', '/api/sessions/' + encodeURIComponent(secondDev.id) + '/turns', { text: 'AUTO_DIFF 第二仓库真实改动' });
  await new Promise(res => setTimeout(res, 400));
  const [secondDiff] = core.listArtifacts(secondTask.id, { kind: 'diff' });
  const secondTest = await call('POST', '/api/tasks/' + secondTask.id + '/run-tests', { diffArtifactId: secondDiff.id });
  eq('第二仓库执行对应命令', secondTest.data.artifact?.meta.command, 'node other-test.mjs');
  eq('第二仓库实际日志对应', fs.readFileSync(core.artifactPath(secondTest.data.artifact.id), 'utf8').trim(), 'second-project-test');
  await call('PATCH', '/api/projects/' + configured.data.id, {
    test_targets: [{ workspace: repo, command: 'node project-test.mjs' }]
  });
  const missing = await call('POST', '/api/tasks/' + secondTask.id + '/run-tests', { diffArtifactId: secondDiff.id });
  eq('缺少第二仓库配置时不回退', missing.status, 400);
  ok('明确指出仓库未配置', /未配置该仓库/.test(missing.data.error));
  fs.appendFileSync(path.join(repo, 'base.txt'), 'changed after testing\n', 'utf8');
  const staleTest = await call('POST', '/api/tasks/' + t.id + '/run-tests', { diffArtifactId: diff.id });
  eq('当前工作区与 Diff 不同则拒绝测试', staleTest.status, 400);
}

console.log('\n=== 6c6. 受控审理 2A ===');
{
  fs.mkdirSync(path.join(tmp, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'artifacts/r.diff'), 'diff --git a/a b/a\n', 'utf8');
  fs.writeFileSync(path.join(tmp, 'artifacts/r.log'), 'test passed\n', 'utf8');
  const mk = async (autoClose) => {
    const t = core.add({ title: '审理任务 ' + autoClose, project: 'HTTP 测试项目', brief: 'A→B' });
    core.saveTaskContext(t.id, { body: '目标 A→B', expectedVersion: 0 });
    const diff = core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'diff', path: 'artifacts/r.diff', checkState: 'checked', meta: { source: 'test' } });
    core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'test', path: 'artifacts/r.log', checkState: 'checked', meta: { command: 'node test.js', exitCode: 0, diff_id: diff.id, diff_sha256: diff.sha256 } });
    await call('POST', '/api/tasks/' + encodeURIComponent(t.id) + '/review-policies', {
      acceptance: '测试通过且 diff 符合目标', autoClose, maxRounds: 2
    });
    return t;
  };
  const auto = await mk(true);
  const a = await call('POST', '/api/tasks/' + encodeURIComponent(auto.id) + '/review/start', {});
  const automatic = await call('POST', '/api/reviews/' + a.data.review.id + '/acceptance', {
    itemId: 'a1', mode: 'manual'
  });
  eq('自主审理 closed', automatic.data.review.status, 'closed');
  eq('自主审理 approved', automatic.data.review.decision, 'approved');

  const human = await mk(false);
  const h = await call('POST', '/api/tasks/' + encodeURIComponent(human.id) + '/review/start', {});
  eq('人工审理等待', h.data.review.status, 'waiting_decision');
  const openReviews = await call('GET', '/api/reviews/open');
  eq('全局入口能查到审理待确认', (openReviews.data.reviews || []).some((r) => r.id === h.data.review.id), true);
  await call('POST', '/api/reviews/' + h.data.review.id + '/acceptance', { itemId: 'a1', mode: 'manual' });
  const approved = await call('POST', '/api/reviews/' + encodeURIComponent(h.data.review.id) + '/decision', {
    decision: 'approve', note: '人工复核通过'
  });
  eq('人工通过后 closed', approved.data.review.status, 'closed');
  const list = await call('GET', '/api/tasks/' + encodeURIComponent(human.id) + '/reviews');
  eq('审理历史可查', list.data.cases[0].id, h.data.review.id);
}

console.log('\n=== 6c7. 2B 全局待决定与接管 ===');
{
  const pend = core.createDecision({
    taskId: task.id, question: '全局待决定问题？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    targetSessionId: sid
  });
  const open = await call('GET', '/api/decisions/open');
  eq('全局待决定 200', open.status, 200);
  ok('带任务标题', (open.data.items || []).some((x) => x.task_id === task.id && x.task_title));
  ok('包含新决策', (open.data.items || []).some((x) => x.source_ids?.includes(pend.id)));

  const paused = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/runtime', {
    state: 'paused', note: '测试暂停'
  });
  eq('暂停 200', paused.status, 200);
  eq('任务 paused', paused.data.task.runtime_state, 'paused');
  const send = await call('POST', '/api/sessions/' + encodeURIComponent(sid) + '/turns', { text: '暂停后发送' });
  eq('暂停后发送被拒', send.status, 400);
  ok('拒绝原因可读', /暂停/.test(send.data.error), send.data.error);
  const resumed = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/runtime', { state: 'active' });
  eq('恢复 200', resumed.data.task.runtime_state, 'active');

  const report = await call('POST', '/api/reviews/' + encodeURIComponent(
    core.listReviewCases(task.id)[0]?.id || 'nope'
  ) + '/report', { reported: true, note: '已上报', usage: { input_tokens: 3 } });
  // 该任务当前没有 review case 时返回 400，不应误判为成功；有则验证字段。
  if (report.status === 200) {
    eq('上报标记', report.data.review.reported, true);
    eq('用量记录', report.data.review.usage.input_tokens, 3);
  } else {
    ok('无审理案例时上报返回明确错误', report.status === 400);
  }
}

console.log('\n=== 6d. Turn 摘要接口 ===');
{
  const turn = core.listTurns(sid, 10).find((x) => x.status === 'completed');
  ok('测试前置：有已完成 Turn', !!turn);
  const r = await call('POST', '/api/turns/' + encodeURIComponent(turn.id) + '/summary', { force: true });
  eq('摘要接口 200', r.status, 200);
  eq('摘要状态 done', r.data.turn.summary_state, 'done');
  eq('摘要内容落库', r.data.turn.summary, 'HTTP 摘要');
}

console.log('\n=== 7. 同一数据目录单实例锁 ===');
{
  const lockDir = path.join(tmp, 'lockdir');
  const first = acquireDataLock(lockDir);
  let blocked = false;
  try { acquireDataLock(lockDir); } catch (e) { blocked = /已经有一个 Cabinet/.test(e.message); }
  ok('第二个实例被拒', blocked);
  first.release();
  const again = acquireDataLock(lockDir);
  ok('释放后能重新加锁', !!again.file);
  again.release();
}

console.log('\n=== 9. 角色默认模型 & 决策解耦 HTTP ===');
{
  const rp = core.addProject('P-角色默认', { dirs: [{ path: tmp, primary: true }] });
  const rt = core.add({ title: '角色默认任务', project: 'P-角色默认' });
  const s = await call('POST', '/api/settings', {
    role_defaults: { plan: { agent: 'opencode', model: 'magpie/auto/plan' } }
  });
  eq('保存角色默认 200', s.status, 200);
  eq('读回 plan 模型', s.data.role_defaults.plan.model, 'magpie/auto/plan');
  const sess = await call('POST', '/api/tasks/' + rt.id + '/sessions', {
    role: 'plan', agent: 'opencode', working_directory: tmp
  });
  eq('会话采用角色默认模型', sess.data.session?.model, 'magpie/auto/plan');

  // 首轮前手选新模型：直接改旧会话，不新建。
  const upd = await call('POST', '/api/tasks/' + rt.id + '/sessions', {
    role: 'plan', agent: 'opencode', working_directory: tmp, model: 'magpie/auto/plan2'
  });
  eq('未跑过首轮直接换模型', upd.data.session?.model, 'magpie/auto/plan2');
  eq('标记模型已更新', upd.data.model_updated, true);
  eq('没有新建会话', upd.data.created, false);

  // 跑过一轮后再换模型：旧上下文不能被污染，必须新开。
  await call('POST', '/api/sessions/' + encodeURIComponent(sess.data.session.id) + '/turns',
    { text: '跑一轮' });
  await new Promise((r) => setTimeout(r, 400));
  const fresh = await call('POST', '/api/tasks/' + rt.id + '/sessions', {
    role: 'plan', agent: 'opencode', working_directory: tmp, model: 'magpie/auto/plan3'
  });
  eq('跑过首轮换模型新开会话', fresh.data.created, true);
  ok('新旧会话不是同一条', fresh.data.session?.id !== sess.data.session.id);
  eq('新会话使用新模型', fresh.data.session?.model, 'magpie/auto/plan3');

  const np = await call('POST', '/api/projects', {
    name: 'P-新建即授权', dirs: [{ path: tmp, primary: true }], verify_enabled: true
  });
  eq('新建项目一次保存查证', np.data.verify_enabled, true);
  eq('查证目录=源目录', np.data.verify_dirs, [tmp]);
  ok('记录授权时间', !!np.data.verify_authorized_at);

  const dec = await call('POST', '/api/tasks/' + rt.id + '/decisions', {
    question: '没有会话时选哪个？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
  });
  eq('可以不带目标建决策', dec.data.decision?.target_session_id, null);
  const before = core.getTaskContext(rt.id)?.version || 0;
  const res = await call('POST', '/api/decisions/' + dec.data.decision.id + '/resolve', { optionId: 'a' });
  eq('只写共识确认 200', res.status, 200);
  eq('不生成交接', res.data.handoff, null);
  ok('共识推进', (core.getTaskContext(rt.id)?.version || 0) === before + 1);

  const dec2 = await call('POST', '/api/tasks/' + rt.id + '/decisions', {
    question: '投给规划会话？',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    targetSessionId: sess.data.session.id
  });
  const res2 = await call('POST', '/api/decisions/' + dec2.data.decision.id + '/resolve', { optionId: 'a' });
  eq('规划会话投递 202', res2.status, 202);
  const h = (await call('GET', '/api/tasks/' + rt.id + '/handoffs')).data.handoffs
    .find(x => x.id === res2.data.handoff.id);
  eq('交接角色跟随规划', h?.role, 'plan');
}

console.log('\n=== 8. 没有 runner 时给明确错误 ===');
{
  const noRunner = createHandler(core, { queue: null });
  const s2 = http.createServer((req, res) => noRunner(req, res).catch(() => {}));
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const b2 = 'http://127.0.0.1:' + s2.address().port;
  const res = await fetch(b2 + '/api/tasks/' + task.id + '/sessions');
  eq('Agent 未启用 400', res.status, 400);
  await new Promise((r) => s2.close(r));
}

await new Promise((r) => server.close(r));
await runner.close();
core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n────────────────────────');
console.log(`通过 ${pass} / 共 ${pass + fail}` + (fail ? `  失败 ${fail}` : '  全绿'));
process.exit(fail ? 1 : 0);
