import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { resolveCliBin } from './backend.mjs';

const execFileP = promisify(execFile);
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAGPIE = (process.env.MAGPIE_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');
const CODEX_COMMON = [
  'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra',
  'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-luna'
];

let cache = { at: 0, data: null };

function uniqById(list) {
  const seen = new Set();
  const out = [];
  for (const m of list) {
    const id = String(m?.id || '').trim();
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

async function runOpencodeModels() {
  const bin = resolveCliBin('opencode');
  const { stdout } = await execFileP(bin.command, [...bin.args, 'models'], {
    timeout: 15000, windowsHide: true, encoding: 'utf8', shell: process.platform === 'win32'
  });
  return String(stdout || '').split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'))
    .map((id) => ({ id, name: id }));
}

function readCodexConfig() {
  const out = { model: '', models: [] };
  try {
    const text = fs.readFileSync(process.env.CODEX_CONFIG || path.join(os.homedir(), '.codex', 'config.toml'), 'utf8');
    const m = text.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    if (m) out.model = m[1].trim();
    for (const line of text.split('\n')) {
      const hit = line.match(/^\s*model\s*=\s*["']([^"']+)["']/);
      if (hit && !out.models.includes(hit[1].trim())) out.models.push(hit[1].trim());
    }
  } catch { /* ignore */ }
  return out;
}

export async function listModels(opts = {}) {
  if (opts.refresh !== true && cache.data && Date.now() - cache.at < CACHE_TTL_MS) return cache.data;

  let magpie = [];
  let magpieError = '';
  try { magpie = uniqById(await (opts.probeMagpie || probeMagpie)()); }
  catch (e) { magpieError = String(e.message || e); }

  let opencode = [];
  let opencodeFrom = 'cli';
  try {
    opencode = uniqById(await (opts.runOpencodeModels || runOpencodeModels)());
  } catch {
    opencode = magpie.map((m) => ({ id: 'magpie/' + m.id, name: m.name || m.id, vision: !!m.vision }));
    opencodeFrom = magpie.length ? 'magpie' : 'none';
  }

  const codexCfg = readCodexConfig();
  const codex = uniqById([
    ...codexCfg.models,
    ...(codexCfg.model ? [codexCfg.model] : []),
    ...magpie.map((m) => String(m.id)).filter((id) => id.startsWith('codex/')).map((id) => id.slice(6)),
    ...CODEX_COMMON
  ].map((id) => ({ id, name: id })));

  const data = magpie.length ? magpie : opencode.map((m) => ({ ...m, id: m.id.replace(/^magpie\//, '') }));
  const out = {
    at: Date.now(),
    from: magpie.length ? 'magpie' : (opencode.length ? opencodeFrom : 'none'),
    magpie_error: magpieError,
    codex_default: codexCfg.model || '',
    data,
    agents: { magpie, opencode, codex }
  };
  cache = { at: out.at, data: out };
  return out;
}

export function resetModelCache() { cache = { at: 0, data: null }; }
