import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';

const MAGPIE = process.env.MAGPIE_URL || 'http://127.0.0.1:3425/v1';
const DEFAULT_MODEL = process.env.TASK_INBOX_MODEL || 'auto/deepseek-v4.1-flash';
const CLI_TIMEOUT = Number(process.env.TASK_INBOX_CLI_TIMEOUT || 60000);
const IMAGE_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

const dataUrlOf = (file) =>
  `data:${IMAGE_MIME[path.extname(file).toLowerCase()] || 'image/png'};base64,${fs.readFileSync(file).toString('base64')}`;

async function probe(url, timeout = 1500) {
  try { return (await fetch(url, { signal: AbortSignal.timeout(timeout) })).ok; }
  catch { return false; }
}

function magpieBackend() {
  return {
    name: 'magpie',
    available: () => probe(MAGPIE + '/models'),
    async chat({ system, text, images = [], model }) {
      const content = [
        { type: 'text', text },
        ...images.slice(0, 3).map((img) => ({ type: 'image_url', image_url: { url: dataUrlOf(img) } }))
      ];
      const body = {
        model: model || DEFAULT_MODEL,
        stream: false,
        messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content }]
      };
      const r = await fetch(MAGPIE + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000)
      });
      const raw = await r.text();
      if (!r.ok) throw new Error(`magpie ${r.status}: ${raw.slice(0, 200)}`);
      const d = JSON.parse(raw);
      const msg = d?.choices?.[0]?.message;
      if (!msg) throw new Error('magpie 返回没有 choices');
      return { text: msg.content || '', model: d.model || body.model };
    }
  };
}

function npmGlobalDirs() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return [
      ...(process.env.NPM_GLOBAL_DIR ? [process.env.NPM_GLOBAL_DIR] : []),
      path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm')
    ];
  }
  return [
    ...(process.env.NPM_GLOBAL_DIR ? [path.join(process.env.NPM_GLOBAL_DIR, 'node_modules')] : []),
    '/opt/homebrew/lib/node_modules',
    '/usr/local/lib/node_modules',
    path.join(home, '.npm-global', 'lib', 'node_modules')
  ];
}

export function resolveCliBin(name) {
  const win = process.platform === 'win32';
  const prefix = win ? ['node_modules'] : [];
  const exe = win ? 'opencode.exe' : 'opencode';
  const candidates = {
    opencode: [
      { file: [...prefix, '@opencode', 'cli', 'bin', exe], asExe: true },
      { file: [...prefix, 'opencode-ai', 'bin', exe], asExe: true },
      { file: [...prefix, 'opencode', 'bin', exe], asExe: true }
    ],
    codex: [{ file: [...prefix, '@openai', 'codex', 'bin', 'codex.js'], asExe: false }]
  };
  for (const base of npmGlobalDirs()) {
    for (const rel of candidates[name] || []) {
      const p = path.join(base, ...rel.file);
      if (fs.existsSync(p)) return rel.asExe ? { command: p, args: [] } : { command: process.execPath, args: [p] };
    }
  }
  return { command: name, args: [] };
}

function runCli(cmd, args, stdin, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('CLI 超时')); }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`CLI 退出码 ${code}: ${(err || out).slice(0, 200)}`));
    });
    child.stdin.end(stdin);
  });
}

function cliBackend(kind) {
  return {
    name: kind,
    async available() {
      const b = resolveCliBin(kind);
      if (b.command === kind) return false;
      return fs.existsSync(b.args.length ? b.args[0] : b.command);
    },
    async chat({ system, text, images = [] }) {
      if (images.length) throw new Error(kind + ' 通道不支持图片，请用 magpie');
      const prompt = (system ? system + '\n\n' : '') + text;
      const bin = resolveCliBin(kind);
      const extraArgs = kind === 'opencode'
        ? ['run', '--model', 'magpie/' + DEFAULT_MODEL]
        : ['exec', '--skip-git-repo-check'];
      const out = await runCli(bin.command, [...bin.args, ...extraArgs], prompt, CLI_TIMEOUT);
      return { text: out, model: 'cli/' + kind };
    }
  };
}

export function createBackend(opts = {}) {
  const mode = String(opts.mode || process.env.TASK_INBOX_BACKEND || 'auto').toLowerCase();
  const model = opts.model || DEFAULT_MODEL;
  const all = { magpie: magpieBackend(), opencode: cliBackend('opencode'), codex: cliBackend('codex') };
  let resolved = null;

  async function pick() {
    if (resolved) return resolved;
    if (mode !== 'auto') {
      if (!all[mode]) throw new Error('未知 backend: ' + mode);
      resolved = all[mode];
      return resolved;
    }
    for (const name of ['magpie', 'opencode', 'codex']) {
      if (await all[name].available()) { resolved = all[name]; return resolved; }
    }
    throw new Error('没有可用的模型通道（magpie / cli 都不在）');
  }

  return {
    get name() { return resolved?.name || '(未探测)'; },
    async chat(args) { return (await pick()).chat({ ...args, model }); },
    async status() {
      const out = {};
      for (const [k, v] of Object.entries(all)) out[k] = await v.available();
      return out;
    },
    reset() { resolved = null; }
  };
}
