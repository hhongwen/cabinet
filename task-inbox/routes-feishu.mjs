export async function handleFeishuRoutes(req, res, p, {
  core, feishuBridge, json, readBody, FEISHU_DM_DEFAULT, publicFeishuSettings
}) {
  if (p === '/api/feishu/status' && req.method === 'GET') {
    return json(res, 200, feishuBridge?.status() || {
      state: 'disabled', bindings: core.listFeishuChatBindings(), ...publicFeishuSettings(core.loadSettings().feishu)
    });
  }
  if (p === '/api/feishu/usage' && req.method === 'GET') return json(res, 200, core.summarizeFeishuUsage());
  if (p === '/api/feishu/test' && req.method === 'POST' && feishuBridge) return json(res, 200, { bot: await feishuBridge.testConnection(await readBody(req)) });
  if (p === '/api/feishu/chats' && req.method === 'GET' && feishuBridge) return json(res, 200, { chats: await feishuBridge.listChats() });
  const match = p.match(/^\/api\/feishu\/bindings\/([^/]+)(\/reset-session|\/agents-md|\/style)?$/);
  if (!match) return false;
  let chatId = decodeURIComponent(match[1]);
  const sub = match[2];
  if (sub === '/agents-md' || sub === '/style') {
    const isAgents = sub === '/agents-md';
    if (!['GET', 'PUT'].includes(req.method)) return json(res, 405, { error: `请使用 GET 或 PUT 编辑 ${isAgents ? 'AGENTS.md' : 'STYLE.md'}` });
    const body = req.method === 'PUT' ? await readBody(req) : null;
    const data = isAgents
      ? (body ? core.saveFeishuAgentsMd(chatId, body.content) : core.getFeishuAgentsMd(chatId))
      : (body ? core.saveFeishuStyle(chatId, body.content ?? body.rules) : core.getFeishuStyle(chatId));
    return data ? json(res, 200, data) : json(res, 404, { error: '会话绑定不存在' });
  }
  if (chatId === FEISHU_DM_DEFAULT) {
    const personalChats = core.listFeishuChatBindings().filter(b => b.role === 'personal');
    if (personalChats.length !== 1) return json(res, 409, { error: '已有多个私聊，请刷新后选择对应会话' });
    chatId = personalChats[0].chat_id;
  }
  const current = core.getFeishuBinding(chatId);
  const personal = chatId === FEISHU_DM_DEFAULT || current?.role === 'personal';
  if (sub) {
    if (req.method !== 'POST') return json(res, 405, { error: '请使用 POST 重置会话' });
    const binding = core.resetFeishuSession(chatId)
      || (chatId === FEISHU_DM_DEFAULT && core.listFeishuChatBindings().find(r => r.chat_id === chatId));
    return binding ? json(res, 200, { binding }) : json(res, 404, { error: '会话绑定不存在' });
  }
  if (req.method === 'PUT') {
    const body = await readBody(req);
    if (personal) {
      const { chat_agent, chat_model, chat_effort, allow_web_search } = { ...current, ...body };
      return json(res, 200, { binding: core.saveFeishuBinding(chatId, { chat_agent, chat_model, chat_effort, allow_web_search, role: 'personal', chat_mode: 'p2p' }) });
    }
    if (!['project', 'admin', 'chat', 'ignored'].includes(body.role ?? current?.role)) return json(res, 400, { error: '未知群角色' });
    try {
      return json(res, 200, { binding: core.saveFeishuBinding(chatId, body) });
    } catch (e) {
      if (e.code === 'ECONFLICT') return json(res, 409, { error: e.message });
      throw e;
    }
  }
  if (req.method === 'DELETE') {
    return personal ? json(res, 400, { error: '私聊会话可重置' }) : json(res, 200, { removed: core.removeFeishuBinding(chatId) });
  }
  return false;
}
