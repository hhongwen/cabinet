// test-agent-http.mjs —— 阶段 1A 的 HTTP 接口自测
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createAgentRunner } from './agent.mjs';
import { createHandler, acquireDataLock } from './server.mjs';
import { requirementHash, authorizationSnapshot } from './verification.mjs';
import { sourceVersionHash } from './readonly-workspace.mjs';
import { createSuite, fakeAdapter, initGitRepo, openCore, runFakeTurn, startTestServer, writeFiles } from './test-helpers.mjs';

const { ok, eq, throws, section, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-agent-http-');
const project = core.addProject('HTTP 测试项目', { dirs: [{ path: tmp, note: '测试目录', primary: true }] });
core.updateProject(project.id, {
  default_agent: 'opencode', default_model: 'provider/model-http',
  verify_enabled: true, verify_dirs: [tmp], verify_model: 'fake/model'
});
const task = core.add({ title: 'HTTP 会话宿主', project: 'HTTP 测试项目' });
core.patch(task.id, { payload: { text: 'HTTP 原始需求' } });
core.setBrief(task.id, '## 目标\nHTTP 上下文验证');

const seenTexts = [];
const fake = fakeAdapter({
  kind: 'opencode',
  async ensureSession({ session }) {
    return { externalSessionId: session.external_session_id || 'ses_http_1', created: !session.external_session_id };
  },
  async runTurn({ text, session, onEvent }) {
    seenTexts.push(text);
    if (text.includes('AUTO_DIFF') && session?.working_directory) {
      const target = path.join(session.working_directory, 'base.txt');
      fs.appendFileSync(target, 'auto diff ' + Date.now() + '\n', 'utf8');
      onEvent({ type: 'tool_use', part: { tool: 'edit', state: { status: 'completed', input: { filePath: target } } } });
    }
    await delay(150);
    onEvent({ type: 'step_start', sessionID: 'ses_http_1', part: { messageID: 'msg_http_1' } });
    onEvent({ type: 'text', text: '收到', part: {} });
    onEvent({ type: 'step_finish', part: { reason: 'stop' } });
    return { externalRef: 'msg_http_1', resultText: '收到', exitCode: 0, finalReason: 'stop' };
  },
  async exportSession() {
    return { outcome: 'succeeded', status: 'idle', lastText: '收到', messageCount: 2, messages: [{ id: 'msg_http_1', type: 'assistant', text: '收到', completed: true }] };
  }
});

const runner = createAgentRunner({ core, dataDir: tmp, adapters: [fake], timeoutMs: 5000 });
const httpProject = core.getProject(project.id);
const httpAuth = authorizationSnapshot(httpProject);
const httpVerification = core.ensureVerification({
  taskId: task.id,
  requirementHash: requirementHash(core.getTask(task.id), httpProject, { filesDir: core.filesDir, imagesDir: core.imagesDir }),
  authorizationHash: httpAuth.hash,
  sourceHash: sourceVersionHash(httpAuth.dirs)
});
let verifyUnauthorized = false;
const verificationRequests = [];
const verifyQueue = {
  enqueue(id) {
    verificationRequests.push(id);
    return verifyUnauthorized
      ? { skipped: true, reason: '项目未开启查证授权，请先在项目设置中显式授权' }
      : { skipped: false, verification: httpVerification, queued: true };
  }
};
const httpSummarizer = { summarize: async (id) => core.setTurnSummary(id, { state: 'done', summary: 'HTTP 摘要', model: 'fake' }) };
const srv = await startTestServer(createHandler(core, { runner, queue: null, verifyQueue, summarizer: httpSummarizer }));
const { call, base } = srv;
const tPath = (id = task.id) => '/api/tasks/' + encodeURIComponent(id);

section('1. Agent 能力清单');
{
  const r = await call('GET', '/api/agents');
  eq('GET /api/agents 200', r.status, 200);
  eq('注册了 OpenCode', r.data.agents?.map(a => a.kind), ['opencode']);
  eq('OpenCode 可用', r.data.agents?.[0]?.available, true);
  ok('角色清单包含 dev', (r.data.roles || []).includes('dev'));
}

section('2. 建会话：继承项目默认值');
let sid = null;
{
  const r = await call('POST', tPath() + '/sessions', {});
  eq('建会话 200', r.status, 200);
  eq('created=true', r.data.created, true);
  eq('继承 Agent', r.data.session.agent, 'opencode');
  eq('继承模型', r.data.session.model, 'provider/model-http');
  eq('继承主工作目录', r.data.session.working_directory, tmp);
  eq('默认角色 dev', r.data.session.role, 'dev');
  eq('外部 ID 先为空', r.data.session.external_session_id, null);
  sid = r.data.session.id;

  const again = await call('POST', tPath() + '/sessions', {});
  eq('重复建返回已有', again.data.session.id, sid);
  eq('created=false', again.data.created, false);
  eq('任务会话列表 1 条', (await call('GET', tPath() + '/sessions')).data.sessions.length, 1);

  const bad = await call('POST', tPath() + '/sessions', { agent: 'codex' });
  eq('未接入的 Agent 被拒', bad.status, 400);
  ok('错误说清未接入', /还没有接入|不可用/.test(bad.data.error || ''), bad.data.error);
}

section('3-4b. 发送 Turn、并发 409、轮询核对与二轮上下文');
{
  const r = await call('POST', `/api/sessions/${sid}/turns`, { text: '只回复收到' });
  eq('发送 202', r.status, 202);
  eq('Turn 先落 queued/running', ['queued', 'running'].includes(r.data.turn.status), true);
  eq('同一会话并发 409', (await call('POST', `/api/sessions/${sid}/turns`, { text: '插队' })).status, 409);
  eq('空消息 400', (await call('POST', `/api/sessions/${sid}/turns`, { text: '   ' })).status, 400);

  await delay(300);
  const s = await call('GET', `/api/sessions/${sid}`);
  eq('会话状态 idle', s.data.session.status, 'idle');
  eq('Turn 已记录', s.data.turns.length, 1);
  eq('Turn completed', s.data.turns[0].status, 'completed');
  eq('结果正文', s.data.turns[0].result_text, '收到');
  eq('外部 Session 已绑定', s.data.session.external_session_id, 'ses_http_1');
  for (const [label, needle] of [
    ['首轮 prompt 含任务标题', 'HTTP 会话宿主'], ['首轮 prompt 含原始需求', 'HTTP 原始需求'],
    ['首轮 prompt 含 brief', 'HTTP 上下文验证'], ['首轮 prompt 含用户原话', '只回复收到']
  ]) ok(label, seenTexts[0]?.includes(needle));
  ok('首轮后 context_seeded_at 有值', !!s.data.session.context_seeded_at);

  const rec = await call('POST', `/api/sessions/${sid}/reconcile`);
  eq('核对 200', rec.status, 200);
  eq('核对后仍 idle', rec.data.session.status, 'idle');
  eq('不存在的会话 404', (await call('GET', '/api/sessions/nope')).status, 404);
  eq('不存在的 Turn 404', (await call('POST', '/api/turns/nope/interrupt')).status, 404);

  const before = seenTexts.length;
  eq('第二轮 202', (await call('POST', `/api/sessions/${sid}/turns`, { text: '第二轮只发这句' })).status, 202);
  await delay(300);
  ok('第二轮 prompt 不带上下文', !seenTexts[before].includes('【Cabinet 任务上下文】'));
  eq('第二轮 prompt 是用户原话', seenTexts[before], '第二轮只发这句');
}

section('5-6. 项目归档与运行中删除保护');
{
  const spare = core.addProject('HTTP 归档项目');
  core.updateProject(spare.id, { archived_at: new Date().toISOString() });
  ok('include_archived 带归档项目', (await call('GET', '/api/projects?include_archived=1')).data.projects.some(p => p.archived_at));
  ok('默认列表不含归档项目', !(await call('GET', '/api/projects')).data.projects.some(p => p.id === spare.id));

  const host = core.add({ title: '删除保护任务', project: 'HTTP 测试项目' });
  const sess = core.createSession({ taskId: host.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  const turn = core.startTurn(sess.id, '运行中');
  core.markTurnRunning(turn.id, { externalRef: 'msg_guard', eventsFile: `sessions/${turn.id}.jsonl` });
  eq('运行中任务删除 409', (await call('DELETE', tPath(host.id))).status, 409);
  eq('运行中会话删除 409', (await call('DELETE', `/api/sessions/${sess.id}`)).status, 409);
  core.finishTurn(turn.id, { status: 'interrupted', error: '测试' });
  eq('结束后会话删除 200', (await call('DELETE', `/api/sessions/${sess.id}`)).status, 200);
  eq('会话已不存在', (await call('GET', `/api/sessions/${sess.id}`)).status, 404);
  eq('结束后任务删除 200', (await call('DELETE', tPath(host.id))).status, 200);
}

section('6b. 需求查证接口');
{
  const legacy = core.add({ title: '旧任务自动查证', project: project.name });
  core.conn().run('UPDATE tasks SET project_id = NULL WHERE id = ?', [legacy.id]);
  eq('没有项目 ID 的旧任务可以打开查证', (await call('PATCH', tPath(legacy.id), { verify_auto: true })).status, 200);
  ok('按项目名找到授权并自动入队', verificationRequests.includes(legacy.id));

  const r = await call('POST', tPath() + '/verify', { force: true });
  eq('POST verify 202', r.status, 202);
  eq('返回 queued', r.data.queued, true);
  eq('返回 pending 记录', r.data.verification.state, 'pending');
  eq('单条任务带查证', (await call('GET', tPath())).data.verification.id, httpVerification.id);
  const list = await call('GET', tPath() + '/verifications');
  eq('查证列表 200', list.status, 200);
  eq('列表含当前记录', list.data.verifications[0].id, httpVerification.id);

  verifyUnauthorized = true;
  const denied = await call('POST', tPath() + '/verify', { force: true });
  eq('未授权手动查证 403', denied.status, 403);
  ok('错误说清授权', /未开启查证授权/.test(denied.data.error), denied.data.error);
  verifyUnauthorized = false;

  core.finishVerification(httpVerification.id, {
    state: 'done', findings: { facts: [], suggestions: [], questions: [{ question: 'A 还是 B？', options: ['A', 'B'], impact: '时效' }], unverified: [] }, model: 'fake'
  });
  eq('有未决问题标阻塞', core.getTask(task.id).verify_blocked, true);
  const decision = await call('POST', `/api/verifications/${encodeURIComponent(httpVerification.id)}/decision`, { decision: 'blocked', note: '需要先确认' });
  eq('决定接口 200', decision.status, 200);
  eq('转待澄清 dev_ready=0', decision.data.task.dev_ready, false);
  eq('决定已记录', decision.data.verification.user_decision, 'blocked');
}

section('6c-6c2. 证据、共识、能力、角色 Prompt 与材料');
{
  const arts = await call('GET', tPath() + '/artifacts');
  eq('证据列表 200', arts.status, 200);
  ok('Turn 自动登记事件证据', (arts.data.artifacts || []).some(a => a.kind === 'events' && a.source_kind === 'turn'));
  const a = (arts.data.artifacts || []).find(x => x.kind === 'events');
  ok('证据有 hash/大小', !!a && /^[0-9a-f]{64}$/.test(a.sha256) && a.bytes > 0);
  const content = await fetch(`${base}/api/artifacts/${encodeURIComponent(a.id)}`);
  eq('证据内容可读取', content.status, 200);
  ok('证据内容非空', (await content.text()).length > 0);

  const c1 = await call('POST', tPath() + '/context', { body: '目标：验证共识', structured: { goals: ['A'] }, expectedVersion: 0 });
  eq('共识 v1 创建', c1.status, 200);
  eq('共识版本 1', c1.data.context.version, 1);
  eq('旧版本写入 409', (await call('POST', tPath() + '/context', { body: '旧窗口覆盖', expectedVersion: 0 })).status, 409);
  const c2 = await call('POST', tPath() + '/context', { body: '目标：验证共识 v2', expectedVersion: 1 });
  eq('共识 v2 追加', c2.data.context.version, 2);
  const got = await call('GET', tPath() + '/context');
  eq('读取最新共识', got.data.context.version, 2);
  eq('历史保留 v1', got.data.versions.find(x => x.version === 1)?.body, '目标：验证共识');

  const caps = await call('GET', '/api/capabilities');
  eq('能力清单 200', caps.status, 200);
  ok('登记了 OpenCode 能力', (caps.data.capabilities || []).some(x => x.adapter === 'opencode'));
  const roles = await call('GET', '/api/roles');
  eq('角色 Prompt 200', roles.status, 200);
  const latestDev = (rs) => (rs || []).filter(x => x.role === 'dev').sort((x, y) => y.version - x.version)[0];
  eq('dev 默认 v1', latestDev(roles.data.roles).version, 1);
  const saved = await call('POST', '/api/roles/dev', { prompt: '开发 v2：只做已确认范围' });
  eq('角色 Prompt 保存 200', saved.status, 200);
  eq('角色 Prompt 版本 +1', saved.data.prompt.version, 2);
  const roles2 = await call('GET', '/api/roles');
  eq('最新角色 Prompt 是 v2', latestDev(roles2.data.roles).version, 2);
  eq('旧版本仍保留', (roles2.data.roles || []).some(x => x.role === 'dev' && x.version === 1), true);

  const made = await call('POST', tPath() + '/materials', { role: 'review' });
  eq('材料预览 200', made.status, 200);
  ok('材料带审阅职责', String(made.data.preview.body).includes('审阅职责'));
  ok('材料有 hash', /^[0-9a-f]{64}$/.test(made.data.preview.hash));
  eq('材料可回查', (await call('GET', tPath() + '/materials?role=review')).data.preview.hash, made.data.preview.hash);
  const devMat = await call('POST', tPath() + '/materials', { role: 'dev' });
  eq('材料使用最新角色 Prompt 版本', devMat.data.preview.refs.role_prompt_version, 2);
  ok('材料正文使用 v2 Prompt', String(devMat.data.preview.body).includes('开发 v2'));
  const tl = await call('GET', tPath() + '/timeline');
  eq('动态 200', tl.status, 200);
  ok('动态包含材料', (tl.data.items || []).some(x => x.kind === 'material'));
  const intents = await call('GET', tPath() + '/intents');
  eq('意图列表 200', intents.status, 200);
  ok('意图列表是数组', Array.isArray(intents.data.intents));
}

section('6c3-6c4. 固定材料交接与重试边界');
{
  const review = core.createSession({ taskId: task.id, role: 'review', agent: 'opencode', workingDirectory: tmp, model: 'provider/model-http' });
  const missing = await call('POST', tPath() + '/handoffs', { role: 'review', targetSessionId: review.id });
  eq('缺预览不能发送', missing.status, 400);
  ok('错误要求先预览', /预览/.test(missing.data.error), missing.data.error);

  const prepared = await call('POST', tPath() + '/materials', { role: 'review' });
  const made = await call('POST', tPath() + '/handoffs', { role: 'review', targetSessionId: review.id, previewId: prepared.data.preview.id });
  eq('交接 202', made.status, 202);
  eq('交接正文与预览一致', made.data.handoff.body, prepared.data.preview.body);
  ok('交接固定材料 hash', /^[0-9a-f]{64}$/.test(made.data.handoff.material_hash));
  eq('交接状态 sending 或已落终态', ['sending', 'delivered', 'completed'].includes(made.data.handoff.status), true);
  await delay(400);
  const h = ((await call('GET', tPath() + '/handoffs')).data.handoffs || [])[0];
  eq('交接送达', h.status, 'delivered');
  ok('交接有回执', String(h.receipt).includes('turn_'));
  const again = await call('POST', tPath() + '/handoffs', { role: 'review', targetSessionId: review.id, previewId: prepared.data.preview.id });
  eq('重复点击不重复创建', again.data.handoff.id, h.id);
  eq('重复点击不再次排队', again.data.queued, false);

  const reviewed = await call('POST', tPath() + '/materials', { role: 'review' });
  core.setBrief(task.id, core.getTask(task.id).brief + '\n\n新增约束：必须保留旧行为');
  const drifted = await call('POST', tPath() + '/handoffs', { role: 'review', targetSessionId: review.id, previewId: reviewed.data.preview.id });
  eq('材料依据变化后旧预览不能再发', drifted.status, 409);
  ok('错误要求重新预览', /重新预览/.test(drifted.data.error), drifted.data.error);
  core.setBrief(task.id, core.getTask(task.id).brief.replace('\n\n新增约束：必须保留旧行为', ''));

  const unavailable = core.createSession({ taskId: task.id, role: 'review', agent: 'codex', workingDirectory: tmp });
  const prev2 = await call('POST', tPath() + '/materials', { role: 'review' });
  const badAgent = await call('POST', tPath() + '/handoffs', { role: 'review', targetSessionId: unavailable.id, previewId: prev2.data.preview.id });
  eq('不可用 Agent 发送失败', badAgent.status, 400);
  eq('失败交接不是 delivered', badAgent.data.handoff.status, 'failed');
  eq('失败交接没有送达时间', badAgent.data.handoff.delivered_at, null);
  ok('错误说明 Agent 不可用', /Agent|不可用|adapter|支持/i.test(badAgent.data.error));

  const rSess = core.createSession({ taskId: task.id, role: 'review', agent: 'opencode', workingDirectory: tmp });
  const pending = core.createHandoff({ taskId: task.id, role: 'review', targetSessionId: rSess.id, targetAgent: 'opencode', materialHash: 'retry-hash', body: '固定重试材料', refs: {}, idempotencyKey: 'retry-key-1', status: 'created' });
  eq('未发送 created 可重试 202', (await call('POST', `/api/handoffs/${encodeURIComponent(pending.id)}/retry`)).status, 202);
  await delay(300);
  const afterRetry = core.getHandoff(pending.id);
  eq('重试后送达', afterRetry.status, 'delivered');
  ok('重试记录 Turn', !!afterRetry.turn_id);

  const unknown = core.createHandoff({ taskId: task.id, role: 'review', targetSessionId: rSess.id, targetAgent: 'opencode', materialHash: 'unknown-hash', body: '未知材料', refs: {}, idempotencyKey: 'retry-key-2', status: 'sending' });
  core.updateHandoff(unknown.id, { status: 'unknown', error: '待核对' });
  eq('unknown 拒绝自动重发 409', (await call('POST', `/api/handoffs/${encodeURIComponent(unknown.id)}/retry`)).status, 409);

  const ft = runFakeTurn(core, rSess.id, '失败轮', { status: 'failed', error: '失败' });
  const failedTurn = core.createHandoff({ taskId: task.id, role: 'review', targetSessionId: rSess.id, targetAgent: 'opencode', materialHash: 'failed-turn-hash', body: '失败材料', refs: {}, idempotencyKey: 'retry-key-3', status: 'failed' });
  core.updateHandoff(failedTurn.id, { turnId: ft.id });
  eq('带 Turn 的 failed 拒绝重发 409', (await call('POST', `/api/handoffs/${encodeURIComponent(failedTurn.id)}/retry`)).status, 409);
}

section('6c5-6c5b. 决策卡确认与失败保留');
{
  const target = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  const created = await call('POST', tPath() + '/decisions', {
    question: '选 A 还是 B？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    evidence: { artifact_ids: [] }, recommendation: 'A', targetSessionId: target.id
  });
  eq('决策创建 200', created.status, 200);
  const dec = created.data.decision;
  eq('决策 pending', dec.status, 'pending');
  const other = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  const wrong = await call('POST', `/api/decisions/${encodeURIComponent(dec.id)}/resolve`, { optionId: 'a', targetSessionId: other.id });
  eq('确认不能改用新 Session', wrong.status, 400);
  ok('拒绝原因说清原目标', /原目标 Session/.test(wrong.data.error));
  eq('被拒后决策仍未定', core.getDecision(dec.id).status, 'pending');

  const resolved = await call('POST', `/api/decisions/${encodeURIComponent(dec.id)}/resolve`, { optionId: 'a', note: '按 A 做', targetSessionId: target.id });
  eq('确认决策 202', resolved.status, 202);
  eq('决策 resolved', resolved.data.decision.status, 'resolved');
  eq('关联固定 Handoff', !!resolved.data.handoff?.id, true);
  await delay(400);
  const h = core.getHandoff(resolved.data.handoff.id);
  eq('续办 Handoff 送达', h.status, 'delivered');
  const again = await call('POST', `/api/decisions/${encodeURIComponent(dec.id)}/resolve`, { optionId: 'a', note: '重复点击' });
  eq('重复确认不重复 Handoff', again.data.handoff.id, h.id);
  eq('重复确认不再次排队', again.data.queued, false);

  const codexTarget = core.createSession({ taskId: task.id, role: 'dev', agent: 'codex', workingDirectory: tmp });
  const dec2 = (await call('POST', tPath() + '/decisions', {
    question: '失败后能否重试？', options: [{ id: 'a', label: '重试' }, { id: 'b', label: '放弃' }], targetSessionId: codexTarget.id
  })).data.decision;
  const failed = await call('POST', `/api/decisions/${encodeURIComponent(dec2.id)}/resolve`, { optionId: 'a' });
  eq('不可用 Agent 返回 502', failed.status, 502);
  ok('错误说明已记录待发送', /待发送/.test(failed.data.error));
  eq('决策仍已确认', failed.data.decision.status, 'resolved');
  eq('待发送记录仍在', failed.data.handoff.status, 'created');
  eq('待发送记录绑定原目标', failed.data.handoff.target_session_id, codexTarget.id);
  ok('共识已记录决定', String(core.getTaskContext(task.id).body).includes('决策 ' + dec2.id));
  eq('同一决策可再次确认取回', core.confirmDecision(dec2.id, { optionId: 'a' }).handoff.id, failed.data.handoff.id);
}

section('6c5c-6c5d. 测试证据结案与项目测试执行');
{
  writeFiles(tmp, { 'artifacts/http-test.diff': 'diff --git a/x b/x\n' });
  const makeTask = (name) => {
    const t = core.add({ title: name, project: 'HTTP 测试项目' });
    core.saveTaskContext(t.id, { body: '目标：让测试结果可结案', expectedVersion: 0 });
    const diff = core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'diff', path: 'artifacts/http-test.diff', checkState: 'checked', meta: { source: 'test' } });
    return { t, diff };
  };
  const good = makeTask('真实测试通过');
  const rec = await call('POST', tPath(good.t.id) + '/test-evidence', { command: 'node test.js', exitCode: 0, log: 'test passed\n', diffArtifactId: good.diff.id });
  eq('登记测试证据 200', rec.status, 200);
  eq('测试证据绑定 Diff', rec.data.artifact.meta.diff_id, good.diff.id);
  eq('测试证据保留退出码', rec.data.artifact.meta.exitCode, 0);
  eq('测试证据种类是 test', rec.data.artifact.kind, 'test');
  await call('POST', tPath(good.t.id) + '/review-policies', { acceptance: '真实测试通过', autoClose: true, maxRounds: 2 });
  const goodReview = await call('POST', tPath(good.t.id) + '/review/start', {});
  const covered = await call('POST', `/api/reviews/${goodReview.data.review.id}/acceptance`, { itemId: 'a1', mode: 'evidence', artifactId: rec.data.artifact.id });
  eq('真实通过结果和验收项齐全可自主结案', covered.data.review.status, 'closed');

  const bad = makeTask('真实测试失败');
  eq('失败测试也能留证', (await call('POST', tPath(bad.t.id) + '/test-evidence', { command: 'node test.js', exitCode: 1, log: 'FAIL\n', diffArtifactId: bad.diff.id })).status, 200);
  await call('POST', tPath(bad.t.id) + '/review-policies', { acceptance: '真实测试通过', autoClose: true, maxRounds: 2 });
  eq('失败结果不能自主结案', (await call('POST', tPath(bad.t.id) + '/review/start', {})).data.review.status, 'waiting_decision');
  eq('没有可绑定 Diff 时拒绝', (await call('POST', tPath(bad.t.id) + '/test-evidence', { command: 'node test.js', exitCode: 0, log: 'ok', diffArtifactId: 'art_missing' })).status, 400);

  const repo = initGitRepo(path.join(tmp, 'auto-review-repo'), { 'base.txt': 'base\n', 'project-test.mjs': 'console.log("configured-project-test");\n' }, 'baseline');
  repo.git('checkout', '-B', 'feat/test');
  const second = initGitRepo(path.join(tmp, 'auto-review-repo-b'), { 'base.txt': 'base\n', 'other-test.mjs': 'console.log("second-project-test");\n' }, 'baseline');
  second.git('checkout', '-B', 'feat/test');

  const configured = await call('POST', '/api/projects', {
    name: 'HTTP 送审与项目测试', dirs: [{ path: path.dirname(repo.dir), primary: true }], test_command: 'node unconfigured-command.mjs',
    test_targets: [{ workspace: repo.dir, command: 'node project-test.mjs' }, { workspace: second.dir, command: 'node other-test.mjs' }]
  });
  const t = core.add({ title: '自动送审任务', project_id: configured.data.id });
  core.saveTaskContext(t.id, { body: '目标：开发结果自动送审', expectedVersion: 0 });
  const dev = core.createSession({ taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: repo.dir });
  const review = core.createSession({ taskId: t.id, role: 'review', agent: 'codex', workingDirectory: repo.dir });
  eq('自动送审目标必须是 review', (await call('PATCH', tPath(t.id), { auto_review_session_id: dev.id })).status, 400);
  const openReview = core.createSession({ taskId: t.id, role: 'review', agent: 'opencode', workingDirectory: repo.dir });
  const unsafe = await call('PATCH', tPath(t.id), { auto_review_session_id: openReview.id });
  eq('普通 OpenCode review 不能作为自动送审目标', unsafe.status, 400);
  ok('错误说明需要只读沙箱', /只读沙箱/.test(unsafe.data.error));
  eq('保存自动送审目标', (await call('PATCH', tPath(t.id), { auto_review_session_id: review.id })).data.auto_review_session_id, review.id);

  await call('POST', `/api/sessions/${encodeURIComponent(dev.id)}/turns`, { text: 'AUTO_DIFF 请产生一个真实改动' });
  await delay(400);
  const [diff] = core.listArtifacts(t.id, { kind: 'diff' });
  const tested = await call('POST', tPath(t.id) + '/run-tests', { diffArtifactId: diff.id, command: 'node unconfigured-command.mjs' });
  eq('运行已配置项目测试 200', tested.status, 200);
  eq('执行采用项目配置的命令', tested.data.artifact?.meta.command, 'node project-test.mjs');
  eq('执行结果登记为 Cabinet 证据', tested.data.artifact?.meta.test_origin, 'cabinet');
  eq('执行日志确实来自子进程', fs.readFileSync(core.artifactPath(tested.data.artifact.id), 'utf8').trim(), 'configured-project-test');

  const secondTask = core.add({ title: '第二仓库任务', project_id: configured.data.id });
  core.saveTaskContext(secondTask.id, { body: '目标：第二仓库', expectedVersion: 0 });
  const secondDev = core.createSession({ taskId: secondTask.id, role: 'dev', agent: 'opencode', workingDirectory: second.dir });
  await call('POST', `/api/sessions/${encodeURIComponent(secondDev.id)}/turns`, { text: 'AUTO_DIFF 第二仓库真实改动' });
  await delay(400);
  const [secondDiff] = core.listArtifacts(secondTask.id, { kind: 'diff' });
  const secondTest = await call('POST', tPath(secondTask.id) + '/run-tests', { diffArtifactId: secondDiff.id });
  eq('第二仓库执行对应命令', secondTest.data.artifact?.meta.command, 'node other-test.mjs');
  eq('第二仓库实际日志对应', fs.readFileSync(core.artifactPath(secondTest.data.artifact.id), 'utf8').trim(), 'second-project-test');
  await call('PATCH', `/api/projects/${configured.data.id}`, { test_targets: [{ workspace: repo.dir, command: 'node project-test.mjs' }] });
  const missing = await call('POST', tPath(secondTask.id) + '/run-tests', { diffArtifactId: secondDiff.id });
  eq('缺少第二仓库配置时不回退', missing.status, 400);
  ok('明确指出仓库未配置', /未配置该仓库/.test(missing.data.error));
  fs.appendFileSync(path.join(repo.dir, 'base.txt'), 'changed after testing\n', 'utf8');
  eq('当前工作区与 Diff 不同则拒绝测试', (await call('POST', tPath(t.id) + '/run-tests', { diffArtifactId: diff.id })).status, 400);
}

section('6c6-9. 受控审理、2B 接管、摘要、锁与角色默认');
{
  writeFiles(tmp, { 'artifacts/r.diff': 'diff --git a/a b/a\n', 'artifacts/r.log': 'test passed\n' });
  const mk = async (autoClose) => {
    const t = core.add({ title: '审理任务 ' + autoClose, project: 'HTTP 测试项目', brief: 'A→B' });
    core.saveTaskContext(t.id, { body: '目标 A→B', expectedVersion: 0 });
    const diff = core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'diff', path: 'artifacts/r.diff', checkState: 'checked', meta: { source: 'test' } });
    core.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'test', path: 'artifacts/r.log', checkState: 'checked', meta: { command: 'node test.js', exitCode: 0, diff_id: diff.id, diff_sha256: diff.sha256 } });
    await call('POST', tPath(t.id) + '/review-policies', { acceptance: '测试通过且 diff 符合目标', autoClose, maxRounds: 2 });
    return t;
  };
  const auto = await mk(true);
  const a = await call('POST', tPath(auto.id) + '/review/start', {});
  const automatic = await call('POST', `/api/reviews/${a.data.review.id}/acceptance`, { itemId: 'a1', mode: 'manual' });
  eq('自主审理 closed', automatic.data.review.status, 'closed');
  eq('自主审理 approved', automatic.data.review.decision, 'approved');

  const human = await mk(false);
  const h = await call('POST', tPath(human.id) + '/review/start', {});
  eq('人工审理等待', h.data.review.status, 'waiting_decision');
  eq('全局入口能查到审理待确认', ((await call('GET', '/api/reviews/open')).data.reviews || []).some(r => r.id === h.data.review.id), true);
  await call('POST', `/api/reviews/${h.data.review.id}/acceptance`, { itemId: 'a1', mode: 'manual' });
  eq('人工通过后 closed', (await call('POST', `/api/reviews/${encodeURIComponent(h.data.review.id)}/decision`, { decision: 'approve', note: '人工复核通过' })).data.review.status, 'closed');
  eq('审理历史可查', (await call('GET', tPath(human.id) + '/reviews')).data.cases[0].id, h.data.review.id);

  const pend = core.createDecision({ taskId: task.id, question: '全局待决定问题？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], targetSessionId: sid });
  const open = await call('GET', '/api/decisions/open');
  eq('全局待决定 200', open.status, 200);
  ok('带任务标题', (open.data.items || []).some(x => x.task_id === task.id && x.task_title));
  ok('包含新决策', (open.data.items || []).some(x => x.source_ids?.includes(pend.id)));

  const paused = await call('POST', tPath() + '/runtime', { state: 'paused', note: '测试暂停' });
  eq('暂停 200', paused.status, 200);
  eq('任务 paused', paused.data.task.runtime_state, 'paused');
  const send = await call('POST', `/api/sessions/${encodeURIComponent(sid)}/turns`, { text: '暂停后发送' });
  eq('暂停后发送被拒', send.status, 400);
  ok('拒绝原因可读', /暂停/.test(send.data.error));
  eq('恢复 200', (await call('POST', tPath() + '/runtime', { state: 'active' })).data.task.runtime_state, 'active');

  const rep = await call('POST', `/api/reviews/${encodeURIComponent(core.listReviewCases(task.id)[0]?.id || 'nope')}/report`, { reported: true, note: '已上报', usage: { input_tokens: 3 } });
  if (rep.status === 200) { eq('上报标记', rep.data.review.reported, true); eq('用量记录', rep.data.review.usage.input_tokens, 3); }
  else ok('无审理案例时上报返回明确错误', rep.status === 400);

  const turn = core.listTurns(sid, 10).find(x => x.status === 'completed');
  ok('测试前置：有已完成 Turn', !!turn);
  const sum = await call('POST', `/api/turns/${encodeURIComponent(turn.id)}/summary`, { force: true });
  eq('摘要接口 200', sum.status, 200);
  eq('摘要状态 done', sum.data.turn.summary_state, 'done');
  eq('摘要内容落库', sum.data.turn.summary, 'HTTP 摘要');

  const lockDir = path.join(tmp, 'lockdir');
  const first = acquireDataLock(lockDir);
  throws('第二个实例被拒', () => acquireDataLock(lockDir), /已经有一个 Cabinet/);
  first.release();
  const againLock = acquireDataLock(lockDir);
  ok('释放后能重新加锁', !!againLock.file);
  againLock.release();

  core.addProject('P-角色默认', { dirs: [{ path: tmp, primary: true }] });
  const rt = core.add({ title: '角色默认任务', project: 'P-角色默认' });
  const s = await call('POST', '/api/settings', { role_defaults: { plan: { agent: 'opencode', model: 'magpie/auto/plan' } } });
  eq('保存角色默认 200', s.status, 200);
  eq('读回 plan 模型', s.data.role_defaults.plan.model, 'magpie/auto/plan');
  const sess = await call('POST', tPath(rt.id) + '/sessions', { role: 'plan', agent: 'opencode', working_directory: tmp });
  eq('会话采用角色默认模型', sess.data.session?.model, 'magpie/auto/plan');
  const upd = await call('POST', tPath(rt.id) + '/sessions', { role: 'plan', agent: 'opencode', working_directory: tmp, model: 'magpie/auto/plan2' });
  eq('未跑过首轮直接换模型', upd.data.session?.model, 'magpie/auto/plan2');
  eq('标记模型已更新', upd.data.model_updated, true);
  eq('没有新建会话', upd.data.created, false);

  await call('POST', `/api/sessions/${encodeURIComponent(sess.data.session.id)}/turns`, { text: '跑一轮' });
  await delay(400);
  const fresh = await call('POST', tPath(rt.id) + '/sessions', { role: 'plan', agent: 'opencode', working_directory: tmp, model: 'magpie/auto/plan3' });
  eq('跑过首轮换模型新开会话', fresh.data.created, true);
  ok('新旧会话不是同一条', fresh.data.session?.id !== sess.data.session.id);
  eq('新会话使用新模型', fresh.data.session?.model, 'magpie/auto/plan3');

  const np = await call('POST', '/api/projects', { name: 'P-新建即授权', dirs: [{ path: tmp, primary: true }], verify_enabled: true });
  eq('新建项目一次保存查证', np.data.verify_enabled, true);
  eq('查证目录=源目录', np.data.verify_dirs, [tmp]);
  ok('记录授权时间', !!np.data.verify_authorized_at);

  const dec = await call('POST', tPath(rt.id) + '/decisions', { question: '没有会话时选哪个？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] });
  eq('可以不带目标建决策', dec.data.decision?.target_session_id, null);
  const beforeCtx = core.getTaskContext(rt.id)?.version || 0;
  const res = await call('POST', `/api/decisions/${dec.data.decision.id}/resolve`, { optionId: 'a' });
  eq('只写共识确认 200', res.status, 200);
  eq('不生成交接', res.data.handoff, null);
  ok('共识推进', (core.getTaskContext(rt.id)?.version || 0) === beforeCtx + 1);

  const dec2 = await call('POST', tPath(rt.id) + '/decisions', { question: '投给规划会话？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], targetSessionId: sess.data.session.id });
  const res2 = await call('POST', `/api/decisions/${dec2.data.decision.id}/resolve`, { optionId: 'a' });
  eq('规划会话投递 202', res2.status, 202);
  eq('交接角色跟随规划', (await call('GET', tPath(rt.id) + '/handoffs')).data.handoffs.find(x => x.id === res2.data.handoff.id)?.role, 'plan');

  const s2 = await startTestServer(createHandler(core, { queue: null }));
  eq('Agent 未启用 400', (await s2.call('GET', tPath() + '/sessions')).status, 400);
  await s2.close();
}

await srv.close();
await runner.close();
done(cleanup);
