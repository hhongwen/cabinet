// models.mjs —— 按通道探测「真实可用」的模型清单
//
// 三条通道的模型 ID 形状不一样，硬抄一个清单进页面必然和本机实际装的
// CLI 对不上。所以这里分别探测、分别缓存，前端按当前 Agent 过滤：
//
//   magpie    GET  {MAGPIE_URL}/models          → auto/deepseek-v4.1-flash
//   opencode  `opencode models`                 → magpie/auto/deepseek-v4.1-flash
//   codex     ~/.codex/config.toml model = ...  → gpt-6.2-sol（外加常用候选）
//
// 探测失败不抛：哪条通道拉不到就返回空清单，前端保留自由输入。
// 缓存 5 分钟；?refresh=1 强制重探。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { resolveCliBin } from './backend.mjs';

const execFileP = promisify(execFile);

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAGPIE = (process.env.MAGPIE_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');

// Codex 没有 `models` 子命令，只能读本机配置的默认模型，再补几个常见候选。
// 候选只是「下拉里有得选」，不锁死 —— 前端允许自由输入新模型。
const CODEX_COMMON = [
  'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra',
  'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-luna'
];

let cache = { at: 0, data: null };

function uniqById(list) {
  const seen = new Set();
  const out = [];
  for (const m of list) {
    const id = String(m && m.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...m, id });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

async function probeMagpie() {
  const r = await fetch(MAGPIE + '/models', { signal: AbortSignal.timeout(4000) });
  if (!r.ok) throw new Error('magpie ' + r.status);
  const d = await r.json();
  return (d.data || []).map((m) => ({
    id: m.id,
    name: m.display_name || m.magpie_label || m.id,
    vision: (m.modalities?.input || []).includes('image'),
    context: m.context_window || m.context_length || 0,
    owner: m.owned_by || ''
  }));
}

// opencode 的 --model 要的是 `provider/model`，magpie 的原始 ID 不带 provider。
function deriveOpencode(magpieList) {
  return magpieList.map((m) => ({ id: 'magpie/' + m.id, name: m.name || m.id, vision: !!m.vision }));
}

// 用异步 execFile：缓存过期重探时不能同步卡住 HTTP 主线程。
async function runOpencodeModels() {
  const bin = resolveCliBin('opencode');
  const { stdout } = await execFileP(bin.command, [...bin.args, 'models'], {
    timeout: 15000, windowsHide: true, encoding: 'utf8',
    shell: process.platform === 'win32'
  });
  return String(stdout || '').split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'))
    .map((id) => ({ id, name: id }));
}

function codexConfigPath() {
  return process.env.CODEX_CONFIG || path.join(os.homedir(), '.codex', 'config.toml');
}

function readCodexConfig() {
  const out = { model: '', models: [] };
  try {
    const text = fs.readFileSync(codexConfigPath(), 'utf8');
    const m = text.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    if (m) out.model = m[1].trim();
    // profile 里可能有别的 model = "..."，一并当候选
    for (const line of text.split('\n')) {
      const hit = line.match(/^\s*model\s*=\s*["']([^"']+)["']/);
      if (hit && !out.models.includes(hit[1].trim())) out.models.push(hit[1].trim());
    }
  } catch { /* 没装 Codex / 没配置文件 */ }
  return out;
}

function deriveCodex(magpieList) {
  const cfg = readCodexConfig();
  const fromMagpie = magpieList
    .map((m) => String(m.id))
    .filter((id) => id.startsWith('codex/'))
    .map((id) => id.slice('codex/'.length));
  const list = [
    ...cfg.models,
    ...(cfg.model ? [cfg.model] : []),
    ...fromMagpie,
    ...CODEX_COMMON
  ].map((id) => ({ id, name: id }));
  return uniqById(list);
}

/**
 * 返回 { at, from, data, agents, codex_default }。
 * data 是「主通道」清单（magpie 优先，否则 opencode 去掉前缀），
 * 兼容老的 /api/models 调用方；agents 是分通道清单。
 */
export async function listModels(opts = {}) {
  const refresh = opts.refresh === true;
  if (!refresh && cache.data && Date.now() - cache.at < CACHE_TTL_MS) return cache.data;

  const probe = opts.probeMagpie || probeMagpie;
  const runOpencode = opts.runOpencodeModels || runOpencodeModels;

  let magpie = [];
  let magpieError = '';
  try { magpie = uniqById(await probe()); } catch (e) { magpieError = String(e.message || e); }

  let opencode = [];
  let opencodeFrom = 'cli';
  try {
    opencode = uniqById(await runOpencode());
  } catch (e) {
    // CLI 不在或离线：用 magpie 清单派生，保证下拉仍有可用项
    opencode = deriveOpencode(magpie);
    opencodeFrom = magpie.length ? 'magpie' : 'none';
  }

  const codex = deriveCodex(magpie);
  const codexDefault = readCodexConfig().model || '';

  const data = magpie.length
    ? magpie
    : opencode.map((m) => ({ ...m, id: m.id.replace(/^magpie\//, '') }));

  const out = {
    at: Date.now(),
    from: magpie.length ? 'magpie' : (opencode.length ? opencodeFrom : 'none'),
    magpie_error: magpieError,
    codex_default: codexDefault,
    data,
    agents: { magpie, opencode, codex }
  };
  cache = { at: out.at, data: out };
  return out;
}

// 测试用：清掉缓存
export function resetModelCache() { cache = { at: 0, data: null }; }
