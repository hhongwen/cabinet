import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_FEISHU_IMAGE_MODEL = 'gemini-3.1-flash-image';
const MAX_OUTPUT_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = new Map([['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif']]);
const normMime = raw => String(raw || 'image/png').split(';')[0].trim().toLowerCase();

export function resolveGeminiApiKey(env = process.env) {
  for (const name of ['CABINET_GEMINI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
    const value = String(env?.[name] || '').trim();
    if (value) return value;
  }
  try {
    const file = path.join(env?.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'magpie', 'providers.json');
    const google = (JSON.parse(fs.readFileSync(file, 'utf8'))?.providers || []).find(p =>
      p?.id === 'google' || /generativelanguage\.googleapis\.com/i.test(p?.baseUrl || p?.baseURL || p?.host || ''));
    if (!google || typeof google !== 'object') return '';
    const list = [google.apiKey, google.key, ...(Array.isArray(google.keys) ? google.keys.map(k => typeof k === 'string' ? k : k?.key) : [])];
    return list.find(v => typeof v === 'string' && v.trim())?.trim() || '';
  } catch {
    return '';
  }
}

export async function generateGeminiImage({
  prompt, referenceImages = [], apiKey = resolveGeminiApiKey(),
  model = process.env.CABINET_FEISHU_IMAGE_MODEL || DEFAULT_FEISHU_IMAGE_MODEL,
  fetchImpl = fetch, signal, timeoutMs = 90000
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('请提供图片描述');
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('未找到 Google Gemini API Key（可在环境变量 GEMINI_API_KEY 或本机 Magpie Google 供应商中配置）');
  const modelName = String(model || DEFAULT_FEISHU_IMAGE_MODEL).trim().replace(/^models\//, '');
  if (!/^[\w.-]{1,120}$/.test(modelName)) throw new Error('无效的生图模型名称');
  const parts = referenceImages.filter(ref => ref?.bytes?.length).map(ref => {
    const mimeType = normMime(ref.mimeType);
    return { inlineData: { mimeType: ALLOWED_MIME.has(mimeType) ? mimeType : 'image/png', data: Buffer.from(ref.bytes).toString('base64') } };
  });
  parts.push({ text: cleanPrompt });
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const startedAt = performance.now();
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['IMAGE', 'TEXT'] } }),
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    });
  } catch {
    throw new Error(timeoutSignal.aborted ? '图片生成超时，请稍后重试' : '图片生成请求失败：网络异常或请求被取消');
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error('图片生成失败：HTTP ' + response.status);
  const candidate = body?.candidates?.[0];
  let imagePart = null;
  const captions = [];
  for (const part of candidate?.content?.parts || []) {
    const inline = part?.inlineData || part?.inline_data;
    if (!imagePart && inline?.data) imagePart = inline;
    else if (typeof part?.text === 'string' && part.text.trim()) captions.push(part.text.trim());
  }
  if (!imagePart) {
    const reason = candidate?.finishReason || body?.promptFeedback?.blockReason || '';
    throw new Error('模型未返回图片' + (/^[A-Z_]{1,80}$/.test(reason) ? `（原因：${reason}）` : ''));
  }
  const mimeType = normMime(imagePart.mimeType || imagePart.mime_type);
  const bytes = Buffer.from(imagePart.data, 'base64');
  if (!bytes.length || bytes.length > MAX_OUTPUT_IMAGE_BYTES) throw new Error('生成的图片为空或超过飞书 10MB 限制');
  const meta = body?.usageMetadata || {};
  const inputTokens = Number(meta.promptTokenCount) || 0;
  const outputTokens = Number(meta.candidatesTokenCount) || 0;
  const totalTokens = Number(meta.totalTokenCount) || (inputTokens + outputTokens);
  return {
    bytes,
    mimeType: ALLOWED_MIME.has(mimeType) ? mimeType : 'image/png',
    fileName: `gemini-${Date.now()}${ALLOWED_MIME.get(mimeType) || '.png'}`,
    caption: captions.join('\n'),
    model: 'google/' + modelName,
    usage: totalTokens > 0 ? {
      input_tokens: inputTokens, output_tokens: outputTokens, reasoning_tokens: 0,
      cache_read_tokens: Number(meta.cachedContentTokenCount) || 0, cache_write_tokens: 0, total_tokens: totalTokens
    } : null,
    durationMs: Math.round(performance.now() - startedAt)
  };
}
