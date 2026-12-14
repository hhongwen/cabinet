// test-desktop-real.mjs —— 桌面入口的真实事务闭环
//
// 从 Electron 窗口进入，真实 OpenCode 开发 → Codex 只读审阅 → 原 OpenCode
// 修订；材料预览/发送、测试证据登记、审理启动都在界面里完成。
// 这是可选的耗时验收，不进入 npm test 默认项。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { _electron as electron } from 'playwright';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-desktop-real-'));
const repo = path.join(tmp, 'repo');
const data = path.join(tmp, 'data');
fs.mkdirSync(repo, { recursive: true });
fs.mkdirSync(data, { recursive: true });

execFileSync('rsync', ['-a', '--exclude', '.git', '--exclude', 'node_modules',
  '--exclude', 'release', '--exclude', 'test-results', '--exclude', '.tmp-*',
  source + '/', repo + '/'], { stdio: 'ignore' });
function git(args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}
git(['init', '-q']);
git(['config', 'user.email', 'desktop@example.com']);
git(['config', 'user.name', 'Desktop']);
git(['add', '-A']);
git(['commit', '-qm', 'baseline desktop copy']);

const autoReview = process.env.CABINET_AUTO_REVIEW === '1';
const installedExe = process.env.CABINET_DESKTOP_EXECUTABLE
  ? path.resolve(process.env.CABINET_DESKTOP_EXECUTABLE)
  : '';
async function launchApp() {
  const opts = {
    args: [...(installedExe ? [] : ['.']), '--user-data-dir=' + path.join(tmp, 'user-data'),
      '--remote-debugging-port=0'],
    cwd: installedExe ? undefined : source,
    env: { ...process.env, TASK_INBOX_DATA: data }
  };
  if (installedExe) opts.executablePath = installedExe;
  return electron.launch(opts);
}
let app = null;
let base = '';
async function expectText(locator, text) {
  await locator.filter({ hasText: text }).waitFor({ state: 'visible', timeout: 20000 });
}
let token = '';
async function api(method, url, body) {
  const r = await fetch(base + url, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      'x-cabinet-token': token
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(method + ' ' + url + ' -> ' + r.status + ' ' + JSON.stringify(d));
  return d;
}
async function waitTurn(sessionId, timeoutMs = 8 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const s = await api('GET', '/api/sessions/' + encodeURIComponent(sessionId));
    const t = s.running || s.session?.last_turn;
    if (t && ['completed', 'failed', 'interrupted', 'unknown'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('等待 Turn 超时: ' + sessionId);
}
async function waitNewTurn(sessionId, afterId, timeoutMs = 8 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const s = await api('GET', '/api/sessions/' + encodeURIComponent(sessionId));
    const t = s.running || s.session?.last_turn;
    if (t && t.id !== afterId && ['completed', 'failed', 'interrupted', 'unknown'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('等待新 Turn 超时: ' + sessionId);
}
async function waitHandoff(taskId, id, timeoutMs = 8 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await api('GET', '/api/tasks/' + encodeURIComponent(taskId) + '/handoffs');
    const h = (r.handoffs || []).find((x) => x.id === id);
    if (h && ['delivered', 'failed', 'unknown'].includes(h.status)) return h;
    await new Promise((r2) => setTimeout(r2, 1000));
  }
  throw new Error('等待 Handoff 超时: ' + id);
}

try {
  app = await launchApp();
  const page = await app.firstWindow({ timeout: 30000 });
  await page.waitForLoadState('domcontentloaded');
  base = new URL(page.url()).origin;
  token = await page.evaluate(() => (window.cabinet && window.cabinet.authToken) || '');
  if (!token) throw new Error('没有从桌面窗口拿到访问凭据');
  const ping = await api('GET', '/api/ping');
  console.log('DESKTOP_URL', base);
  console.log('DESKTOP_ENTRY', JSON.stringify({ installed: !!installedExe, version: ping.version, stale: ping.stale }));

  const project = await api('POST', '/api/projects', {
    name: '桌面真实验收项目', dirs: [{ path: repo, primary: true }]
  });
  const task = await api('POST', '/api/tasks', {
    classify: false, project: project.name, project_id: project.id,
    title: '桌面闭环：补去重回归测试', category: '开发',
    text: '在 task-inbox/test-collaboration.mjs 增加 buildDecisionInbox 去重回归测试，并运行该测试。只改测试。'
  });
  await api('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/context', {
    body: '目标：补去重回归测试；验收：只改测试，node task-inbox/test-collaboration.mjs 退出码 0。',
    expectedVersion: 0
  });
  const dev = await api('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'dev', agent: 'opencode', working_directory: repo
  });
  const review = await api('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/sessions', {
    role: 'review', agent: 'codex', working_directory: repo
  });
  if (autoReview) {
    await api('PATCH', '/api/tasks/' + encodeURIComponent(task.id), {
      auto_review_session_id: review.session.id
    });
  }
  await api('POST', '/api/sessions/' + encodeURIComponent(dev.session.id) + '/turns', {
    text: '请在 task-inbox/test-collaboration.mjs 增加 buildDecisionInbox 去重回归测试（同任务/同问题/同共识版本 → 1 条、duplicate_count=2、source_ids 保留 2 个）；只改测试，运行 node task-inbox/test-collaboration.mjs 通过。完成后简短说明。'
  });
  const devDone = await waitTurn(dev.session.id);
  const devBefore = (await api('GET', '/api/sessions/' + encodeURIComponent(dev.session.id))).session.external_session_id;
  console.log('DEV_TURN', JSON.stringify({ id: devDone.id, status: devDone.status }));
  console.log('DEV_EXTERNAL_BEFORE', devBefore);

  // 从桌面窗口打开任务。
  await page.goto(base + '/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('.sect[data-k="materials"]').waitFor({ state: 'attached', timeout: 20000 });
  async function openSection(key) {
    await page.locator('[data-dr-tab="materials"]').click();
    await page.evaluate((k) => {
      const s = document.querySelector('.sect[data-k="' + k + '"]');
      if (!s) throw new Error('缺少区块: ' + k);
      if (!s.classList.contains('open')) s.querySelector('.sect-h .arw')?.click();
      for (const d of document.querySelectorAll('dialog[open]')) {
        if (!d.querySelector('.ask-fields')) d.close();
      }
    }, key);
  }
  await openSection('materials');
  const materials = page.locator('.sect[data-k="materials"]');
  async function chooseRole(role) {
    await page.evaluate((value) => {
      const sel = document.querySelector('.sect[data-k="materials"] select.mat-role');
      if (!sel) throw new Error('找不到材料角色选择器');
      sel.value = value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, role);
  }
  let reviewHandoff = null;
  let reviewDone = null;
  if (autoReview) {
    // 自动送审：不再点预览/发送，等 Cabinet 自己产生固定 Handoff。
    for (let i = 0; i < 120; i++) {
      const r = await api('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
      reviewHandoff = (r.handoffs || []).find((h) => h.role === 'review');
      if (reviewHandoff && reviewHandoff.status === 'delivered') break;
      await new Promise((res) => setTimeout(res, 500));
    }
    console.log('AUTO_REVIEW_HANDOFF', JSON.stringify(reviewHandoff && {
      id: reviewHandoff.id, status: reviewHandoff.status
    }));
    reviewDone = await waitTurn(review.session.id);
    console.log('REVIEW_TURN', JSON.stringify({ id: reviewDone.id, status: reviewDone.status }));
  } else {
    // 桌面：生成 review 预览 → 发送给 Codex。
    await chooseRole('review');
    await materials.locator('[data-material-preview]').click();
    await materials.locator('[data-handoff-send]').waitFor({ state: 'visible', timeout: 20000 });
    await materials.locator('[data-handoff-send]').click();
    reviewHandoff = await waitHandoff(task.id, (await api('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs')).handoffs[0].id);
    console.log('REVIEW_HANDOFF', JSON.stringify({ id: reviewHandoff.id, status: reviewHandoff.status }));
    reviewDone = await waitTurn(review.session.id);
    console.log('REVIEW_TURN', JSON.stringify({ id: reviewDone.id, status: reviewDone.status }));
  }

  // 桌面：生成 dev 预览 → 发回原 OpenCode。
  await chooseRole('dev');
  await materials.locator('[data-material-preview]').click();
  await materials.locator('[data-handoff-send]').waitFor({ state: 'visible', timeout: 20000 });
  await materials.locator('[data-handoff-send]').click();
  const devHandoff = await waitHandoff(task.id, (await api('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs')).handoffs[0].id);
  console.log('DEV_HANDOFF', JSON.stringify({ id: devHandoff.id, status: devHandoff.status }));
  const devDone2 = await waitTurn(dev.session.id);
  console.log('DEV_TURN_2', JSON.stringify({ id: devDone2.id, status: devDone2.status }));
  const devAfter = await api('GET', '/api/sessions/' + encodeURIComponent(dev.session.id));
  console.log('DEV_EXTERNAL_UNCHANGED', devAfter.session.external_session_id === devBefore);

  // 真实执行测试，然后从桌面登记结果。
  let testOutput = '';
  let testCode = 0;
  try {
    testOutput = execFileSync(process.execPath, ['task-inbox/test-collaboration.mjs'], {
      cwd: repo, encoding: 'utf8'
    }).trim();
  } catch (e) {
    testCode = e.status ?? 1;
    testOutput = String(e.stdout || '') + String(e.stderr || '');
  }
  console.log('TEST', JSON.stringify({ code: testCode, output: testOutput.slice(-200) }));

  const reviewSect = page.locator('.sect[data-k="review"]');
  await openSection('review');
  await reviewSect.locator('[data-test-evidence]').click();
  const evidenceDlg = page.locator('dialog[open]', { hasText: '登记真实测试结果' });
  await evidenceDlg.locator('.ask-field input').nth(0).fill('node task-inbox/test-collaboration.mjs');
  await evidenceDlg.locator('.ask-field input').nth(1).fill(String(testCode));
  await evidenceDlg.locator('.ask-field textarea').fill(testOutput.slice(-10000));
  await evidenceDlg.locator('.dlg-foot button.primary').click();
  await page.waitForTimeout(500);
  const artifacts = await api('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/artifacts');
  const evidence = (artifacts.artifacts || []).find((a) => a.kind === 'test');
  console.log('TEST_EVIDENCE', JSON.stringify(evidence && { id: evidence.id, meta: evidence.meta }));

  // 桌面：创建审理授权并开始审理。
  await reviewSect.locator('[data-review-policy]').click();
  const policyDlg = page.locator('dialog[open]', { hasText: '创建审理授权' });
  await policyDlg.locator('.ask-field textarea').fill('真实测试退出码 0，且只改指定范围');
  await policyDlg.locator('.ask-field .chk').click();
  await policyDlg.locator('.dlg-foot button.primary').click();
  await page.waitForTimeout(500);
  await reviewSect.locator('[data-review-start]').click();
  await page.waitForTimeout(1000);
  const reviews = await api('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/reviews');
  const latest = reviews.latest;
  console.log('REVIEW', JSON.stringify(latest && { id: latest.id, status: latest.status, decision: latest.decision }));
  await page.reload();
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('.sect[data-k="review"]').waitFor({ state: 'attached', timeout: 20000 });
  const reviewAfter = page.locator('.sect[data-k="review"]');
  await openSection('review');
  console.log('DESKTOP_REVIEW_TEXT', (await reviewAfter.innerText()).replace(/\s+/g, ' ').slice(0, 160));

  // 人工取舍：确认后回到同一个 dev Session；刷新/重启后仍能看到已确认/已送达。
  const decision = await api('POST', '/api/tasks/' + encodeURIComponent(task.id) + '/decisions', {
    question: '新增的回归测试是否保留？',
    options: [{ id: 'keep', label: '保留' }, { id: 'drop', label: '删除' }],
    targetSessionId: dev.session.id
  });
  await page.reload();
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('.sect[data-k="decisions"]').waitFor({ state: 'attached', timeout: 20000 });
  await openSection('decisions');
  const decSect = page.locator('.sect[data-k="decisions"]');
  await decSect.locator('.sel-btn').click();
  await page.locator('.sel-opt', { hasText: '保留' }).click();
  await decSect.locator('[data-decision-resolve]').click();
  const decisionHandoff = (await api('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs')).handoffs[0];
  await waitHandoff(task.id, decisionHandoff.id);
  const decisionTurn = await waitNewTurn(dev.session.id, devDone2.id);
  console.log('DECISION', JSON.stringify({ id: decision.decision.id, handoff: decisionHandoff.id, turn: decisionTurn.id }));
  await expectText(decSect, '已送达');

  await app.close();
  app = await launchApp();
  const page2 = await app.firstWindow({ timeout: 30000 });
  await page2.waitForLoadState('domcontentloaded');
  base = new URL(page2.url()).origin;
  token = await page2.evaluate(() => (window.cabinet && window.cabinet.authToken) || '');
  await page2.goto(base + '/#board');
  await page2.locator(`.card[data-id="${task.id}"]`).click();
  await page2.locator('[data-dr-tab="materials"]').click();
  await page2.locator('.sect[data-k="decisions"]').waitFor({ state: 'attached', timeout: 20000 });
  await page2.evaluate(() => {
    const s = document.querySelector('.sect[data-k="decisions"]');
    if (!s.classList.contains('open')) s.querySelector('.sect-h .arw')?.click();
  });
  const decSect2 = page2.locator('.sect[data-k="decisions"]');
  await expectText(decSect2, '已确认');
  await expectText(decSect2, '已送达');
  const afterRestart = await api('GET', '/api/tasks/' + encodeURIComponent(task.id) + '/handoffs');
  const persisted = (afterRestart.handoffs || []).find((h) => h.id === decisionHandoff.id);
  console.log('RESTART_DECISION', JSON.stringify(persisted && { id: persisted.id, status: persisted.status }));

  // 中途断点：真实 Turn 正在跑时直接退出桌面，重启后只能标 unknown；
  // 等外部执行结束后再发一轮，验证“能停、能续、要人工核对”。
  const midStart = Date.now();
  const midTurn = await api('POST', '/api/sessions/' + encodeURIComponent(dev.session.id) + '/turns', {
    text: '请先等待 20 秒，然后只回复：中途重启测试完成。不要修改任何文件。'
  });
  let startedMid = false;
  for (let i = 0; i < 40; i++) {
    const s = await api('GET', '/api/sessions/' + encodeURIComponent(dev.session.id));
    if (s.running?.id === midTurn.turn.id || s.session?.last_turn?.id === midTurn.turn.id) {
      startedMid = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!startedMid) throw new Error('中途 Turn 没有进入运行态');
  await app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => {});
  await app.close().catch(() => {});
  app = await launchApp();
  const page3 = await app.firstWindow({ timeout: 30000 });
  await page3.waitForLoadState('domcontentloaded');
  base = new URL(page3.url()).origin;
  token = await page3.evaluate(() => (window.cabinet && window.cabinet.authToken) || '');
  let midStatus = '';
  for (let i = 0; i < 30; i++) {
    const s = await api('GET', '/api/sessions/' + encodeURIComponent(dev.session.id));
    const t = s.running || s.session?.last_turn;
    if (t && t.id === midTurn.turn.id && ['completed', 'failed', 'interrupted', 'unknown'].includes(t.status)) {
      midStatus = t.status;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log('MIDTURN_STATUS', JSON.stringify({ status: midStatus, recoveryMs: Date.now() - midStart }));
  // 让被切断的 OpenCode 外部轮自行结束，再验证能继续发新消息。
  await new Promise((r) => setTimeout(r, 25000));
  const resumed = await api('POST', '/api/sessions/' + encodeURIComponent(dev.session.id) + '/turns', {
    text: '只回复：继续成功。不要修改任何文件。'
  });
  const resumedDone = await waitNewTurn(dev.session.id, midTurn.turn.id);
  console.log('MIDTURN_RESUME', JSON.stringify({ id: resumed.turn.id, status: resumedDone.status }));

  const ok = devDone.status === 'completed'
    && reviewDone.status === 'completed'
    && devDone2.status === 'completed'
    && reviewHandoff.status === 'delivered'
    && devHandoff.status === 'delivered'
    && !!devBefore && devAfter.session.external_session_id === devBefore
    && testCode === 0
    && !!evidence && Number(evidence.meta.exitCode) === 0
    && latest && latest.status === 'closed' && latest.decision === 'approved'
    && decisionTurn.status === 'completed'
    && persisted && persisted.status === 'delivered'
    && ['unknown', 'interrupted'].includes(midStatus)
    && resumedDone.status === 'completed';
  console.log('DESKTOP_REAL_OK', ok);
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.error('DESKTOP_REAL_FAILED', e.message);
  process.exitCode = 1;
} finally {
  try { await app?.close(); } catch { /* ignore */ }
  if (!process.env.CABINET_DESKTOP_KEEP) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
