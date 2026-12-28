// feishu-image.mjs — 飞书 /img 独立生图/改图调用（直连 Google Gemini generateContent，零聊天上下文底噪）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_FEISHU_IMAGE_MODEL = 'gemini-3.1-flash-image';
const MAX_OUTPUT_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif']
]);

function extractKey(provider) {
  if (!provider || typeof provider !== 'object') return '';
  if (typeof provider.apiKey === 'string' && provider.apiKey.trim()) return provider.apiKey.trim();
  if (typeof provider.key === 'string' && provider.key.trim()) return provider.key.trim();
  if (Array.isArray(provider.keys)) {
    for (const item of provider.keys) {
      if (typeof item === 'string' && item.trim()) return item.trim();
      if (item && typeof item.key === 'string' && item.key.trim()) return item.key.trim();
    }
  }
  return '';
}

export function resolveGeminiApiKey(env = process.env) {
  for (const name of ['CABINET_GEMINI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
    const value = String(env?.[name] || '').trim();
    if (value) return value;
  }
  const configHome = env?.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const file = path.join(configHome, 'magpie', 'providers.json');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const google = (data?.providers || []).find(
      p => p?.id === 'google' || /generativelanguage\.googleapis\.com/i.test(p?.baseUrl || p?.baseURL || p?.host || '')
    );
    return extractKey(google);
  } catch {
    return '';
  }
}

export async function generateGeminiImage({
  prompt,
  referenceImages = [],
  apiKey = resolveGeminiApiKey(),
  model = process.env.CABINET_FEISHU_IMAGE_MODEL || DEFAULT_FEISHU_IMAGE_MODEL,
  fetchImpl = fetch,
  signal,
  timeoutMs = 90000
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('请提供图片描述');
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('未找到 Google Gemini API Key（可在环境变量 GEMINI_API_KEY 或本机 Magpie Google 供应商中配置）');
  const modelName = String(model || DEFAULT_FEISHU_IMAGE_MODEL).trim().replace(/^models\//, '');
  if (!/^[\w.-]{1,120}$/.test(modelName)) throw new Error('无效的生图模型名称');

  const parts = [];
  for (const ref of referenceImages) {
    if (!ref?.bytes?.length) continue;
    const mimeType = String(ref.mimeType || 'image/png').split(';')[0].trim().toLowerCase();
    parts.push({
      inlineData: {
        mimeType: ALLOWED_MIME.has(mimeType) ? mimeType : 'image/png',
        data: Buffer.from(ref.bytes).toString('base64')
      }
    });
  }
  parts.push({ text: cleanPrompt });

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const startedAt = performance.now();

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': key
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { responseModalities: ['IMAGE', 'TEXT'] }
      }),
      signal: combinedSignal
    });
  } catch (e) {
    if (timeoutSignal.aborted) throw new Error('图片生成超时，请稍后重试');
    throw new Error('图片生成请求失败：网络异常或请求被取消');
  }

  let body;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok) {
    // Provider error messages can echo API credentials or private prompt text.
    throw new Error('图片生成失败：HTTP ' + response.status);
  }

  const candidate = body?.candidates?.[0];
  const responseParts = candidate?.content?.parts || [];
  let imagePart = null;
  const captions = [];
  for (const part of responseParts) {
    const inline = part?.inlineData || part?.inline_data;
    if (!imagePart && inline?.data) imagePart = inline;
    else if (typeof part?.text === 'string' && part.text.trim()) captions.push(part.text.trim());
  }
  if (!imagePart) {
    const reason = candidate?.finishReason || body?.promptFeedback?.blockReason || '';
    const extra = /^[A-Z_]{1,80}$/.test(reason) ? `原因：${reason}` : '';
    throw new Error('模型未返回图片' + (extra ? `（${extra}）` : ''));
  }

  const mimeType = String(imagePart.mimeType || imagePart.mime_type || 'image/png').split(';')[0].trim().toLowerCase();
  const ext = ALLOWED_MIME.get(mimeType) || '.png';
  const bytes = Buffer.from(imagePart.data, 'base64');
  if (!bytes.length || bytes.length > MAX_OUTPUT_IMAGE_BYTES) {
    throw new Error('生成的图片为空或超过飞书 10MB 限制');
  }

  const meta = body?.usageMetadata || {};
  const inputTokens = Number(meta.promptTokenCount) || 0;
  const outputTokens = Number(meta.candidatesTokenCount) || 0;
  const totalTokens = Number(meta.totalTokenCount) || (inputTokens + outputTokens);
  return {
    bytes,
    mimeType: ALLOWED_MIME.has(mimeType) ? mimeType : 'image/png',
    fileName: `gemini-${Date.now()}${ext}`,
    caption: captions.join('\n'),
    model: 'google/' + modelName,
    usage: totalTokens > 0 ? {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      reasoning_tokens: 0,
      cache_read_tokens: Number(meta.cachedContentTokenCount) || 0,
      cache_write_tokens: 0,
      total_tokens: totalTokens
    } : null,
    durationMs: Math.round(performance.now() - startedAt)
  };
}
