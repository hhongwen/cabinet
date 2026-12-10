// 官方 SDK 适配层。凭据、连接和 API 数据形状在这里收口。
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const NETWORK_ERRORS = new Set([
  'ERR_NETWORK', 'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND'
]);

function checked(result) {
  if (result?.code !== undefined && result.code !== 0) {
    throw new Error(`飞书接口返回 ${result.code}：${result.msg || '请求失败'}`);
  }
  return result;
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
  const { chat, message, messageResource } = client.im.v1;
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

  async function sendMessage({ receiveIdType, receiveId, msgType, content, uuid = randomUUID() }) {
    const result = await api(() => message.create({
      params: { receive_id_type: receiveIdType },
      data: { receive_id: receiveId, msg_type: msgType, content: JSON.stringify(content), uuid }
    }));
    return result.data;
  }

  async function replyMessage({ messageId, msgType, content, replyInThread = true, uuid = randomUUID() }) {
    const result = await api(() => message.reply({
      path: { message_id: messageId },
      data: { msg_type: msgType, content: JSON.stringify(content), reply_in_thread: replyInThread, uuid }
    }));
    return result.data;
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

  return { start, stop, testConnection, listChats, sendMessage, replyMessage, patchCard, updateCardByToken, downloadMessageResource };
}
