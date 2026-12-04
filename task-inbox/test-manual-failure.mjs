// test-manual-failure.mjs —— 手工 CLI 中途被切断后的恢复成本探针
//
// 只测手工路径本身：直接启动 OpenCode，运行中杀掉客户端，再人工重开同一
// Session 发一轮。不经过 Cabinet；用于和 Cabinet 的 unknown 恢复对照。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { parseEventLine } from './opencode-agent.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-manual-failure-'));
fs.writeFileSync(path.join(tmp, 'README.md'), '# manual failure probe\n', 'utf8');
execFileSync('git', ['-C', tmp, 'init', '-q']);
execFileSync('git', ['-C', tmp, 'config', 'user.email', 'manual@example.com']);
execFileSync('git', ['-C', tmp, 'config', 'user.name', 'Manual']);
execFileSync('git', ['-C', tmp, 'add', '-A']);
execFileSync('git', ['-C', tmp, 'commit', '-qm', 'baseline']);

const sessionId = 'ses_manual_fail_' + Date.now().toString(36);
function start(input) {
  const child = spawn('opencode', ['run', '--format', 'json', '--auto', '--session', sessionId, '-'], {
    cwd: tmp,
    env: { ...process.env, PWD: tmp },
    windowsHide: true,
    shell: process.platform === 'win32',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.resume();
  try { child.stdin.end(input, 'utf8'); } catch { /* close reports */ }
  const done = new Promise((resolve) => {
    child.on('close', (code) => resolve({ code, out }));
    child.on('error', () => resolve({ code: null, out }));
  });
  return { child, done };
}
function textOf(out) {
  const lines = String(out || '').split('\n').map(parseEventLine).filter(Boolean);
  const texts = lines.filter((e) => e.type === 'text' && e.text).map((e) => e.text);
  return texts.join('\n');
}

const started = Date.now();
const first = start('请先运行 sleep 20，然后只回复：中途重启测试完成。不要修改任何文件。');
let sawStart = false;
for (let i = 0; i < 60; i++) {
  // 没有事件流回调，按进程存活+短等待近似“已进入执行”。
  if (i === 4) break;
  await new Promise((r) => setTimeout(r, 500));
}
const killAt = Date.now();
first.child.kill('SIGTERM');
const killed = await first.done;
const detectMs = Date.now() - killAt;
console.log('MANUAL_FAILURE_KILLED', JSON.stringify({ code: killed.code, detectMs, observed: textOf(killed.out).slice(-80) }));

// 人工等待外部轮结束，再重开同一 Session。
const waitMs = Math.max(0, 23000 - (Date.now() - started));
if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
const resumeStart = Date.now();
const second = start('只回复：继续成功。不要修改任何文件。');
const result = await second.done;
const resumeMs = Date.now() - resumeStart;
console.log('MANUAL_FAILURE_RESUME', JSON.stringify({
  code: result.code,
  resumeMs,
  totalMs: Date.now() - started,
  text: textOf(result.out).slice(-120)
}));

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = result.code === 0 ? 0 : 1;
