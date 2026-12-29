import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const NETWORK_ERRORS = new Set([
  'ERR_NETWORK', 'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND'
]);
const PUBLIC_READ_SHARE = new Set(['anyone_readable', 'anyone_editable']);
const READ_PERMS = new Set(['view', 'edit', 'full_access']);
const FILE_TYPES = { '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt' };
const errorCode = e => Number(e?.response?.data?.code ?? e?.feishuCode);
const errMsg = (e, fallback) => String(e?.response?.data?.msg || e?.message || fallback);

function checked(result) {
  if (result?.code !== undefined && result.code !== 0) {
    const error = new Error(`飞书接口返回 ${result.code}：${result.msg || '请求失败'}`);
    error.feishuCode = result.code;
    throw error;
  }
  return result;
}

function formatDocError(error) {
  const code = errorCode(error);
  const status = Number(error?.response?.status);
  if (code === 99991672) {
    return '应用缺少飞书文档只读权限（请确认已开通 docx:document:readonly / wiki:wiki:readonly / docs:permission.setting:readonly / docs:permission.member:readonly 并发布版本）';
  }
  if (code === 1770032 || code === 131006 || status === 403) return '机器人无权访问该文档（请由文档所有者核对当前会话及机器人的阅读权限）';
  if (code === 1770002 || code === 131005 || status === 404) return '文档不存在或已被删除';
  return errMsg(error, '无法读取飞书文档');
}

export async function createFeishuTransport(settings) {
  const { Client, WSClient, EventDispatcher, Domain, DefaultCache, LoggerLevel, defaultHttpInstance } = await import('@larksuiteoapi/node-sdk');
  const controller = new AbortController();
  const { signal } = controller;
  const request = options => defaultHttpInstance.request({ timeout: 8000, signal, ...options });
  const noop = () => {};
  const config = {
    appId: settings.app_id,
    appSecret: settings.app_secret,
    domain: settings.domain === 'lark' ? Domain.Lark : Domain.Feishu,
    httpInstance: { request, post: (url, data, options) => request({ ...options, url, data, method: 'POST' }) },
    loggerLevel: LoggerLevel.fatal,
    logger: { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop }
  };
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

  async function paginate(fetchPage, maxPages = Infinity) {
    const all = [];
    let pageToken;
    for (let page = 0; page < maxPages; page++) {
      const { data } = await api(() => fetchPage(pageToken));
      if (data?.items) all.push(...data.items);
      const next = data?.has_more ? data.page_token : undefined;
      if (!next || next === pageToken) break;
      pageToken = next;
    }
    return all;
  }

  function uploadBytes(bytes, limit) {
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > limit * 1024 * 1024) {
      throw new Error(`上传内容为空、类型无效或超过 ${limit}MB`);
    }
    return Buffer.from(bytes);
  }

  async function uploadMedia(call, keyField, label) {
    const result = await api(call);
    const key = result?.[keyField] || result?.data?.[keyField];
    if (!key) throw new Error(`飞书未返回${label} key`);
    return { [keyField]: key };
  }

  async function testConnection() {
    const result = await api(() => client.request({ url: '/open-apis/bot/v3/info', method: 'GET' }));
    if (!result?.bot?.open_id) throw new Error('飞书应用未返回机器人身份，请确认已启用机器人');
    return { open_id: result.bot.open_id, name: result.bot.app_name || '飞书机器人' };
  }

  async function start({ onMessage, onCardAction, onStatus }) {
    onStatus('connecting');
    const bot = await testConnection();
    signal.throwIfAborted();
    const eventDispatcher = new EventDispatcher(config).register({
      'im.message.receive_v1': event => { void onMessage(event); },
      'card.action.trigger': onCardAction
    });
    ws = new WSClient({
      ...config, handshakeTimeoutMs: 8000,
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
    const items = await paginate(page_token => chat.list({ params: { page_size: 100, page_token } }));
    return items
      .filter(i => i.chat_id && i.chat_mode !== 'p2p' && (!i.chat_status || i.chat_status === 'normal'))
      .map(i => ({ chat_id: i.chat_id, name: i.name || '', chat_mode: i.chat_mode || 'group', description: i.description || '' }));
  }

  async function listChatMembers({ chatId }) {
    try {
      const items = await paginate(page_token => chatMembers.get({
        path: { chat_id: chatId }, params: { member_id_type: 'open_id', page_size: 100, page_token }
      }), 5);
      return { ok: true, items: items.filter(i => i.member_id && i.name).map(i => ({ open_id: i.member_id, name: i.name })) };
    } catch (e) {
      return { ok: false, reason: errMsg(e, '无法读取群成员') };
    }
  }

  const sendMessage = async ({ receiveIdType, receiveId, msgType, content, uuid = randomUUID() }) =>
    (await api(() => message.create({ params: { receive_id_type: receiveIdType }, data: { receive_id: receiveId, msg_type: msgType, content: JSON.stringify(content), uuid } }))).data;

  const replyMessage = async ({ messageId, msgType, content, replyInThread = false, uuid = randomUUID() }) =>
    (await api(() => message.reply({ path: { message_id: messageId }, data: { msg_type: msgType, content: JSON.stringify(content), reply_in_thread: replyInThread, uuid } }))).data;

  const uploadImage = ({ bytes }) => uploadMedia(() => image.create({ data: { image_type: 'message', image: uploadBytes(bytes, 10) } }), 'image_key', '图片');

  const uploadFile = ({ bytes, fileName, fileType }) => uploadMedia(() => file.create({
    data: { file_type: fileType ?? FILE_TYPES[path.extname(fileName).toLowerCase()] ?? 'stream', file_name: fileName, file: uploadBytes(bytes, 30) }
  }), 'file_key', '文件');

  async function listMessages({ chatId, threadId, startTimeSec, endTimeSec, pageSize = 25 }) {
    try {
      const { data } = await api(() => message.list({
        params: {
          container_id_type: threadId ? 'thread' : 'chat', container_id: threadId || chatId,
          start_time: threadId || startTimeSec == null ? undefined : String(startTimeSec),
          end_time: threadId || endTimeSec == null ? undefined : String(endTimeSec),
          sort_type: 'ByCreateTimeDesc', page_size: pageSize, with_sender_name: true
        }
      }));
      return { ok: true, items: (data?.items || []).sort((a, b) => Number(a.create_time) - Number(b.create_time)), hasMore: !!data?.has_more };
    } catch (e) {
      return { ok: false, reason: errMsg(e, '') };
    }
  }

  const getMessage = async ({ messageId }) =>
    (await api(() => message.get({ path: { message_id: messageId }, params: { with_sender_name: true } }))).data?.items?.find(i => i.message_id === messageId) || null;
  const addReaction = async ({ messageId, emojiType = 'GoGoGo' }) =>
    (await api(() => messageReaction.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emojiType } } }))).data?.reaction_id;
  const deleteReaction = ({ messageId, reactionId }) =>
    api(() => messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } }));
  const patchCard = ({ messageId, card }) =>
    api(() => message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } }));
  const updateCardByToken = ({ token, card }) =>
    api(() => client.request({ url: '/open-apis/interactive/v1/card/update', method: 'POST', data: { token, card } }));

  const downloadMessageResource = ({ messageId, fileKey, type }) => api(async () => {
    const resource = await messageResource.get({ path: { message_id: messageId, file_key: fileKey }, params: { type } });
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

  async function verifyDocAccess({ type, token, chatId, chatMode, openId }) {
    if (!openId) return { ok: false, reason: '缺少发言人身份，已拒绝读取飞书文档' };
    const isDm = chatMode === 'p2p';
    if (!isDm && !chatId) return { ok: false, reason: '缺少目标群身份，已拒绝读取飞书文档' };
    let missingScope = false;
    const check = async fn => {
      try { return await fn(); }
      catch (e) { if (errorCode(e) === 99991672) missingScope = true; return false; }
    };
    const isPublic = await check(async () => {
      const perm = (await api(() => client.drive.v2.permissionPublic.get({ path: { token }, params: { type } })))?.data?.permission_public;
      return PUBLIC_READ_SHARE.has(perm?.link_share_entity) && perm.external_access_entity === 'open';
    });
    if (isPublic) return { ok: true };
    const isMember = await check(async () => {
      const items = (await api(() => client.drive.v1.permissionMember.list({ path: { token }, params: { type } })))?.data?.items;
      const [mType, mId] = isDm ? ['openid', openId] : ['openchat', chatId];
      return Array.isArray(items) && items.some(i => READ_PERMS.has(i?.perm) && i?.member_type === mType && i?.member_id === mId);
    });
    if (isMember) return { ok: true };
    if (missingScope) return { ok: false, reason: '应用缺少文档权限校验所需只读权限（请开通 docs:permission.setting:readonly / docs:permission.member:readonly 并发布版本）' };
    return { ok: false, reason: `无法确认${isDm ? '你' : '当前群聊'}对该文档的阅读权限，已拒绝读取（请联系文档所有者确认并授予${isDm ? '你本人' : '当前群聊'}的阅读权限）` };
  }

  async function readDoc({ kind, token, chatId, chatMode, openId }) {
    try {
      let docToken = token, title = '';
      if (kind === 'wiki') {
        const node = (await api(() => client.wiki.v2.space.getNode({ params: { token } }))).data?.node;
        if (!node?.obj_token) return { ok: false, reason: '无法解析知识库节点' };
        title = String(node.title || '');
        if (node.obj_type !== 'docx') return { ok: false, reason: `暂不支持读取知识库中的 ${node.obj_type || '未知'} 类型文档（目前仅支持云文档 docx）` };
        docToken = node.obj_token;
      }
      const access = await verifyDocAccess({
        type: kind === 'wiki' ? 'wiki' : 'docx', token: kind === 'wiki' ? token : docToken, chatId, chatMode, openId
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

  return {
    start, stop, testConnection, listChats, sendMessage, replyMessage, patchCard, updateCardByToken,
    listChatMembers, listMessages, getMessage, addReaction, deleteReaction, downloadMessageResource,
    uploadImage, uploadFile, readDoc
  };
}
