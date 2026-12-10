// 飞书 1–2 期离线验收。HTTP handler 直接接收内存请求，SDK 不连外网。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import nodeHttp from 'node:http';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { createCore } from './core.mjs';
import { createClassifyQueue, createHandler, createTaskServices } from './server.mjs';
import { createAutopilot } from './autopilot.mjs';
import { createFeishuBridge } from './feishu-bridge.mjs';
import { createFeishuTransport } from './feishu-transport.mjs';
import { openRuntime } from './runtime.mjs';
import { requirementHash } from './verification.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-feishu-'));
const dataDir = path.join(tmp, 'data');
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const secret = 'offline-secret-abcd';
const bot = { open_id: 'ou_bot', name: 'Cabinet 测试机器人' };
const remoteGroups = [
  { chat_id: 'oc_project', name: '项目话题群', chat_mode: 'topic' },
  { chat_id: 'oc_admin', name: '管理群', chat_mode: 'group' },
  { chat_id: 'oc_second', name: '备用群', chat_mode: 'group' }
];
const created = [], messages = [], patches = [], downloads = [], launched = [], diagnostics = [];
const parents = new Map();
let handler, core, bridge, autopilot, project, other, checks = 0;

function fakeTransport(cfg) {
  const transport = {
    cfg, starts: 0, stops: 0,
    start(callbacks) {
      this.starts++;
      this.callbacks = callbacks;
      callbacks.onStatus('connecting');
      callbacks.onStatus('connected', { bot });
    },
    stop() { this.stops++; },
    async testConnection() { return bot; },
    async listChats() { return remoteGroups; },
    async sendMessage(input) {
      return saveSent(input, input.receiveIdType === 'open_id' ? 'oc_dm' : input.receiveId);
    },
    async replyMessage(input) {
      assert.equal(input.replyInThread, true);
      return saveSent(input, parents.get(input.messageId), input.messageId);
    },
    async patchCard(input) { patches.push(input); },
    async updateCardByToken(input) { patches.push(input); },
    async downloadMessageResource(input) {
      downloads.push(input);
      return input.type === 'image' ? { bytes: png, contentType: 'image/png' }
        : { bytes: Buffer.from('离线附件'), contentType: 'application/octet-stream' };
    }
  };
  created.push(transport);
  return transport;
}

function saveSent(input, chatId, root) {
  assert.ok(chatId, '发送时具有目标会话');
  const id = 'om_sent_' + (messages.length + 1);
  parents.set(id, chatId);
  messages.push({ ...input, chatId, id, root });
  return { message_id: id, chat_id: chatId, root_id: root };
}

function boot() {
  core = createCore(dataDir);
  core.init();
  const runner = {
    start({ sessionId, text }) {
      launched.push({ sessionId, text });
      const turn = core.startTurn(sessionId, text);
      core.markTurnRunning(turn.id);
      const done = tick().then(() => core.finishTurn(turn.id, {
        status: 'completed', resultText: '已处理', exitCode: 0
      }));
      return { turn, done };
    },
    interrupt() {}
  };
  const queue = createClassifyQueue(core, {
    _classifyMod: { createClassifier: () => ({
      async classify({ title }) {
        return { title, project: '其他项目', priority: 'p2', kind: 'text',
          dev_ready: false, dev_gaps: ['验收标准？'] };
      }
    }) }
  });
  const currentVerification = () => ({ valid: null, verification: null });
  autopilot = createAutopilot({ core, runner, currentVerification });
  const services = createTaskServices(core, {
    queue, runner, autopilot, chatFactory: () => ({
      async reply({ images, files, userText }) {
        return { reply: '收到补充' + (userText ? '：' + userText : ''), gaps: ['还需发布时间'],
          patch: { priority: 'p1', ...(images.length || files.length ? { project: '其他项目' } : {}) } };
      }
    })
  });
  bridge = createFeishuBridge({ core, queue, autopilot, services,
    transportFactory: fakeTransport, log: message => diagnostics.push(message) });
  handler = createHandler(core, { queue, runner, autopilot, services, feishuBridge: bridge, authToken: 'offline' });
  bridge.reload();
}

async function http(method, url, body, authorized = true, handle = handler) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method, url, headers: authorized ? { 'x-cabinet-token': 'offline' } : {} });
  let status, result;
  await handle(req, {
    setHeader() {},
    writeHead(value) { status = value; },
    end(value) { result = JSON.parse(value); }
  });
  return { status, body: result };
}

function inMessage(id, body, {
  chatId = 'oc_project', author = 'ou_staff', dm = false,
  mention = bot.open_id, type = 'text', threadId, rootId, parentId, senderType = 'user'
} = {}) {
  parents.set(id, chatId);
  const mentions = mention ? [{ key: '@_user_1', id: { open_id: mention } }] : [];
  const content = type === 'text' ? { text: (mention ? '@_user_1 ' : '') + body } : body;
  return created.at(-1).callbacks.onMessage({
    sender: { sender_type: senderType, sender_id: { open_id: author } },
    message: { message_id: id, chat_id: chatId, chat_type: dm ? 'p2p' : 'group',
      message_type: type, thread_id: threadId, root_id: rootId, parent_id: parentId,
      content: JSON.stringify(content), mentions }
  });
}

const cards = kind => messages.filter(message => message.msgType === 'interactive'
  && buttonValues(message).some(value => value.kind === kind));
const buttonValues = message => message.content.elements.flatMap(element => (element.actions || []).map(button => button.value));

function click(message, eventId, { kind, author = 'ou_staff' } = {}) {
  const value = buttonValues(message).find(item => !kind || item.kind === kind);
  assert.ok(value, '交互卡已包含按钮');
  return created.at(-1).callbacks.onCardAction({
    event_id: eventId, operator: { open_id: author },
    context: { open_chat_id: message.chatId, open_message_id: message.id },
    action: { value }
  });
}

async function until(predicate, reason) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = predicate();
    if (value) return value;
    await delay(5);
  }
  assert.fail(reason + ' · ' + diagnostics.join(' · '));
}

async function scenario(name, run) {
  await run();
  checks++;
  console.log('  ✓ ' + name);
}

async function binding(chat, role, more = {}) {
  return http('PUT', '/api/feishu/bindings/' + chat.chat_id, {
    role, chat_mode: chat.chat_mode, chat_name: chat.name, ...more
  });
}

function artifact(task, kind, name, meta, sourceId) {
  const relative = 'artifacts/' + name;
  fs.mkdirSync(path.join(dataDir, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, relative), kind === 'diff'
    ? 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-before\n+after\n' : JSON.stringify(meta));
  return core.addArtifact({ taskId: task.id, kind, path: relative, sourceId,
    sourceKind: 'turn', meta, checkState: 'checked' });
}

try {
  await scenario('SQLite v27 升级与重入，旧任务仍可读取', async () => {
    const legacy = createCore(dataDir);
    legacy.init();
    const old = legacy.add({ title: 'v27 任务' });
    legacy.conn().exec('DROP TABLE feishu_bindings; DROP TABLE feishu_threads; DROP TABLE feishu_events');
    legacy.conn().run("UPDATE meta SET value = '27' WHERE key = 'schema_version'");
    legacy.close();
    boot();
    assert.equal(core.conn().get("SELECT value FROM meta WHERE key = 'schema_version'").value, '28');
    assert.equal(core.getTask(old.id).title, 'v27 任务');
    assert.deepEqual(core.listFeishuBindings(), []);
    core.conn().run("UPDATE meta SET value = '27' WHERE key = 'schema_version'");
    await bridge.stop();
    core.close();
    boot();
    assert.equal(core.conn().get("SELECT value FROM meta WHERE key = 'schema_version'").value, '28');
  });

  await scenario('默认关闭、接口鉴权、热开关及密钥保留', async () => {
    assert.equal(created.length, 0);
    assert.equal(bridge.status().state, 'disabled');
    assert.equal((await http('GET', '/api/feishu/status', undefined, false)).status, 401);
    assert.deepEqual((await http('GET', '/api/settings')).body.feishu.allowed_open_ids, []);
    const saved = await http('POST', '/api/settings', { feishu: { enabled: true, app_id: 'cli_test', app_secret: secret } });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.feishu.app_secret_set, true);
    assert.equal(saved.body.feishu.app_secret, '****abcd');
    await until(() => bridge.status().state === 'connected', '热开启成功');
    const first = created.at(-1);
    for (const app_secret of ['', '****abcd']) {
      const res = await http('POST', '/api/settings', { feishu: { app_secret } });
      assert.equal(res.body.feishu.app_secret, '****abcd');
      assert.equal(core.loadSettings().feishu.app_secret, secret);
      assert.equal(created.length, 1, '非凭据变更无需重连');
    }
    assert.equal((await http('GET', '/api/feishu/status')).body.app_secret, '****abcd');
    assert.equal((await http('GET', '/api/settings')).body.feishu.app_secret, '****abcd');
    const tested = await http('POST', '/api/feishu/test', { app_secret: '', domain: 'lark' });
    assert.deepEqual(tested.body.bot, bot);
    assert.equal(created.at(-1).cfg.app_secret, secret);
    assert.equal(created.at(-1).cfg.domain, 'lark');
    assert.equal(created.at(-1).starts, 0);
    await http('POST', '/api/settings', { feishu: { enabled: false } });
    assert.equal(bridge.status().state, 'disabled');
    await until(() => first.stops === 1, '热关闭停止连接');
    await first.callbacks.onMessage({ message: { message_id: 'om_old', chat_id: 'oc_old' } });
    await http('POST', '/api/settings', { feishu: { enabled: true } });
    await until(() => bridge.status().state === 'connected', '再次开启连接');
  });

  let firstTask, personal, adminTask;
  await scenario('未绑定群忽略，任意成员 @ 建卡并锁定归属', async () => {
    project = core.addProject('项目甲', { dirs: [{ path: tmp, primary: true }] });
    other = core.addProject('其他项目');
    assert.equal((await binding(remoteGroups[0], 'project', { project_id: project.id })).status, 200);
    assert.equal((await binding(remoteGroups[1], 'admin')).status, 200);
    assert.equal((await binding(remoteGroups[2], 'project', { project_id: project.id })).status, 409);
    const chats = (await http('GET', '/api/feishu/chats')).body.chats;
    assert.equal(chats.length, 3);
    assert.equal(chats[0].binding.role, 'project');
    const count = core.count();
    await inMessage('om_unbound', '忽略', { chatId: 'oc_unbound' });
    await inMessage('om_unmentioned', '忽略', { mention: '' });
    await inMessage('om_mention_other', '忽略', { mention: 'ou_other_bot' });
    await inMessage('om_nonhuman', '忽略', { senderType: 'app' });
    assert.equal(core.count(), count);
    assert.equal(messages.length, 0);
    await inMessage('om_project_root', '群员提出需求', { author: 'ou_new_member', threadId: 'omt_project' });
    const linked = core.getFeishuThread('oc_project', ['omt_project']);
    firstTask = core.getTask(linked.task_id);
    assert.equal(firstTask.project_id, project.id);
    assert.equal(firstTask.source, 'feishu:project');
    assert.equal(firstTask.payload.source.open_id, 'ou_new_member');
    assert.match(firstTask.note, /ou_new_member/);
    assert.equal(firstTask.classify_state, 'done');
    assert.deepEqual(firstTask.dev_gaps, ['验收标准？']);
    await until(() => messages.some(item => item.content.text?.includes('待澄清')), '分类补发待澄清');
    assert.equal(messages[0].root, 'om_project_root');
    assert.equal(messages[1].root, 'om_project_root');
    assert.equal(core.getFeishuThread('oc_project', [messages[0].id]).task_id, firstTask.id);
    await inMessage('om_project_root', '同一条重推');
    assert.equal(core.count(), count + 1);
  });

  await scenario('私聊自动记住首位用户，管理群查询跨项目且支持显式项目', async () => {
    await inMessage('om_dm', '私聊建卡', { chatId: 'oc_dm', dm: true, mention: '', author: 'ou_owner' });
    personal = core.getTask(core.getFeishuThread('oc_dm', ['om_dm']).task_id);
    assert.equal(personal.source, 'feishu:personal');
    assert.equal(core.loadSettings().feishu.owner_open_id, 'ou_owner');
    await inMessage('om_dm_help', '帮助', { chatId: 'oc_new_dm', dm: true, mention: '', author: 'ou_second' });
    assert.equal(core.loadSettings().feishu.owner_open_id, 'ou_owner');
    await inMessage('om_admin_task', '#其他项目 管理群建卡', { chatId: 'oc_admin' });
    adminTask = core.getTask(core.getFeishuThread('oc_admin', ['om_admin_task']).task_id);
    assert.equal(adminTask.project_id, other.id);
    const count = core.count();
    await inMessage('om_admin_status', '状态', { chatId: 'oc_admin' });
    assert.match(messages.at(-1).content.text, /全局状态/);
    assert.ok(messages.at(-1).content.text.includes(project.name) && messages.at(-1).content.text.includes(other.name));
    await inMessage('om_admin_todo', '待办', { chatId: 'oc_admin' });
    assert.ok(messages.at(-1).content.text.includes(firstTask.no) && messages.at(-1).content.text.includes(adminTask.no));
    await inMessage('om_admin_decisions', '待决', { chatId: 'oc_admin' });
    assert.match(messages.at(-1).content.text, /没有待决策/);
    await inMessage('om_project_wrong', adminTask.no + ' 内容');
    assert.match(messages.at(-1).content.text, /找不到该任务/);
    assert.equal(core.count(), count);
  });

  await scenario('话题续聊走公共对话，更新缺口与附件并记录操作者', async () => {
    const count = core.count();
    await inMessage('om_blocked_thread', '默认仍要 @', { mention: '', threadId: 'omt_project' });
    assert.equal(core.listMessages(firstTask.id).length, 0);
    await binding(remoteGroups[0], 'project', { project_id: project.id, trigger_mode: 'thread_auto' });
    await inMessage('om_new_requires_mention', '主群仍要 @', { mention: '' });
    assert.equal(core.count(), count);

    const imagesPost = { zh_cn: { title: '补充', content: [[{ tag: 'text', text: '截图说明' }, { tag: 'img', image_key: 'img_key' }]] } };
    await inMessage('om_image', imagesPost, { mention: '', type: 'post', threadId: 'omt_project' });
    await inMessage('om_file', { file_key: 'file_key', file_name: '验收.txt' },
      { mention: '', type: 'file', parentId: 'om_project_root' });
    const history = core.listMessages(firstTask.id);
    assert.equal(history.length, 4);
    assert.match(history[0].text, /截图说明/);
    assert.equal(history[0].source.open_id, 'ou_staff');
    assert.deepEqual(fs.readFileSync(history[0].attachments.images[0].path), png);
    assert.equal(fs.readFileSync(history[2].attachments.files[0].path, 'utf8'), '离线附件');
    assert.deepEqual(downloads.map(item => item.type), ['image', 'file']);
    assert.deepEqual(core.getTask(firstTask.id).dev_gaps, ['还需发布时间']);
    assert.equal(core.getTask(firstTask.id).project_id, project.id);
    assert.equal(core.getTask(firstTask.id).priority, 'p1');
    assert.equal(core.getTask(firstTask.id).dev_ready, false);

    await inMessage('om_explicit', firstTask.no + ' 明确指向', { chatId: 'oc_admin' });
    assert.equal(core.getFeishuThread('oc_admin', ['om_explicit']).task_id, firstTask.id);
    const session = core.createSession({ taskId: firstTask.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
    await inMessage('om_dev', '/dev 增加日志', { mention: '', threadId: 'omt_project' });
    assert.deepEqual(launched.at(-1), { sessionId: session.id, text: '增加日志' });
    assert.match(messages.at(-1).content.text, /已转交/);
    await tick();

    const standalone = await http('POST', '/api/chat', { taskId: personal.id, text: '桌面续聊' });
    assert.equal(standalone.status, 200);
    assert.match(standalone.body.reply, /桌面续聊/);
    assert.deepEqual(standalone.body.dev_gaps, ['还需发布时间']);
  });

  let handled, stale, unused, originalCount, handledCard;
  await scenario('决策卡路由去重，原地刷新且同事件与连点只续办一次', async () => {
    const target = core.listSessions(firstTask.id).find(session => session.role === 'dev');
    const decision = core.createDecision({ taskId: firstTask.id, question: '选择方案？',
      options: ['甲', '乙'], recommendation: '建议甲', targetSessionId: target.id });
    handled = decision.id;
    await until(() => cards('decision_resolve').filter(item => buttonValues(item)[0].decisionId === handled).length === 2, '项目群与管理群收到决策');
    const sent = cards('decision_resolve').filter(item => buttonValues(item)[0].decisionId === handled);
    assert.deepEqual(new Set(sent.map(item => item.chatId)), new Set(['oc_project', 'oc_admin']));
    handledCard = sent.find(item => item.chatId === 'oc_project');
    originalCount = launched.length;
    assert.equal(click(handledCard, 'evt_resolve').toast.type, 'success');
    assert.equal(click(handledCard, 'evt_resolve').toast.content, '此操作已收到。');
    assert.match(click(handledCard, 'evt_repeat').toast.content, /已处理/);
    assert.equal(core.getDecision(handled).status, 'resolved');
    assert.match(core.getDecision(handled).decision_note, /ou_staff/);
    assert.equal(core.getTaskContext(firstTask.id).version, 1);
    assert.equal(launched.length, originalCount + 1);
    await until(() => patches.some(item => item.messageId === handledCard.id), '原地 PATCH 卡片');
    assert.ok(patches.filter(item => item.messageId === handledCard.id).every(item => !item.card.elements.some(e => e.tag === 'action')));
    await until(() => core.getHandoff(core.getDecision(handled).handoff_id).status === 'delivered', '公共续办流程保存回执');

    unused = core.createDecision({ taskId: adminTask.id, question: '管理群自发决策', options: ['是', '否'] }).id;
    await until(() => cards('decision_resolve').some(item => buttonValues(item)[0].decisionId === unused), '管理群原地收到决策');
    assert.deepEqual(cards('decision_resolve').filter(item => buttonValues(item)[0].decisionId === unused).map(item => item.chatId), ['oc_admin']);
    await inMessage('om_pending_admin', '待决', { chatId: 'oc_admin' });
    assert.match(messages.at(-1).content.text, /管理群自发决策/);
  });

  await scenario('方案拍板与交付验收卡使用同一自动接力；异常抄送管理群', async () => {
    const planned = core.add({ title: '桌面方案', project_id: project.id });
    const planSession = core.createSession({ taskId: planned.id, role: 'plan', agent: 'opencode', workingDirectory: tmp });
    const planTurn = core.startTurn(planSession.id, '制定方案');
    core.markTurnRunning(planTurn.id);
    core.finishTurn(planTurn.id, { status: 'completed', resultText: '方案正文' });
    const details = { state: 'ready', plan_turn_id: planTurn.id, context_version: 0, rounds: 1,
      message: '方案过审', review: { summary: '测试已覆盖', optional: [{ summary: '补充文档' }] } };
    const plan = artifact(planned, 'plan_review', 'plan.json', details, planTurn.id);
    const event = { type: 'planReviewed', taskId: planned.id, artifactId: plan.id, details };
    core.emitTaskActivity(event);
    core.emitTaskActivity(event);
    await until(() => cards('plan_gate').length === 2, '拍板卡分发');
    const planCard = cards('plan_gate').find(item => item.chatId === 'oc_project');
    assert.equal(planCard.root, undefined, '桌面任务发送新消息');
    assert.match(planCard.content.elements[0].text.content, /补充文档/);
    assert.equal(core.getFeishuThread('oc_project', [planCard.id]).task_id, planned.id);
    assert.equal(click(planCard, 'evt_plan').toast.type, 'success');
    await until(() => core.getTask(planned.id).status === 'doing' && !autopilot.busy(planned.id)
      && !core.openTurnsForTask(planned.id).length, '拍板进入开发');
    // 下面手工登记交付产物，模拟真实 record() 落盘时清理执行阶段。
    autopilot.stop(planned.id);
    assert.equal(launched.filter(item => core.getSession(item.sessionId).task_id === planned.id).length, 1);
    assert.equal(click(planCard, 'evt_old_plan').toast.type, 'warning');
    assert.equal(cards('plan_gate').length, 2);

    const ctx = core.getTaskContext(planned.id);
    const dev = core.listSessions(planned.id).find(session => session.role === 'dev');
    const devTurn = core.listTurns(dev.id, 1)[0];
    const diff = artifact(planned, 'diff', 'ready.diff',
      { context_version: ctx.version, requirement_hash: ctx.requirement_hash }, devTurn.id);
    const policy = core.createReviewPolicy({
      taskId: planned.id, acceptanceItems: ['按交付标准验收'], requireDiff: true, requireTest: false
    });
    const review = core.createReviewCase({ taskId: planned.id, policyId: policy.id,
      contextVersion: ctx.version, requirementHash: ctx.requirement_hash });
    const deliveryMeta = { state: 'ready', review_id: review.id, context_version: ctx.version,
      diff_id: diff.id, rounds: 1, dev_session_id: dev.id };
    const delivery = artifact(planned, 'delivery', 'delivery.json', deliveryMeta, devTurn.id);
    const delivered = { type: 'deliveryRecorded', taskId: planned.id, artifactId: delivery.id, details: deliveryMeta };
    core.emitTaskActivity(delivered);
    core.emitTaskActivity(delivered);
    const signCard = await until(() => cards('delivery_sign_off')[0], '交付验收卡分发');
    assert.equal(signCard.chatId, 'oc_project');
    assert.equal(signCard.root, planCard.id, '回到已登记的话题');
    assert.equal(cards('delivery_sign_off').length, 1);
    const signed = click(signCard, 'evt_sign');
    assert.equal(signed.toast.type, 'success', signed.toast.content);
    assert.equal(core.getTask(planned.id).status, 'done');
    assert.match(core.getReviewCase(review.id).reason, /ou_staff/);

    const issue = core.add({ title: '测试失败', status: 'doing', project_id: project.id });
    const session = core.createSession({ taskId: issue.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
    const turn = core.startTurn(session.id, '实现');
    core.markTurnRunning(turn.id);
    core.finishTurn(turn.id, { status: 'completed', resultText: '待测试' });
    const issueMeta = { state: 'test_failed', message: '测试用例失败', context_version: 0, dev_session_id: session.id };
    const issueDelivery = artifact(issue, 'delivery', 'failed.json', issueMeta, turn.id);
    core.emitTaskActivity({ type: 'deliveryRecorded', taskId: issue.id, artifactId: issueDelivery.id, details: issueMeta });
    await until(() => cards('delivery_rework').length === 2, '测试失败抄送管理群');
    const [issueCard, copy] = cards('delivery_rework');
    assert.notEqual(issueCard.chatId, copy.chatId);
    assert.equal(click(issueCard, 'evt_rework').toast.type, 'success');
    assert.equal(click(copy, 'evt_rework_again').toast.type, 'warning');
    await until(() => core.listTurns(session.id).length === 2, '原开发会话恢复');
    assert.match(launched.at(-1).text, /ou_staff/);
    await tick();
  });

  await scenario('重启后消息和回调持久去重，旧版与桌面已处理卡拒绝并刷新', async () => {
    const req = task => requirementHash(task, core.getProject(task.project_id));
    const oldTask = core.add({ title: '旧需求', text: '第一版', project_id: project.id });
    stale = core.createDecision({ taskId: oldTask.id, question: '旧卡', options: ['甲', '乙'], requirementHash: req(oldTask) }).id;
    const oldCard = await until(() => cards('decision_resolve').find(item => buttonValues(item)[0].decisionId === stale), '旧需求卡已发');
    core.patch(oldTask.id, { payload: { ...oldTask.payload, text: '第二版' } });
    assert.notEqual(req(core.getTask(oldTask.id)), req(oldTask));
    const desktopTask = core.add({ title: '桌面决定', project_id: project.id });
    const desktop = core.createDecision({ taskId: desktopTask.id, question: '桌面决策', options: ['甲', '乙'] });
    const desktopCard = await until(() => cards('decision_resolve').find(item => buttonValues(item)[0].decisionId === desktop.id), '桌面决策卡已发');
    assert.equal((await http('POST', '/api/decisions/' + desktop.id + '/resolve', { optionId: 'o2' })).status, 200);
    core.conn().run("INSERT INTO feishu_events VALUES('msg:om_expired','message',NULL,'2000-01-01T00:00:00Z')");
    const count = core.count();
    const previous = created.at(-1);
    await bridge.stop();
    assert.equal(previous.stops, 1);
    autopilot.close();
    core.close();
    boot();
    await until(() => bridge.status().state === 'connected', '重启后上连');
    const sent = messages.length;
    await inMessage('om_project_root', '重推旧消息', { threadId: 'omt_project' });
    assert.equal(core.count(), count);
    assert.equal(messages.length, sent);
    assert.equal(click(handledCard, 'evt_resolve').toast.content, '此操作已收到。');
    assert.equal(core.getTaskContext(firstTask.id).version, 1);
    assert.equal(click(oldCard, 'evt_stale').toast.type, 'warning');
    assert.equal(core.getDecision(stale).selected_option_id, null);
    assert.equal(core.getDecision(stale).status, 'superseded');
    assert.match(click(desktopCard, 'evt_desktop').toast.content, /已处理/);
    await until(() => patches.some(item => item.messageId === desktopCard.id), '桌面已决卡也原地刷新');
    assert.match(patches.find(item => item.messageId === desktopCard.id).card.elements[0].text.content, /已选：乙/);
    assert.equal(core.conn().get("SELECT * FROM feishu_events WHERE event_key = 'msg:om_expired'"), null);
  });

  await scenario('可选白名单同时拦截群消息、私聊和卡片操作', async () => {
    await http('POST', '/api/settings', { feishu: { allowed_open_ids: ['ou_allowed', ' ou_allowed '] } });
    assert.deepEqual(bridge.status().allowed_open_ids, ['ou_allowed']);
    const count = core.count();
    const sent = messages.length;
    await inMessage('om_disallowed_group', '忽略', { author: 'ou_disallowed' });
    await inMessage('om_disallowed_dm', '忽略', { chatId: 'oc_dm', dm: true, mention: '', author: 'ou_disallowed' });
    const adminCard = cards('decision_resolve').find(item => buttonValues(item)[0].decisionId === unused);
    assert.equal(click(adminCard, 'evt_disallowed', { author: 'ou_disallowed' }).toast.type, 'error');
    assert.equal(core.getDecision(unused).status, 'pending');
    assert.equal(core.count(), count);
    assert.equal(messages.length, sent);
    await inMessage('om_allowed', '合法群成员', { author: 'ou_allowed' });
    assert.equal(core.count(), count + 1);
    assert.equal(click(adminCard, 'evt_allowed', { kind: 'decision_defer', author: 'ou_allowed' }).toast.type, 'info');
    assert.equal(core.getDecision(unused).status, 'deferred');
    assert.match(core.getDecision(unused).decision_note, /ou_allowed/);
    await tick();
    assert.equal((await http('DELETE', '/api/feishu/bindings/oc_admin')).body.removed, true);
    const after = messages.length;
    await inMessage('om_old_admin_group', '状态', { chatId: 'oc_admin', author: 'ou_allowed' });
    assert.equal(messages.length, after);
  });

  await scenario('Runtime 正常入口挂载飞书，关闭顺序为长连接、Agent、数据库', async () => {
    const originalCreateServer = nodeHttp.createServer;
    const order = [];
    let receive, rt;
    nodeHttp.createServer = cb => {
      receive = cb;
      const server = new EventEmitter();
      return Object.assign(server, {
        listen(port, host, ready) { queueMicrotask(ready); },
        address() { return { port: 46542 }; },
        close() { this.emit('close'); }
      });
    };
    try {
      const runner = { recover: () => 0, close() { order.push('runner'); } };
      const verifyQueue = { close() {} };
      const transportFactory = cfg => {
        const transport = fakeTransport(cfg);
        const stop = transport.stop.bind(transport);
        transport.stop = () => {
          order.push('feishu');
          stop();
        };
        return transport;
      };
      const before = created.length;
      rt = await openRuntime({
        dataDir: path.join(tmp, 'runtime'),
        startOptions: { ports: [46542], summarize: false, runner, verifyQueue, transportFactory }
      });
      const closeCore = rt.core.close;
      rt.core.close = () => { order.push('sqlite'); closeCore(); };
      assert.equal(created.length, before);
      assert.equal(rt.started.feishuBridge.status().state, 'disabled');
      const route = (req, res) => new Promise(resolve => receive(req, {
        ...res, end(value) { res.end(value); resolve(); }
      }));
      assert.equal((await http('POST', '/api/settings',
        { feishu: { enabled: true, app_id: 'cli_runtime', app_secret: secret } }, true, route)).status, 200);
      await until(() => created.at(-1)?.cfg.app_id === 'cli_runtime' && created.at(-1).starts === 1, 'Runtime 热生效');
      await rt.stop();
      assert.deepEqual(order, ['feishu', 'runner', 'sqlite']);
    } finally {
      await rt?.stop();
      nodeHttp.createServer = originalCreateServer;
    }
  });

  await scenario('真实 SDK 的 REST 请求形状、分页、重试与资源流（本地适配器）', async () => {
    const { defaultHttpInstance, EventDispatcher } = await import('@larksuiteoapi/node-sdk');
    const previous = defaultHttpInstance.defaults.adapter;
    const requests = [];
    const counters = { chat: 0, send: 0, patch: 0 };
    defaultHttpInstance.defaults.adapter = async config => {
      const url = new URL(config.url);
      const args = config.data ? JSON.parse(config.data) : undefined;
      requests.push({ url, args, params: config.params, method: config.method });
      const respond = (data, headers = {}) => ({ data, status: 200, statusText: 'OK', headers, config });
      if (url.pathname.endsWith('/tenant_access_token/internal')) {
        assert.deepEqual(args, { app_id: 'cli_offline', app_secret: secret });
        return respond({ code: 0, tenant_access_token: 'mock-token', expire: 7200 });
      }
      assert.equal(config.headers.Authorization, 'Bearer mock-token');
      if (url.pathname === '/open-apis/bot/v3/info') return respond({ code: 0, bot: { ...bot, app_name: bot.name } });
      if (url.pathname === '/open-apis/im/v1/chats') {
        if (!counters.chat++) throw Object.assign(new Error('临时网络错误'), { code: 'ECONNRESET' });
        const page = config.params.page_token;
        return respond({ code: 0, data: { items: [remoteGroups[page ? 1 : 0]], has_more: !page, page_token: page ? '' : 'page2' } });
      }
      if (url.pathname.endsWith('/messages')) {
        if (!counters.send++) throw Object.assign(new Error('超时'), { code: 'ETIMEDOUT' });
        assert.equal(config.params.receive_id_type, 'chat_id');
        return respond({ code: 0, data: { message_id: 'om_sdk_sent' } });
      }
      if (url.pathname.endsWith('/reply')) return respond({ code: 0, data: { thread_id: 'omt_sdk' } });
      if (config.method === 'patch') {
        counters.patch++;
        return respond({ code: 40001, msg: '业务错误' });
      }
      if (url.pathname.endsWith('/card/update')) return respond({ code: 0 });
      if (url.pathname.endsWith('/resources/image_key')) return respond(Readable.from([png]), { 'content-type': 'image/png' });
      assert.fail('unexpected request ' + url.pathname);
    };
    let sdk;
    try {
      sdk = await createFeishuTransport({ app_id: 'cli_offline', app_secret: secret, domain: 'lark' });
      assert.deepEqual(await sdk.testConnection(), bot);
      const list = await sdk.listChats();
      assert.equal(list.length, 2);
      assert.equal(counters.chat, 3);
      const payload = { text: '你好' };
      assert.equal((await sdk.sendMessage({ receiveIdType: 'chat_id', receiveId: 'oc_sdk', msgType: 'text', content: payload })).message_id, 'om_sdk_sent');
      const sends = requests.filter(request => request.url.pathname.endsWith('/messages'));
      assert.equal(sends[0].args.uuid, sends[1].args.uuid);
      assert.equal(sends[0].args.receive_id, 'oc_sdk');
      assert.equal(sends[0].args.content, JSON.stringify(payload));
      await sdk.replyMessage({ messageId: 'om_sdk_sent', msgType: 'text', content: payload, replyInThread: true });
      assert.equal(requests.at(-1).args.reply_in_thread, true);
      await assert.rejects(sdk.patchCard({ messageId: 'om_sdk_sent', card: {} }), /业务错误/);
      assert.equal(counters.patch, 1);
      await sdk.updateCardByToken({ token: 'c_sdk', card: { elements: [] } });
      assert.deepEqual(requests.at(-1).args, { token: 'c_sdk', card: { elements: [] } });
      assert.deepEqual((await sdk.downloadMessageResource({ messageId: 'om_sdk_sent', fileKey: 'image_key', type: 'image' })).bytes, png);
      assert.equal(requests.at(-1).params.type, 'image');
      const dispatcher = new EventDispatcher({}).register({ 'card.action.trigger': event => event });
      const event = await dispatcher.invoke({ schema: '2.0', header: { event_id: 'evt_sdk', event_type: 'card.action.trigger' },
        event: { context: { open_message_id: 'om_sdk' } } }, { needCheck: false });
      assert.equal(event.event_id, 'evt_sdk');
      assert.equal(event.context.open_message_id, 'om_sdk');
    } finally {
      sdk?.stop();
      defaultHttpInstance.defaults.adapter = previous;
    }
  });
  assert.deepEqual(diagnostics, []);
  console.log(`✓ 飞书离线验收：${checks} 组通过`);
} finally {
  await bridge?.stop();
  autopilot?.close();
  core?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
