// 官方 SDK 适配层。凭据、连接和 API 数据形状在这里收口。
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const NETWORK_ERRORS = new Set([
  'ERR_NETWORK', 'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND'
]);

function checked(result) {
  if (result?.code !== undefined && result.code !== 0) {
    const error = new Error(`飞书接口返回 ${result.code}：${result.msg || '请求失败'}`);
    error.feishuCode = result.code;
    throw error;
  }
  return result;
}

const PUBLIC_READ_SHARE = new Set(['anyone_readable', 'anyone_editable']);
const READ_PERMS = new Set(['view', 'edit', 'full_access']);

function formatDocError(error) {
  const data = error?.response?.data;
  const code = Number(data?.code ?? error?.feishuCode);
  const status = Number(error?.response?.status);
  if (code === 99991672) {
    return '应用缺少飞书文档只读权限（请确认已开通 docx:document:readonly / wiki:wiki:readonly / docs:permission.setting:readonly / docs:permission.member:readonly 并发布版本）';
  }
  if (code === 1770032 || code === 131006 || status === 403) {
    return '机器人无权访问该文档（请由文档所有者核对当前会话及机器人的阅读权限）';
  }
  if (code === 1770002 || code === 131005 || status === 404) {
    return '文档不存在或已被删除';
  }
  return String(data?.msg || error?.message || '无法读取飞书文档');
}

function isMissingScopeError(error) {
  return Number(error?.response?.data?.code ?? error?.feishuCode) === 99991672;
}

export async function createFeishuTransport(settings) {
  const {
    Client, WSClient, EventDispatcher, Domain, DefaultCache, LoggerLevel, defaultHttpInstance
  } = await import('@larksuiteoapi/node-sdk');
  const controller = new AbortController();
  const { signal } = controller;
  const request = options => defaultHttpInstance.request({ timeout: 8000, signal, ...options });
  const config = {
    appId: settings.app_id,
    appSecret: settings.app_secret,
    domain: settings.domain === 'lark' ? Domain.Lark : Domain.Feishu,
    httpInstance: {
      request,
      post: (url, data, options) => request({ ...options, url, data, method: 'POST' })
    },
    loggerLevel: LoggerLevel.fatal,
    logger: { fatal() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {} }
  };
  // SDK 的默认 token cache 按 App ID 共享。独立 cache 确保测试新密钥会实际换 token。
  const client = new Client({ ...config, cache: new DefaultCache() });
  const { chat, chatMembers, message, messageResource, messageReaction, image, file } = client.im.v1;
  let ws;

  async function api(call) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return checked(await call());
      } catch (error) {
        const status = error.response?.status;
        const transient = status >= 500 || (!status && NETWORK_ERRORS.has(error.code));
        if (attempt || !transient || signal.aborted) throw error;
        await delay(250, undefined, { signal });
      }
    }
  }

  async function testConnection() {
    // 该端点没有生成的命名方法。Client.request 自动携带租户 token。
    const result = await api(() => client.request({ url: '/open-apis/bot/v3/info', method: 'GET' }));
    if (!result?.bot?.open_id) throw new Error('飞书应用未返回机器人身份，请确认已启用机器人');
    return { open_id: result.bot.open_id, name: result.bot.app_name || '飞书机器人' };
  }

  async function start({ onMessage, onCardAction, onStatus }) {
    onStatus('connecting');
    const bot = await testConnection();
    signal.throwIfAborted();
    const eventDispatcher = new EventDispatcher(config).register({
      // 先确认收到事件，留出时间为模型对话及附件下载异步处理。
      'im.message.receive_v1': event => { void onMessage(event); },
      'card.action.trigger': onCardAction
    });
    ws = new WSClient({
      ...config,
      handshakeTimeoutMs: 8000,
      onReady: () => onStatus('connected', { bot }),
      onReconnecting: () => onStatus('connecting', { bot }),
      onReconnected: () => onStatus('connected', { bot }),
      onError: error => onStatus('error', { error, bot })
    });
    await ws.start({ eventDispatcher });
  }

  function stop() {
    controller.abort();
    ws?.close();
    ws = undefined;
  }

  async function listChats() {
    const groups = [];
    let pageToken;
    do {
      const { data } = await api(() => chat.list({ params: { page_size: 100, page_token: pageToken } }));
      for (const item of data?.items || []) {
        if (!item.chat_id || item.chat_mode === 'p2p' || (item.chat_status && item.chat_status !== 'normal')) continue;
        groups.push({
          chat_id: item.chat_id,
          name: item.name || '',
          chat_mode: item.chat_mode || 'group',
          description: item.description || ''
        });
      }
      const next = data?.has_more ? data.page_token : undefined;
      if (!next || next === pageToken) break;
      pageToken = next;
    } while (pageToken);
    return groups;
  }

  async function listChatMembers({ chatId }) {
    const items = [];
    let pageToken;
    try {
      for (let page = 0; page < 5; page++) {
        const { data } = await api(() => chatMembers.get({
          path: { chat_id: chatId },
          params: { member_id_type: 'open_id', page_size: 100, page_token: pageToken }
        }));
        for (const { member_id, name } of data?.items || []) {
          if (member_id && name) items.push({ open_id: member_id, name });
        }
        const next = data?.has_more ? data.page_token : undefined;
        if (!next || next === pageToken) break;
        pageToken = next;
      }
      return { ok: true, items };
    } catch (e) {
      return { ok: false, reason: e?.response?.data?.msg || e?.message || '无法读取群成员' };
    }
  }

  async function sendMessage({ receiveIdType, receiveId, msgType, content, uuid = randomUUID() }) {
    const result = await api(() => message.create({
      params: { receive_id_type: receiveIdType },
      data: { receive_id: receiveId, msg_type: msgType, content: JSON.stringify(content), uuid }
    }));
    return result.data;
  }

  async function replyMessage({ messageId, msgType, content, replyInThread = false, uuid = randomUUID() }) {
    const result = await api(() => message.reply({
      path: { message_id: messageId },
      data: { msg_type: msgType, content: JSON.stringify(content), reply_in_thread: replyInThread, uuid }
    }));
    return result.data;
  }

  function uploadBytes(bytes, limit) {
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > limit * 1024 * 1024) {
      throw new Error(`上传内容为空、类型无效或超过 ${limit}MB`);
    }
    return Buffer.from(bytes);
  }

  async function uploadImage({ bytes, fileName }) {
    const data = { image_type: 'message', image: uploadBytes(bytes, 10) };
    const result = await api(() => image.create({ data }));
    const image_key = result?.image_key || result?.data?.image_key;
    if (!image_key) throw new Error('飞书未返回图片 key');
    return { image_key };
  }

  async function uploadFile({ bytes, fileName, fileType }) {
    const types = { '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt' };
    const data = { file_type: fileType ?? types[path.extname(fileName).toLowerCase()] ?? 'stream',
      file_name: fileName, file: uploadBytes(bytes, 30) };
    const result = await api(() => file.create({ data }));
    const file_key = result?.file_key || result?.data?.file_key;
    if (!file_key) throw new Error('飞书未返回文件 key');
    return { file_key };
  }

  async function listMessages({ chatId, threadId, startTimeSec, endTimeSec, pageSize = 25 }) {
    try {
      const { data } = await api(() => message.list({ params: {
        container_id_type: threadId ? 'thread' : 'chat', container_id: threadId || chatId,
        start_time: threadId || startTimeSec == null ? undefined : String(startTimeSec),
        end_time: threadId || endTimeSec == null ? undefined : String(endTimeSec),
        sort_type: 'ByCreateTimeDesc', page_size: pageSize, with_sender_name: true
      } }));
      const items = (data?.items || []).sort((a, b) => Number(a.create_time) - Number(b.create_time));
      return { ok: true, items, hasMore: !!data?.has_more };
    } catch (e) {
      return { ok: false, reason: e.response?.data?.msg || e.message };
    }
  }

  async function getMessage({ messageId }) {
    const { data } = await api(() => message.get({
      path: { message_id: messageId }, params: { with_sender_name: true }
    }));
    return data?.items?.find(item => item.message_id === messageId) || null;
  }

  async function addReaction({ messageId, emojiType = 'GoGoGo' }) {
    const { data } = await api(() => messageReaction.create({
      path: { message_id: messageId }, data: { reaction_type: { emoji_type: emojiType } }
    }));
    return data?.reaction_id;
  }

  async function deleteReaction({ messageId, reactionId }) {
    await api(() => messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } }));
  }

  async function patchCard({ messageId, card }) {
    await api(() => message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } }));
  }

  async function updateCardByToken({ token, card }) {
    await api(() => client.request({
      url: '/open-apis/interactive/v1/card/update', method: 'POST', data: { token, card }
    }));
  }

  function downloadMessageResource({ messageId, fileKey, type }) {
    return api(async () => {
      const resource = await messageResource.get({
        path: { message_id: messageId, file_key: fileKey }, params: { type }
      });
      const limit = (type === 'image' ? 12 : 25) * 1024 * 1024;
      const stream = resource.getReadableStream();
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > limit) throw new Error(type === 'image' ? '图片太大（>12MB）' : '附件太大（>25MB）');
          chunks.push(chunk);
        }
      } finally {
        stream.destroy();
      }
      return { bytes: Buffer.concat(chunks, size), contentType: resource.headers?.['content-type'] || '' };
    });
  }

  async function verifyDocAccess({ type, token, chatId, chatMode, openId }) {
    if (!openId) return { ok: false, reason: '缺少发言人身份，已拒绝读取飞书文档' };
    const isDm = chatMode === 'p2p';
    if (!isDm && !chatId) return { ok: false, reason: '缺少目标群身份，已拒绝读取飞书文档' };
    let missingScope = false;
    try {
      const pub = await api(() => client.drive.v2.permissionPublic.get({ path: { token }, params: { type } }));
      const permission = pub?.data?.permission_public;
      // Tenant-only links and public wiki spaces do not prove that the recipient
      // (especially an external group or a document owned by another tenant) can read.
      // Accept genuinely public links only when external access is explicitly open.
      if (PUBLIC_READ_SHARE.has(permission?.link_share_entity)
          && permission.external_access_entity === 'open') return { ok: true };
    } catch (e) {
      if (isMissingScopeError(e)) missingScope = true;
    }
    try {
      const members = await api(() => client.drive.v1.permissionMember.list({ path: { token }, params: { type } }));
      const items = Array.isArray(members?.data?.items) ? members.data.items : [];
      const matched = items.some(item => READ_PERMS.has(item?.perm) && (isDm
        ? (item?.member_type === 'openid' && item?.member_id === openId)
        : (item?.member_type === 'openchat' && item?.member_id === chatId)));
      if (matched) return { ok: true };
    } catch (e) {
      if (isMissingScopeError(e)) missingScope = true;
    }
    if (missingScope) {
      return {
        ok: false,
        reason: '应用缺少文档权限校验所需只读权限（请开通 docs:permission.setting:readonly / docs:permission.member:readonly 并发布版本）'
      };
    }
    return {
      ok: false,
      reason: isDm
        ? '无法确认你对该文档的阅读权限，已拒绝读取（请联系文档所有者确认并授予你本人的阅读权限）'
        : '无法确认当前群聊对该文档的阅读权限，已拒绝读取（请联系文档所有者确认并授予当前群聊的阅读权限）'
    };
  }

  async function readDoc({ kind, token, chatId, chatMode, openId }) {
    try {
      let docToken = token;
      let title = '';
      if (kind === 'wiki') {
        const { data } = await api(() => client.wiki.v2.space.getNode({ params: { token } }));
        const node = data?.node;
        if (!node?.obj_token) return { ok: false, reason: '无法解析知识库节点' };
        title = String(node.title || '');
        if (node.obj_type !== 'docx') {
          return { ok: false, reason: `暂不支持读取知识库中的 ${node.obj_type || '未知'} 类型文档（目前仅支持云文档 docx）` };
        }
        docToken = node.obj_token;
      }
      const access = await verifyDocAccess({
        type: kind === 'wiki' ? 'wiki' : 'docx',
        token: kind === 'wiki' ? token : docToken,
        chatId, chatMode, openId
      });
      if (!access.ok) return access;
      const raw = await api(() => client.docx.v1.document.rawContent({ path: { document_id: docToken } }));
      if (!title) {
        const meta = await api(() => client.docx.v1.document.get({ path: { document_id: docToken } })).catch(() => null);
        title = String(meta?.data?.document?.title || '');
      }
      return { ok: true, title, content: String(raw?.data?.content || ''), documentId: docToken };
    } catch (e) {
      return { ok: false, reason: formatDocError(e) };
    }
  }

  return { start, stop, testConnection, listChats, sendMessage, replyMessage, patchCard, updateCardByToken,
    listChatMembers, listMessages, getMessage, addReaction, deleteReaction, downloadMessageResource,
    uploadImage, uploadFile, readDoc };
}
