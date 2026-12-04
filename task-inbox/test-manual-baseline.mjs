// test-manual-baseline.mjs —— 手工切换 OpenCode/Codex 的操作基线
//
// 不经过 Cabinet Runtime：直接开两个 CLI，人工路径用脚本等价模拟：
//   dev 产出的 Diff → Codex 审阅 → review 文本 → 原 dev 会话修订 → 手工跑测试。
// 记录真实耗时、跨工具复制次数、必要确认和证据整理步骤，用于和安装版对照。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEventLine } from './opencode-agent.mjs';
import { parseCodexEventLine, summarizeCodex } from './codex-agent.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '..');
const started = Date.now();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-manual-'));
const repo = path.join(tmp, 'repo');
const evidence = path.join(tmp, 'manual-evidence.json');
fs.mkdirSync(repo, { recursive: true });

execFileSync('rsync', ['-a', '--exclude', '.git', '--exclude', 'node_modules',
  '--exclude', 'release', '--exclude', 'test-results', '--exclude', '.tmp-*',
  source + '/', repo + '/'], { stdio: 'ignore' });
const git = (args) => execFileSync('git', ['-C', repo, ...args], {
  encoding: 'utf8', windowsHide: true
}).trim();
git(['init', '-q']);
git(['config', 'user.email', 'manual@example.com']);
git(['config', 'user.name', 'Manual']);
git(['add', '-A']);
git(['commit', '-qm', 'baseline manual copy']);

function runCli(command, args, { input = '', timeoutMs = 8 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(command, args, {
      cwd: repo,
      env: { ...process.env, PWD: repo },
      windowsHide: true,
      shell: process.platform === 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, ms: Date.now() - t0 });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, out, err: err + '\n' + e.message, ms: Date.now() - t0 });
    });
    try { child.stdin.end(input, 'utf8'); } catch { /* close reports */ }
  });
}

function openCodeText(out) {
  const steps = [];
  let current = [];
  for (const line of String(out || '').split('\n')) {
    const e = parseEventLine(line);
    if (!e) continue;
    if (e.type === 'step_start') {
      if (current.length) steps.push(current);
      current = [];
    } else if (e.type === 'text' && e.text) current.push(e.text);
  }
  if (current.length) steps.push(current);
  return steps.length ? steps[steps.length - 1].join('\n') : '';
}

function codexResult(out, code) {
  const events = [];
  for (const line of String(out || '').split('\n')) {
    const e = parseCodexEventLine(line);
    if (e) events.push(e);
  }
  return summarizeCodex(events, code);
}

const sessionId = 'ses_manual_' + Date.now().toString(36);
const taskPrompt = '请在 task-inbox/test-collaboration.mjs 增加 buildDecisionInbox 去重回归测试'
  + '（同任务/同问题/同共识版本 → 1 条、duplicate_count=2、source_ids 保留 2 个）；'
  + '只改测试，运行 node task-inbox/test-collaboration.mjs 通过。完成后简短说明。';

console.log('MANUAL_SESSION', sessionId);
// 1. OpenCode 开发：等价于人在终端里粘贴任务。
const dev = await runCli('opencode', ['run', '--format', 'json', '--auto', '--session', sessionId, '-'], {
  input: taskPrompt
});
const devText = openCodeText(dev.out);
console.log('MANUAL_DEV', JSON.stringify({ code: dev.code, ms: dev.ms, text: devText.slice(-160) }));
if (dev.code !== 0) throw new Error('OpenCode 开发失败: ' + dev.err.slice(-500));

// 2. 人工复制 Diff，切到 Codex 只读审阅。
const diff = git(['diff']);
if (!diff.trim()) throw new Error('开发后没有 Diff，手工交接无内容可复制');
const codexLast = path.join(tmp, 'codex-last.txt');
const reviewPrompt = '请只读审阅下面这次变更。任务：' + taskPrompt
  + '\n\n只针对这份 Diff 给出正确性、回归风险和测试缺口；不要修改文件。\n\n'
  + '```diff\n' + diff.slice(0, 60000) + '\n```';
const review = await runCli('codex', ['exec', '--json', '-s', 'read-only', '-C', repo,
  '--skip-git-repo-check', '-o', codexLast, '-'], { input: reviewPrompt });
let reviewText = codexResult(review.out, review.code).resultText;
if (!reviewText) { try { reviewText = fs.readFileSync(codexLast, 'utf8').trim(); } catch { /* none */ } }
console.log('MANUAL_REVIEW', JSON.stringify({ code: review.code, ms: review.ms, text: reviewText.slice(-160) }));
if (review.code !== 0) throw new Error('Codex 审阅失败: ' + review.err.slice(-500));

// 3. 人工复制 review 文本，切回原 OpenCode 会话修订。
const revisePrompt = '审阅意见如下：\n' + (reviewText || '未返回正文')
  + '\n\n请按审阅意见修订，只改测试范围；修订后运行 node task-inbox/test-collaboration.mjs。';
const revise = await runCli('opencode', ['run', '--format', 'json', '--auto', '--session', sessionId, '-'], {
  input: revisePrompt
});
console.log('MANUAL_REVISE', JSON.stringify({ code: revise.code, ms: revise.ms, text: openCodeText(revise.out).slice(-160) }));
if (revise.code !== 0) throw new Error('OpenCode 修订失败: ' + revise.err.slice(-500));

// 4. 人工运行测试。
const testStart = Date.now();
let testCode = 0;
let testOut = '';
try {
  testOut = execFileSync(process.execPath, ['task-inbox/test-collaboration.mjs'], {
    cwd: repo, encoding: 'utf8', timeout: 120000
  }).trim();
} catch (e) {
  testCode = e.status ?? 1;
  testOut = String(e.stdout || '') + String(e.stderr || '');
}
const testMs = Date.now() - testStart;
console.log('MANUAL_TEST', JSON.stringify({ code: testCode, ms: testMs, output: testOut.slice(-160) }));

// 5. 人确认保留这次改动；3 步人工整理证据。
const confirmStart = Date.now();
const keep = testCode === 0;
const confirmMs = Date.now() - confirmStart;
const finalDiff = git(['diff']);
fs.writeFileSync(evidence, JSON.stringify({
  sessionId,
  task: taskPrompt,
  dev: { code: dev.code, ms: dev.ms },
  review: { code: review.code, ms: review.ms, text: reviewText },
  revise: { code: revise.code, ms: revise.ms },
  test: { code: testCode, ms: testMs, output: testOut },
  diff: finalDiff,
  decision: keep ? 'keep' : 'reject'
}, null, 2));

const totalMs = Date.now() - started;
const report = {
  mode: 'manual-cli',
  totalMs,
  devMs: dev.ms,
  reviewMs: review.ms,
  reviseMs: revise.ms,
  testMs,
  confirmMs,
  // 下面三个计数是按操作顺序建模的固定值，不是真人行为埋点；
  // totalMs 是 CLI 墙钟，不含真人输入/窗口切换。
  countsModeled: true,
  humanTimeMeasured: false,
  manualCopies: 2,
  windowSwitches: 4,
  necessaryConfirmations: 1,
  failureRecoveryMs: null,
  failureRecoveryNote: '本轮无失败，未触发恢复；不把 0 当成恢复成本',
  evidenceSteps: 3,
  evidenceFile: evidence,
  testCode,
  decision: keep ? 'keep' : 'reject',
  devExternalSession: sessionId,
  changedFiles: git(['diff', '--name-only']).split('\n').filter(Boolean)
};
console.log('MANUAL_RESULT', JSON.stringify(report));
if (!keep) process.exitCode = 1;
if (!process.env.CABINET_MANUAL_KEEP) {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
