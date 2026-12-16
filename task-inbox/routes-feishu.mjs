// routes-feishu.mjs — 飞书状态、用量、群列表与会话绑定/AGENTS.md/STYLE.md 路由。

export async function handleFeishuRoutes(req, res, p, {
  core, feishuBridge, json, readBody, FEISHU_DM_DEFAULT, publicFeishuSettings
}) {
      if (p === '/api/feishu/status' && req.method === 'GET') {
        return json(res, 200, feishuBridge?.status() || {
          state: 'disabled', bindings: core.listFeishuChatBindings(),
          ...publicFeishuSettings(core.loadSettings().feishu)
        });
      }
      if (p === '/api/feishu/usage' && req.method === 'GET') {
        return json(res, 200, core.summarizeFeishuUsage());
      }
      if (p === '/api/feishu/test' && req.method === 'POST' && feishuBridge) {
        return json(res, 200, { bot: await feishuBridge.testConnection(await readBody(req)) });
      }
      if (p === '/api/feishu/chats' && req.method === 'GET' && feishuBridge) {
        return json(res, 200, { chats: await feishuBridge.listChats() });
      }
      const feishuBinding = p.match(/^\/api\/feishu\/bindings\/([^/]+)(\/reset-session|\/agents-md|\/style)?$/);
      if (feishuBinding) {
        let chatId = decodeURIComponent(feishuBinding[1]);
        if (feishuBinding[2] === '/agents-md') {
          let agents;
          if (req.method === 'GET') agents = core.getFeishuAgentsMd(chatId);
          else if (req.method === 'PUT') agents = core.saveFeishuAgentsMd(chatId, (await readBody(req)).content);
          else return json(res, 405, { error: '请使用 GET 或 PUT 编辑 AGENTS.md' });
          return agents ? json(res, 200, agents) : json(res, 404, { error: '会话绑定不存在' });
        }
        if (feishuBinding[2] === '/style') {
          let style;
          if (req.method === 'GET') style = core.getFeishuStyle(chatId);
          else if (req.method === 'PUT') {
            const body = await readBody(req);
            style = core.saveFeishuStyle(chatId, body.content ?? body.rules);
          } else return json(res, 405, { error: '请使用 GET 或 PUT 编辑 STYLE.md' });
          return style ? json(res, 200, style) : json(res, 404, { error: '会话绑定不存在' });
        }
        if (chatId === FEISHU_DM_DEFAULT) {
          const personalChats = core.listFeishuChatBindings().filter(binding => binding.role === 'personal');
          if (personalChats.length === 1) chatId = personalChats[0].chat_id;
          else return json(res, 409, { error: '已有多个私聊，请刷新后选择对应会话' });
        }
        const current = core.getFeishuBinding(chatId);
        const personal = chatId === FEISHU_DM_DEFAULT || current?.role === 'personal';
        if (feishuBinding[2]) {
          if (req.method === 'POST') {
            const binding = core.resetFeishuSession(chatId)
              || (chatId === FEISHU_DM_DEFAULT && core.listFeishuChatBindings().find(row => row.chat_id === chatId));
            return binding ? json(res, 200, { binding }) : json(res, 404, { error: '会话绑定不存在' });
          }
          return json(res, 405, { error: '请使用 POST 重置会话' });
        }
        if (req.method === 'PUT') {
          const body = await readBody(req);
          if (personal) {
            const { chat_agent, chat_model, chat_effort, allow_web_search } = { ...current, ...body };
            return json(res, 200, { binding: core.saveFeishuBinding(chatId, {
              chat_agent, chat_model, chat_effort, allow_web_search, role: 'personal', chat_mode: 'p2p'
            }) });
          }
          if (!['project', 'admin', 'chat', 'ignored'].includes(body.role ?? current?.role)) {
            return json(res, 400, { error: '未知群角色' });
          }
          try {
            return json(res, 200, { binding: core.saveFeishuBinding(chatId, body) });
          } catch (e) {
            if (e.code === 'ECONFLICT') return json(res, 409, { error: e.message });
            throw e;
          }
        }
        if (req.method === 'DELETE') {
          if (personal) return json(res, 400, { error: '私聊会话可重置' });
          return json(res, 200, { removed: core.removeFeishuBinding(chatId) });
        }
      }
  return false;
}
