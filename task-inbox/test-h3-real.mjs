#!/usr/bin/env node
// test-h3-real.mjs —— 1C-1 H3 真实闭环（会调用 OpenCode 与 Codex）
//
//   OpenCode 开发 -> Codex 只读审阅 -> 原 OpenCode Session 修订
//
// 只在临时隔离 git 仓库/临时数据目录运行；不碰真实项目和真实库。
// 这不是 npm test 的默认项，耗时且依赖本机 CLI/模型。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

import { openRuntime } from './runtime.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-h3-'));
const repo = path.join(tmp, 'repo');
const data = path.join(tmp, 'data');
fs.mkdirSync(repo, { recursive: true });
fs.mkdirSync(data, { recursive: true });

function git(args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}
git(['init', '-q']);
git(['config', 'user.email', 'h3@example.com']);
git(['config', 'user.name', 'H3']);
fs.writeFileSync(path.join(repo, 'calc.js'),
  'function add(a, b) {\n  return a - b; // BUG: should add\n}\nmodule.exports = { add };\n', 'utf8');
fs.writeFileSync(path.join(repo, 'test.js'),
  "const assert = require('node:assert');\nconst { add } = require('./calc');\nassert.strictEqual(add(2, 3), 5);\nconsole.log('test passed');\n", 'utf8');
git(['add', '-A']);
git(['commit', '-qm', 'baseline']);

const rt = await openRuntime({
  dataDir: data, port: 46460,
  startOptions: { ports: [46460], summarize: false },
  log: () => {}
});
const base = rt.url;
async function call(method, url, body) {
  const r = await fetch(base + url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(method + ' ' + url + ' -> ' + r.status + ' ' + JSON.stringify(d));
  return d;
}
async function waitTurn(sessionId, timeoutMs = 8 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const s = await call('GET', '/api/sessions/' + encodeURIComponent(sessionId));
    const t = s.running || s.session?.last_turn;
    if (t && ['completed', 'failed', 'interrupted', 'unknown'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('等待 Turn 超时: ' + sessionId);
}
async function waitHandoff(taskId, id, timeoutMs = 8 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await call('GET', '/api/tasks/' + encodeURIComponent(taskId) + '/handoffs');
    const h = (r.handoffs || []).find((x) => x.id === id);
    if (h && ['delivered', 'failed', 'unknown'].includes(h.status)) return h;
    await new Promise((r2) => setTimeout(r2, 1000));
  }
  throw new Error('等待 Handoff 超时: ' + id);
}

try {
  const project = await call('POST', '/api/projects', {
    name: 'H3 隔离项目', dirs: [{ path: repo, primary: true }]
  });
  const task = await call('POST', '/api/tasks', {
    classify: false, project: project.name, project_id: project.id,
    title: 'H3 修复 calc.add', category: '开发',
    text: '修复 calc.js 的 add：现在返回 a-b，应为 a+b。只改这一处，运行 node test.js 直到通过。'
  });
  await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '目标：修复 calc.add；验收：node test.js 退出码 0 且改动只涉及这一处。',
    expectedVersion: 0
  });
  const dev = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'dev', agent: 'opencode', working_directory: repo
  });
  const devId = dev.session.id;
  const devTurn = await call('POST', '/api/sessions/' + encodeURIComponent(devId) + '/turns', {
    text: '请修复 calc.js 的 add，只改这一处；运行 node test.js 直到通过。完成后简短说明。'
  });
  const devDone = await waitTurn(devId);
  console.log('DEV_TURN', JSON.stringify({ id: devDone.id, status: devDone.status }));
  const devSessionAfterDev = await call('GET', '/api/sessions/' + encodeURIComponent(devId));
  const devExternalBefore = devSessionAfterDev.session.external_session_id;
  console.log('DEV_EXTERNAL_BEFORE', devExternalBefore);

  const review = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'review', agent: 'codex', working_directory: repo
  });
  const reviewId = review.session.id;
  const reviewMaterial = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/materials', {
    role: 'review'
  });
  const handoff = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs', {
    role: 'review', targetSessionId: reviewId, previewId: reviewMaterial.preview.id
  });
  const reviewHandoff = await waitHandoff(task.id, handoff.handoff.id);
  console.log('REVIEW_HANDOFF', JSON.stringify({
    id: reviewHandoff.id, status: reviewHandoff.status,
    hash: reviewHandoff.material_hash, receipt: reviewHandoff.receipt
  }));
  const reviewSession = await call('GET', '/api/sessions/' + encodeURIComponent(reviewId));
  console.log('REVIEW_EXTERNAL', reviewSession.session.external_session_id);

  const devMaterial = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/materials', {
    role: 'dev'
  });
  const back = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs', {
    role: 'dev', targetSessionId: devId, previewId: devMaterial.preview.id
  });
  const backHandoff = await waitHandoff(task.id, back.handoff.id);
  const devDone2 = await waitTurn(devId);
  console.log('BACK_HANDOFF', JSON.stringify({
    id: backHandoff.id, status: backHandoff.status,
    hash: backHandoff.material_hash, receipt: backHandoff.receipt
  }));
  const devSessionAfterBack = await call('GET', '/api/sessions/' + encodeURIComponent(devId));
  console.log('DEV_TURN_2', JSON.stringify({ id: devDone2.id, status: devDone2.status }));
  console.log('DEV_EXTERNAL_AFTER', devSessionAfterBack.session.external_session_id);
  console.log('EXTERNAL_UNCHANGED', devExternalBefore === devSessionAfterBack.session.external_session_id);

  let testOutput = '';
  let testCode = 0;
  try {
    testOutput = execFileSync(process.execPath, ['test.js'], { cwd: repo, encoding: 'utf8' }).trim();
  } catch (e) {
    testCode = e.status ?? 1;
    testOutput = String(e.stdout || '') + String(e.stderr || '');
  }
  console.log('TEST', JSON.stringify({ code: testCode, output: testOutput.slice(0, 300) }));
  const artifactList = await call('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/artifacts');
  console.log('ARTIFACTS', JSON.stringify((artifactList.artifacts || []).map((a) => ({ id: a.id, kind: a.kind, path: a.path }))));

  const latestDiff = (artifactList.artifacts || []).find((a) => a.kind === 'diff');
  let evidence = null;
  if (latestDiff) {
    evidence = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/test-evidence', {
      command: 'node test.js',
      exitCode: testCode,
      log: testOutput,
      diffArtifactId: latestDiff.id
    });
    console.log('TEST_EVIDENCE', JSON.stringify({
      id: evidence.artifact.id, exitCode: evidence.artifact.meta.exitCode,
      diffId: evidence.artifact.meta.diff_id
    }));
  }
  const policy = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/review-policies', {
    acceptance: '真实测试退出码 0，且只改指定范围', autoClose: true,
    maxRounds: 2, requireDiff: true, requireTest: true
  });
  let reviewResult = await call('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/review/start', {});
  if (testCode === 0 && evidence) {
    reviewResult = await call('POST', '/api/reviews/' + reviewResult.review.id + '/acceptance', {
      itemId: 'a1', mode: 'evidence', artifactId: evidence.artifact.id
    });
  }
  console.log('REVIEW', JSON.stringify({ id: reviewResult.review.id, status: reviewResult.review.status, decision: reviewResult.review.decision }));

  const ok = devDone.status === 'completed'
    && reviewHandoff.status === 'delivered'
    && backHandoff.status === 'delivered'
    && devDone2.status === 'completed'
    && testCode === 0
    && !!latestDiff && !!evidence
    && reviewResult.review.status === 'closed' && reviewResult.review.decision === 'approved'
    && !!devExternalBefore
    && devExternalBefore === devSessionAfterBack.session.external_session_id;
  console.log('H3_OK', ok);
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.error('H3_FAILED', e.message);
  process.exitCode = 1;
} finally {
  try { await rt.stop(); } catch { /* ignore */ }
  if (!process.env.CABINET_H3_KEEP) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('KEEP', tmp);
  }
}
