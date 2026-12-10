import { createHash } from 'node:crypto';
import { normalizeFeishuSettings, publicFeishuSettings } from './core.mjs';
import { requirementHash } from './verification.mjs';

const OPEN_DECISIONS = ['pending', 'deferred', 'needs_evidence'];
const TASK_STATUS = { todo: '待办', doing: '进行中', done: '已完成' };
const DELIVERY_STATUS = { ready: '待验收', changes_requested: '需修改', test_failed: '测试失败', blocked: '已阻塞' };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const shorten = (value, max = 500) => String(value || '').slice(0, max);
const taskLabel = task => `${task.no} ${task.title}`;
const toast = (content, type = 'info') => ({ toast: { type, content } });

function parseMessage(message) {
  let content;
  try { content = JSON.parse(message.content); } catch { return null; }
  if (!content || typeof content !== 'object') return null;
  const parts = [], resources = [];
  const add = (key, type, name) => {
    if (key && !resources.some(item => item.key === key)) resources.push({ key, type, name });
  };
  switch (message.message_type) {
    case 'text': parts.push(content.text); break;
    case 'image': add(content.image_key, 'image'); break;
    case 'file': add(content.file_key, 'file', content.file_name); break;
    case 'post': {
      // 接收事件有直接正文和按语言包装两种格式。
      const post = Array.isArray(content.content) ? content
        : Object.values(content).find(value => Array.isArray(value?.content));
      if (!post) return null;
      parts.push(post.title);
      for (const row of post.content) {
        if (!Array.isArray(row)) continue;
        let line = '';
        for (const item of row) {
          if (item?.tag === 'text') line += item.text || '';
          if (item?.tag === 'a') line += [item.text, item.href !== item.text && item.href].filter(Boolean).join(' ');
          if (item?.tag === 'img') add(item.image_key, 'image');
        }
        parts.push(line);
      }
      break;
    }
    default: return null;
  }
  const text = parts.filter(Boolean).join('\n').replace(/@_user_\d+\b/g, '').trim();
  return { text, resources };
}

function imageMime(bytes, contentType) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  const mime = String(contentType).split(';')[0].toLowerCase();
  if (/^image\/(png|jpeg|gif|webp|bmp|heic|heif|avif|tiff)$/.test(mime)) return mime;
  throw new Error('无法识别飞书图片格式');
}

const plainText = content => ({ tag: 'plain_text', content });
function card(title, lines, buttons = []) {
  const elements = [{ tag: 'div', text: plainText(shorten(lines.filter(Boolean).join('\n'), 3900)) }];
  for (let start = 0; start < buttons.length; start += 4) {
    elements.push({
      tag: 'action',
      actions: buttons.slice(start, start + 4).map(([label, value], i) => ({
        tag: 'button', text: plainText(shorten(label, 80)), type: start + i === 0 ? 'primary' : 'default', value
      }))
    });
  }
  return { config: { update_multi: true, wide_screen_mode: true },
    header: { template: buttons.length ? 'blue' : 'grey', title: plainText(shorten(title, 140)) }, elements };
}

async function defaultTransport(settings) {
  const { createFeishuTransport } = await import('./feishu-transport.mjs');
  return createFeishuTransport(settings);
}

export function createFeishuBridge({ core, queue, autopilot, services,
  transportFactory = defaultTransport, transport, log = console.warn }) {
  const makeTransport = transport ? () => transport : transportFactory;
  const settings = () => core.loadSettings().feishu;
  let active = null, closed = false, state = 'disabled', error = '', cleanupAt = 0;
  let disconnecting = Promise.resolve();
  let shutdown;
  const stats = { received: 0, sent: 0, actions: 0 };
  const inbound = new Map();
  const confirming = new Map();

  function safeError(e, cfg) {
    const message = String(e?.message || e || '');
    return shorten(cfg?.app_secret ? message.replaceAll(cfg.app_secret, '****') : message, 300);
  }

  function report(e, cfg) {
    error = safeError(e, cfg);
    if (typeof log === 'function') log('[task-inbox] 飞书：' + error);
  }

  function disconnect() {
    const previous = active;
    active = null;
    if (previous?.transport) {
      const stopping = Promise.resolve().then(() => previous.transport.stop()).catch(e => report(e, previous.cfg));
      disconnecting = Promise.all([disconnecting, stopping]);
    }
    return disconnecting;
  }

  function reload() {
    if (closed) return;
    const cfg = settings();
    const key = JSON.stringify([cfg.app_id, cfg.app_secret, cfg.domain]);
    if (cfg.enabled && active?.key === key && state !== 'error') return;
    const stopped = disconnect();
    error = '';
    state = cfg.enabled ? 'connecting' : 'disabled';
    if (!cfg.enabled) return;
    if (!cfg.app_id || !cfg.app_secret) {
      state = 'error';
      error = '请填写 App ID 和 App Secret';
      return;
    }
    const session = { cfg, key, bot: null, transport: null };
    active = session;
    core.pruneFeishuEvents();
    cleanupAt = Date.now();
    void (async () => {
      try {
        await stopped;
        if (active !== session) return;
        const adapter = await makeTransport(cfg);
        if (active !== session) {
          await adapter.stop();
          return;
        }
        session.transport = adapter;
        await adapter.start({
          onMessage: event => acceptMessage(session, event),
          onCardAction: event => acceptCardAction(session, event),
          onStatus: (next, detail = {}) => {
            if (active !== session) return;
            state = next;
            if (detail.bot) session.bot = detail.bot;
            error = detail.error ? safeError(detail.error, cfg) : '';
          }
        });
      } catch (e) {
        if (active !== session) return;
        state = 'error';
        report(e, cfg);
      }
    })();
  }

  const groups = () => core.listFeishuBindings().filter(binding => binding.chat_mode !== 'p2p');

  function status() {
    return { ...publicFeishuSettings(settings()), state, bot: active?.bot || null,
      error, stats: { ...stats }, bindings: groups() };
  }

  async function testConnection(input) {
    const cfg = normalizeFeishuSettings(input, settings());
    if (!cfg.app_id || !cfg.app_secret) throw new Error('请填写 App ID 和 App Secret');
    const adapter = await makeTransport(cfg);
    try { return await adapter.testConnection(); }
    catch (e) { throw new Error(safeError(e, cfg)); }
    finally {
      if (!transport) await adapter.stop();
    }
  }

  async function listChats() {
    const cfg = settings();
    if (!cfg.app_id || !cfg.app_secret) throw new Error('请先保存 App ID 和 App Secret');
    const current = active?.transport;
    const adapter = current || await makeTransport(cfg);
    try {
      const bindings = new Map(groups().map(binding => [binding.chat_id, binding]));
      const chats = await adapter.listChats();
      return [...chats.map(chat => {
        const binding = bindings.get(chat.chat_id) || null;
        bindings.delete(chat.chat_id);
        return { ...chat, binding };
      }), ...[...bindings.values()].map(binding => ({
        chat_id: binding.chat_id, name: binding.chat_name, chat_mode: binding.chat_mode, binding
      }))];
    } catch (e) { throw new Error(safeError(e, cfg)); }
    finally {
      if (!transport && !current) await adapter.stop();
    }
  }

  function claim(key, kind, taskId) {
    if (Date.now() - cleanupAt > 24 * 60 * 60 * 1000) {
      core.pruneFeishuEvents();
      cleanupAt = Date.now();
    }
    return core.claimFeishuEvent(key, kind, taskId);
  }

  const allowed = (cfg, openId) => openId && (!cfg.allowed_open_ids.length || cfg.allowed_open_ids.includes(openId));
  const usable = task => task && !task.archived_at && !task.merged_into;
  const inScope = (task, binding) => usable(task) && (binding.role !== 'project' || binding.project_id === task.project_id);
  const scopedTasks = binding => core.list({ project: binding.project_id }).tasks.filter(task => inScope(task, binding));

  function bind(taskId, chatId, keys, rootMessageId) {
    core.bindFeishuThread({ taskId, chatId, keys, rootMessageId });
  }

  function rememberDM(chatId) {
    if (chatId && !core.getFeishuBinding(chatId)) {
      core.saveFeishuBinding(chatId, { role: 'personal', chat_mode: 'p2p' });
    }
  }

  async function send(session, { chatId, openId, root, taskId, uuid }, msgType, content) {
    if (session !== active) return;
    const sent = root
      ? await session.transport.replyMessage({ messageId: root, msgType, content, uuid, replyInThread: true })
      : await session.transport.sendMessage({
        receiveIdType: openId ? 'open_id' : 'chat_id', receiveId: openId || chatId, msgType, content, uuid
      });
    if (session !== active) return;
    stats.sent++;
    const destination = sent?.chat_id || chatId;
    if (openId) rememberDM(destination);
    if (taskId && destination && sent?.message_id && core.getTask(taskId)) {
      bind(taskId, destination, [sent.thread_id, sent.root_id, sent.message_id],
        root || sent.root_id || sent.message_id);
    }
  }

  async function saveResources(session, messageId, resources, authorized) {
    const downloads = [];
    for (const { key, type, name } of resources) {
      const result = await session.transport.downloadMessageResource({ messageId, fileKey: key, type });
      if (active !== session) return null;
      const mime = type === 'image' ? imageMime(result.bytes, result.contentType) : 'application/octet-stream';
      const limit = (type === 'image' ? 12 : 25) * 1024 * 1024;
      if (!result.bytes.length || result.bytes.length > limit) {
        throw new Error(type === 'image' ? '图片为空或超过 12MB' : '附件为空或超过 25MB');
      }
      downloads.push({ type, name, dataUrl: `data:${mime};base64,${result.bytes.toString('base64')}` });
    }
    if (!authorized()) return null;
    const images = [], files = [];
    for (const { type, name, dataUrl } of downloads) {
      if (type === 'image') images.push(core.saveImage(dataUrl));
      else files.push(core.saveFile(dataUrl, name));
    }
    return { images, files };
  }

  function latestTurn(taskId) {
    return core.listSessions(taskId).map(session => core.listTurns(session.id, 1)[0])
      .filter(Boolean).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  }

  function taskStatus(task) {
    const turn = latestTurn(task.id);
    const live = autopilot.liveState(task.id);
    return [taskLabel(task), `${task.project} · ${task.priority.toUpperCase()} · ${TASK_STATUS[task.status]}`,
      live?.text, task.blocked && '有未完成的前置任务', task.runtime_state !== 'active' && '任务已暂停或接管',
      task.verify_blocked && '仓库查证待处理', ...task.dev_gaps,
      turn && `最近执行：${shorten(turn.summary || turn.error || turn.result_text || turn.status)}`
    ].filter(Boolean).join('\n');
  }

  function query(command, binding) {
    if (['帮助', 'help', '?'].includes(command)) {
      const intro = { personal: '直接发需求、图片或文件。', project: '在群里 @机器人 提需求，任务自动归入本项目。',
        admin: '在群里 @机器人 跨项目查询或提需求。' }[binding.role];
      return [intro, '可用命令：状态、待办、待决、T-012 <补充内容>。',
        binding.role !== 'project' && '新建时可用 #项目名 指定归属。',
        '在任务话题内回复可续聊。用 /plan 或 /dev 把补充转给对应的 Agent 会话。'].filter(Boolean).join('\n');
    }
    if (!['状态', 'status', '待办', 'todo', '待决', 'decisions'].includes(command)) return null;
    const open = scopedTasks(binding).filter(task => task.status !== 'done');
    if (['待办', 'todo'].includes(command)) {
      return open.slice(0, 10).map(task => `${taskLabel(task)} · ${task.priority.toUpperCase()} · ${TASK_STATUS[task.status]}`)
        .join('\n') || '当前没有未完成的任务。';
    }
    const byId = new Map(open.map(task => [task.id, task]));
    const decisions = core.listOpenDecisions().filter(item => byId.has(item.task_id));
    const deliveries = open.filter(task => ['ready', 'changes_requested', 'test_failed'].includes(task.delivery_state));
    if (['待决', 'decisions'].includes(command)) {
      return [...decisions.map(item => `${taskLabel(byId.get(item.task_id))} · ${item.question}`),
        ...deliveries.map(task => `${taskLabel(task)} · ${DELIVERY_STATUS[task.delivery_state]}`)]
        .slice(0, 20).join('\n') || '当前没有待决策或待验收的任务。';
    }
    const blocked = task => task.blocked || task.verify_blocked || task.runtime_state !== 'active'
      || autopilot.liveState(task.id)?.stage === 'blocked';
    const projects = new Map();
    if (binding.role === 'admin') {
      for (const task of open) {
        const totals = projects.get(task.project) || { todo: 0, doing: 0, blocked: 0 };
        totals[task.status]++;
        if (blocked(task)) totals.blocked++;
        projects.set(task.project, totals);
      }
    }
    return [
      `${binding.role === 'project' ? core.getProject(binding.project_id)?.name : '全局'}状态`,
      `待办 ${open.filter(task => task.status === 'todo').length} · 进行中 ${open.filter(task => task.status === 'doing').length} · 待澄清 ${open.filter(task => !task.dev_ready).length}`,
      `待决 ${decisions.length} · 待验收 ${deliveries.length} · 运行中 Agent ${open.reduce((count, task) => count + core.openTurnsForTask(task.id).length, 0)}`,
      `阻塞 ${open.filter(blocked).length}`,
      ...[...projects].map(([name, totals]) =>
        `${name} · 待办 ${totals.todo} · 进行中 ${totals.doing} · 阻塞 ${totals.blocked}`)
    ].join('\n');
  }

  function acceptMessage(session, event) {
    if (session !== active) return Promise.resolve();
    const message = event?.message;
    const sender = event?.sender;
    if (!message?.message_id || !message.chat_id || sender?.sender_type !== 'user') return Promise.resolve();
    // 同一话题的回复按顺序处理，其他话题可以并行。
    const group = [message.chat_id, message.thread_id || message.root_id || message.parent_id || message.message_id].join(':');
    const pending = (inbound.get(group) || Promise.resolve())
      .then(() => handleMessage(session, message, sender.sender_id?.open_id))
      .catch(e => { if (session === active) report(e, session.cfg); })
      .finally(() => { if (inbound.get(group) === pending) inbound.delete(group); });
    inbound.set(group, pending);
    return pending;
  }

  async function handleMessage(session, message, openId) {
    if (session !== active) return;
    const cfg = settings();
    const { message_id: messageId, chat_id: chatId, thread_id, root_id, parent_id } = message;
    const eventKey = 'msg:' + messageId;
    if (!claim(eventKey, 'message') || !allowed(cfg, openId)) return;
    let binding;
    if (message.chat_type === 'p2p') {
      if (!cfg.dm_enabled) return;
      binding = { role: 'personal', trigger_mode: 'all' };
      rememberDM(chatId);
      if (!cfg.owner_open_id) core.saveSettings({ feishu: { owner_open_id: openId } });
    } else {
      binding = core.getFeishuBinding(chatId);
      if (!['project', 'admin'].includes(binding?.role)) return;
    }
    const linked = core.getFeishuThread(chatId, [thread_id, root_id, parent_id]);
    const mentioned = !!session.bot?.open_id && message.mentions?.some(item => item.id?.open_id === session.bot.open_id);
    if (!mentioned && binding.trigger_mode !== 'all' && !(linked && binding.trigger_mode === 'thread_auto')) return;
    stats.received++;
    const parsed = parseMessage(message);
    if (!parsed || (!parsed.text && !parsed.resources.length)) return;

    const keys = [thread_id, root_id, messageId];
    const target = { chatId, root: linked?.root_message_id || root_id || messageId };
    const reply = text => send(session, target, 'text', { text: shorten(text, 10000) });
    const source = { channel: 'feishu', open_id: openId, chat_id: chatId, message_id: messageId };
    let text = parsed.text;
    try {
      let task = linked ? core.getTask(linked.task_id) : null;
      if (!linked) {
        const answer = query(text.toLowerCase(), binding);
        if (answer !== null && !parsed.resources.length) return await reply(answer);
        const explicit = text.match(/^T-(\d+)(?:\s+([\s\S]*))?$/i);
        if (explicit) {
          task = scopedTasks(binding).find(item => item.seq_no === Number(explicit[1]));
          if (!task) return await reply('找不到该任务，或它不在当前会话的项目中。');
          text = explicit[2]?.trim() || (parsed.resources.length ? '' : '状态');
        }
      }
      if ((linked || task) && !inScope(task, binding)) return await reply('这张任务已归档、合并或移出当前项目。');
      let projectId = binding.project_id;
      if (!task && !projectId && text.startsWith('#')) {
        const named = core.listProjects().map(project => project.name)
          .filter(name => text === '#' + name || text.startsWith('#' + name + ' '))
          .sort((a, b) => b.length - a.length)[0];
        const match = named ? [text, named, text.slice(named.length + 1)] : text.match(/^#(\S+)(?:\s+([\s\S]*))?$/);
        if (match) {
          const project = core.findProject(match[1]);
          if (!project || project.archived_at) return await reply('找不到项目「' + match[1] + '」。');
          projectId = project.id;
          text = (match[2] || '').trim();
        }
      }
      const authorized = () => {
        if (session !== active) return false;
        const current = settings();
        if (!allowed(current, openId)) return false;
        if (binding.role === 'personal') return current.dm_enabled;
        const currentBinding = core.getFeishuBinding(chatId);
        return currentBinding?.role === binding.role && currentBinding.project_id === binding.project_id;
      };
      const files = await saveResources(session, messageId, parsed.resources, authorized);
      if (!files || !authorized()) return;
      if (task) {
        task = core.getTask(task.id);
        if (!inScope(task, binding)) return;
        bind(task.id, chatId, keys, target.root);
        target.taskId = task.id;
        core.setFeishuEventTask(eventKey, task.id);
        const command = text.toLowerCase();
        if (!files.images.length && !files.files.length && ['状态', 'status'].includes(command)) {
          return await reply(taskStatus(task));
        }
        const forward = text.match(/^\/(plan|dev)(?:\s+([\s\S]*))?$/i);
        if (forward) {
          if (!forward[2]?.trim()) return await reply('请在指令后填写要转交的内容。');
          if (files.images.length || files.files.length) return await reply('请先将附件作为普通回复补充，再用指令转交文字。');
          return await reply(forwardToSession(task, forward[1].toLowerCase(), forward[2].trim(), source));
        }
        const result = await services.replyToTask({ taskId: task.id, text, ...files }, {
          source, projectId, isActive: authorized
        });
        if (authorized()) return await reply(result.body.reply || result.body.error);
        return;
      }
      if (!text && !files.images.length && !files.files.length) return await reply('请补充需求正文或发送附件。');
      const auto = core.loadSettings().classify && !!queue;
      const kind = files.files.length ? (files.images.length ? 'mixed' : 'file')
        : files.images.length ? (text ? 'image_text' : 'image') : 'text';
      task = core.conn().tx(() => {
        const created = core.add({
          title: shorten(text.split('\n')[0] || files.files[0]?.original || '飞书图片', 120),
          text, ...files, kind, project_id: projectId, note: '飞书发送者 ' + openId,
          source: 'feishu:' + binding.role, feishuSource: source, classify_state: auto ? 'pending' : 'off'
        });
        bind(created.id, chatId, keys, target.root);
        core.setFeishuEventTask(eventKey, created.id);
        return created;
      });
      target.taskId = task.id;
      const confirmation = reply(`已收下 ${taskLabel(task)}（${task.project}）。直接回复本消息可继续补充或讨论。`);
      confirming.set(task.id, confirmation);
      if (auto) {
        queue.enqueue(task.id, { keepProject: !!projectId }).catch(e => {
          if (active === session) report(e, session.cfg);
        });
      }
      try { await confirmation; } finally { confirming.delete(task.id); }
    } catch (e) {
      if (session !== active) return;
      report(e, session.cfg);
      try { await reply('处理失败：' + error); } catch (replyError) { report(replyError, session.cfg); }
    }
  }

  function forwardToSession(task, role, text, source) {
    const session = core.listSessions(task.id).filter(item => item.role === role && item.slot !== 'plan_peer')
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    if (!session) return '还没有对应的 Agent 会话，请在 Cabinet 中先创建。';
    services.sendToSession(session, text);
    core.pushMessage(task.id, { role: 'user', text: `/${role} ${text}`, source });
    return '已转交给' + (role === 'plan' ? '规划' : '开发') + '会话。';
  }

  function destinations(task, cfg, { decision, alert }) {
    const result = new Map();
    const bindings = core.listFeishuBindings();
    const chats = new Map(bindings.map(binding => [binding.chat_id, binding]));
    const threads = core.listFeishuThreads(task.id);
    function add(chatId) {
      const thread = threads.find(item => item.chat_id === chatId);
      result.set(chatId, { chatId, root: thread?.root_message_id });
    }
    const project = bindings.find(binding => binding.role === 'project' && binding.project_id === task.project_id && binding.notify_enabled);
    const isDestination = thread => {
      const binding = chats.get(thread.chat_id);
      return binding?.notify_enabled && inScope(task, binding) &&
        (binding.role === 'admin' || binding.role === 'project' || (binding.role === 'personal' && cfg.dm_enabled));
    };
    const originId = task.payload?.source?.chat_id;
    const original = threads.find(thread => thread.chat_id === originId && isDestination(thread))
      || threads.slice().sort((a, b) => a.created_at.localeCompare(b.created_at)).find(isDestination);
    if (project) add(project.chat_id);
    else if (original) add(original.chat_id);
    else if (cfg.dm_enabled && cfg.owner_open_id) result.set(cfg.owner_open_id, { openId: cfg.owner_open_id });
    for (const group of bindings) {
      if (group.role === 'admin' && group.notify_enabled && (alert || (decision && group.notify_decisions))) add(group.chat_id);
    }
    return result;
  }

  function currentVersion(task) {
    const project = core.getProject(task.project_id);
    return project ? requirementHash(task, project, { filesDir: core.filesDir, imagesDir: core.imagesDir }) : '';
  }

  function decisionLines(decision) {
    return [decision.question, decision.recommendation && '推荐：' + decision.recommendation,
      Object.keys(decision.evidence || {}).length && '证据：' + shorten(JSON.stringify(decision.evidence)),
      ...decision.options.filter(option => option.impact).map(option => `${option.label} · ${shorten(option.impact, 200)}`)];
  }

  function notification(event, task) {
    const { type, details, decision, artifactId } = event;
    const version = () => ({
      taskId: task.id, contextVersion: core.getTaskContext(task.id)?.version || 0,
      requirementVersion: currentVersion(task)
    });
    if (type === 'decisionCreated') {
      if (!OPEN_DECISIONS.includes(core.getDecision(decision.id)?.status)) return null;
      const value = { ...version(), kind: 'decision_resolve', decisionId: decision.id };
      const buttons = decision.options.map(option => [option.label, { ...value, optionId: option.id }]);
      buttons.push(['暂缓', { ...value, kind: 'decision_defer' }]);
      return { id: decision.id, decision: true, card: card('待你决策 · ' + taskLabel(task),
        [task.project, ...decisionLines(decision)], buttons) };
    }
    if (type === 'planReviewed') {
      const value = { ...version(), kind: 'plan_gate', artifactId, planTurnId: details.plan_turn_id };
      const buttons = details.state === 'ready' ? [
        ['拍板并开始开发', value], ['去应用内细看', { ...value, kind: 'view' }]
      ] : [];
      return { id: artifactId, alert: details.state === 'blocked', decision: details.state === 'ready',
        card: card('方案审阅 · ' + taskLabel(task), [task.project, details.message, `审阅 ${details.rounds} 轮`,
          shorten(details.review?.summary), ...optionalLines(details.review)], buttons) };
    }
    if (type === 'deliveryRecorded') {
      const delivery = autopilot.delivery(task.id);
      if (delivery?.id !== artifactId) return null;
      const value = { ...version(), artifactId };
      const buttons = delivery.state === 'ready' ? [
        ['确认验收签收', { ...value, kind: 'delivery_sign_off' }], ['留待应用内处理', { ...value, kind: 'view' }]
      ] : ['test_failed', 'changes_requested'].includes(delivery.state)
        ? [['打回再修一轮', { ...value, kind: 'delivery_rework' }]] : [];
      const test = delivery.test;
      return { id: artifactId, alert: delivery.state !== 'ready', card: card('交付验收 · ' + taskLabel(task),
        [task.project, DELIVERY_STATUS[delivery.state], delivery.message, `互搏 ${delivery.rounds || 0} 轮 · 改动 ${delivery.files.length} 个文件`,
          test ? `测试 ${test.command || ''} · 退出码 ${test.exitCode ?? '未知'}` : '暂无测试证据',
          shorten(delivery.test_log), shorten(delivery.summary), ...optionalLines(delivery.review),
          ...(delivery.review?.need_decision || []).map(item => '待决：' + item.question)], buttons) };
    }
    if (type === 'classifyDone' && !task.dev_ready && task.dev_gaps.length) {
      return { id: task.updated_at, text: [taskLabel(task) + ' 待澄清', ...task.dev_gaps.map(gap => '• ' + gap)].join('\n') };
    }
    if (type === 'blocked' || type === 'progress') {
      return { alert: type === 'blocked', text: taskLabel(task) + '\n' + event.text };
    }
    return null;
  }

  function optionalLines(review) {
    return (review?.optional || []).map(item => '建议：' + (item.summary || item));
  }

  async function notify(session, event) {
    await confirming.get(event.taskId)?.catch(() => {});
    if (active !== session) return;
    const cfg = settings();
    if (cfg.notify_level === 'off' || (event.type === 'progress' && cfg.notify_level !== 'all')) return;
    const task = core.getTask(event.taskId);
    if (!usable(task)) return;
    const payload = notification(event, task);
    if (!payload) return;
    const targets = destinations(task, cfg, payload);
    await Promise.all([...targets].map(async ([destination, target]) => {
      const uuid = payload.id ? digest([event.type, task.id, payload.id, destination]).slice(0, 32) : undefined;
      const key = uuid && 'push:' + uuid;
      if (key && !claim(key, 'card', task.id)) return;
      try {
        await send(session, { ...target, taskId: task.id, uuid },
          payload.card ? 'interactive' : 'text', payload.card || { text: shorten(payload.text, 10000) });
      } catch (e) {
        if (active === session) {
          if (key) core.releaseFeishuEvent(key);
          report(e, session.cfg);
        }
      }
    }));
  }

  function acceptCardAction(session, event) {
    if (active !== session) return {};
    try { return handleCardAction(session, event); }
    catch (e) {
      report(e, session.cfg);
      return toast('处理失败，请在 Cabinet 中核对。', 'error');
    }
  }

  function handleCardAction(session, event) {
    const { event_id: eventId, operator, context, action, token } = event || {};
    const messageId = context?.open_message_id || event?.open_message_id;
    const chatId = context?.open_chat_id || event?.open_chat_id;
    const openId = operator?.open_id;
    const value = action?.value;
    const cfg = settings();
    if (!allowed(cfg, openId)) return toast('没有操作权限。', 'error');
    if (!messageId || !chatId || !value?.taskId) return toast('找不到原消息，请在 Cabinet 中处理。');
    const binding = core.getFeishuBinding(chatId);
    const thread = core.getFeishuThread(chatId, [messageId]);
    const task = core.getTask(value.taskId);
    if (!binding || binding.role === 'ignored' || (binding.role === 'personal' && !cfg.dm_enabled)
      || thread?.task_id !== value.taskId || !inScope(task, binding)) return toast('当前会话无法操作这张任务。', 'error');
    if (value.kind === 'view') return toast('请在 Cabinet 中打开 ' + task.no + ' 查看详情。');
    const key = 'evt:' + (eventId || digest([messageId, openId, value]));
    if (!claim(key, 'card', task.id)) return toast('此操作已收到。');
    stats.actions++;

    const refresh = (text, type = 'info') => {
      const decision = value.decisionId && core.getDecision(value.decisionId);
      const selected = decision?.options.find(option => option.id === decision.selected_option_id);
      const lines = [task.project, text, decision?.question, selected && '已选：' + selected.label];
      const updated = card('处理结果 · ' + taskLabel(task), lines);
      // ACK 必须先于 token 更新，也不能等待外网 PATCH。
      setImmediate(async () => {
        if (active !== session) return;
        try { await session.transport.patchCard({ messageId, card: updated }); }
        catch (e) {
          if (active !== session) return;
          report(e, session.cfg);
          if (token) {
            try { await session.transport.updateCardByToken({ token, card: updated }); }
            catch (fallbackError) { if (active === session) report(fallbackError, session.cfg); }
          }
        }
      });
      return toast(text, type);
    };
    const contextVersion = core.getTaskContext(task.id)?.version || 0;
    const note = '飞书操作者 ' + openId;
    const versionChanged = () => value.contextVersion !== contextVersion || value.requirementVersion !== currentVersion(task);
    if (value.kind === 'decision_resolve' || value.kind === 'decision_defer') {
      const decision = core.getDecision(value.decisionId);
      if (!decision || decision.task_id !== task.id) return refresh('决策已不存在。', 'warning');
      if (!OPEN_DECISIONS.includes(decision.status)) {
        return refresh(decision.status === 'resolved' ? '决策已处理。' : '决策已失效。', 'warning');
      }
      if (value.kind === 'decision_defer') {
        if (versionChanged() || decision.context_version !== contextVersion) {
          return refresh('决策依据已变化，请在 Cabinet 中核对。', 'warning');
        }
        if (decision.status !== 'deferred') core.transitionDecision(decision.id, 'defer', note);
        return refresh('已暂缓，请在 Cabinet 中继续处理。');
      }
      const { status, body } = services.resolveDecision(decision.id, { optionId: value.optionId, note }, value);
      if (status < 300) return refresh('决策已处理。', 'success');
      return status === 409 || !OPEN_DECISIONS.includes(body.decision?.status)
        ? refresh(body.error, 'warning') : toast(body.error, 'error');
    }

    if (versionChanged() || task.status === 'done') return refresh('任务版本已变化或已处理，请在 Cabinet 中核对。', 'warning');
    if (value.kind === 'plan_gate') {
      const plan = autopilot.planReview(task.id);
      if (plan?.id !== value.artifactId || plan.state !== 'ready' || plan.plan_turn_id !== value.planTurnId
        || plan.context_version !== contextVersion || (plan.requirement_hash && plan.requirement_hash !== value.requirementVersion)) {
        return refresh('方案已变化，请核对最新审阅结果。', 'warning');
      }
      try {
        autopilot.dispatch(task.id, { role: 'dev', planTurnId: plan.plan_turn_id, note,
          classified: () => queue?.pendingTask?.(task.id) });
      } catch (e) { return toast(safeError(e, session.cfg), 'error'); }
      return refresh('已拍板，开发已启动。', 'success');
    }

    if (!['delivery_sign_off', 'delivery_rework'].includes(value.kind)) return toast('未知操作。', 'error');
    const delivery = autopilot.delivery(task.id);
    const latestDev = delivery?.dev_session_id && core.listTurns(delivery.dev_session_id, 1)[0];
    if (delivery?.id !== value.artifactId || delivery.context_version !== contextVersion
      || (latestDev && latestDev.id !== delivery.turn_id)) {
      return refresh('交付单已变化，请核对最新交付。', 'warning');
    }
    const actionKey = 'delivery:' + delivery.id;
    if (!claim(actionKey, 'card', task.id)) return refresh('交付单已处理。', 'warning');
    try {
      if (value.kind === 'delivery_sign_off' && delivery.state === 'ready') {
        autopilot.signOff(task.id, delivery.id, note);
        return refresh('交付已签收。', 'success');
      }
      if (value.kind === 'delivery_rework' && ['test_failed', 'changes_requested'].includes(delivery.state)) {
        autopilot.rework(task.id, {
          note: [note + ' 请求重新修订', delivery.message || delivery.review?.summary].filter(Boolean).join('\n'),
          includeTestFailure: true,
          reviewItems: (delivery.review?.items || []).filter(item => item.severity === 'blocker').map(item => item.id)
        });
        return refresh('已打回开发会话。', 'success');
      }
      core.releaseFeishuEvent(actionKey);
      return refresh('交付状态已变化，请在 Cabinet 中核对。', 'warning');
    } catch (e) {
      core.releaseFeishuEvent(actionKey);
      return toast(safeError(e, session.cfg), 'error');
    }
  }

  const unsubscribe = core.onTaskActivity(event => {
    const session = active;
    if (!session?.transport || state !== 'connected') return;
    void notify(session, event).catch(e => { if (active === session) report(e, session.cfg); });
  });

  function stop() {
    if (shutdown) return shutdown;
    closed = true;
    unsubscribe();
    state = 'disconnected';
    shutdown = disconnect();
    return shutdown;
  }

  return { reload, stop, status, testConnection, listChats };
}
