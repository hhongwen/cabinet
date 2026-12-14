// 2A：受控审理等待人工，人工通过后结案。
import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

test('全局待决定：打开指定审理并仅确认该记录', async ({ page, request }) => {
  const name = title('p-review');
  await request.post('/api/projects', { data: { name } });
  const taskRes = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('审理展示'), category: '开发' }
  });
  const task = await taskRes.json();
  await request.post('/api/tasks/' + task.id + '/context', {
    data: { body: '目标：验证审理', expectedVersion: 0 }
  });
  await request.post('/api/tasks/' + task.id + '/review-policies', {
    data: { acceptance: '人工确认即可', autoClose: false, maxRounds: 2, requireDiff: false, requireTest: false }
  });
  const startRoute = '/api/tasks/' + task.id + '/review/start';
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="review"]');
  await expect(sect.locator('.sect-h button')).toHaveCount(1);
  await sect.locator('.sect-toggle').press('Enter');
  const actions = sect.locator('.sect-b .dec-act');
  await expect(actions.getByRole('button')).toHaveText(['更新审理授权', '登记测试结果', '开始审理', '人工结案']);
  const firstResponse = page.waitForResponse(res => res.url().endsWith(startRoute) && res.request().method() === 'POST');
  await actions.getByRole('button', { name: '开始审理' }).click();
  const first = (await (await firstResponse).json()).review;
  await expect(sect.locator('.sect-toggle')).toContainText('受控审理 ·');
  await page.locator('#drClose').click();
  const second = (await (await request.post(startRoute, { data: {} })).json()).review;

  await page.click('#navDecisions');
  await expect(page.locator('#decDlg')).toContainText('审理待确认');
  await page.locator(`#decDlg [data-record="${first.id}"]`).click();
  await expect(sect).toBeVisible();
  await sect.getByRole('button', { name: '人工确认', exact: true }).click();
  await expect(sect).toContainText('待验收');
  await expect(sect.locator('[data-review-action="approve"]')).toHaveAttribute('data-review-id', first.id);
  await sect.getByRole('button', { name:'人工通过' }).click();
  const noteDlg = page.locator('dialog[open]', { hasText: '人工决定依据' });
  await expect(noteDlg).toBeVisible();
  await noteDlg.getByRole('button', { name: '取消' }).click();
  await expect(noteDlg).toHaveCount(0);
  await sect.getByRole('button', { name:'人工通过' }).click();
  await page.keyboard.press('Escape');
  await expect(noteDlg).toHaveCount(0);
  const pending = (await (await request.get('/api/tasks/' + task.id + '/reviews')).json()).cases;
  expect(pending.find(c => c.id === first.id).status).toBe('waiting_decision');
  await sect.getByRole('button', { name:'人工通过' }).click();
  await noteDlg.locator('.ask-field input').fill('人工复核通过');
  await noteDlg.locator('.dlg-foot button.primary').click();
  await expect(sect).toContainText('已结案');
  const { cases } = await (await request.get('/api/tasks/' + task.id + '/reviews')).json();
  expect(cases.find(c => c.id === first.id).status).toBe('closed');
  expect(cases.find(c => c.id === second.id).status).toBe('superseded');
  expect((await (await request.get('/api/tasks/' + task.id)).json()).task.status).toBe('done');
});


test('受控审理：缺证、失败、旧 Diff 和人工通过都有可操作的下一步', async ({ page, request }) => {
  const name = title('p-review-evidence');
  await request.post('/api/projects', { data: { name } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('测试证据'), category: '开发' }
  })).json();
  await request.post('/api/tasks/' + task.id + '/context', {
    data: { body: '目标：真实测试通过后结案', expectedVersion: 0 }
  });

  const dataDir = path.join(os.tmpdir(), 'cabinet-e2e');
  function addDiff(id, diffText) {
    const rel = 'artifacts/' + id + '.diff';
    fs.mkdirSync(path.join(dataDir, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, rel), diffText, 'utf8');
    const sha = crypto.createHash('sha256').update(diffText).digest('hex');
    const db = new DatabaseSync(path.join(dataDir, 'tasks.db'));
    try {
      db.prepare(`INSERT INTO artifacts
        (id, task_id, source_kind, source_id, kind, path, sha256, bytes, media_type,
         check_state, check_note, meta, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, task.id, 'task', null, 'diff', rel, sha, Buffer.byteLength(diffText),
        'text/x-diff', 'checked', '', '{}', new Date().toISOString()
      );
    } finally { db.close(); }
  }
  const diffId = 'art_e2e_review_diff';
  addDiff(diffId, 'diff --git a/a b/a\n+ok\n');
  await request.post('/api/tasks/' + task.id + '/review-policies', {
    data: { acceptance: '真实测试通过', autoClose: false, maxRounds: 1, requireDiff: true, requireTest: true }
  });
  const review = (await (await request.post('/api/tasks/' + task.id + '/review/start', { data: {} })).json()).review;
  await request.post('/api/reviews/' + review.id + '/acceptance', { data: { itemId: 'a1', mode: 'manual' } });

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const overview = page.locator('#drOverview .dr-next');
  await expect(overview).toContainText('待补证');
  await expect(overview.locator('.primary')).toHaveText('登记测试结果');
  await overview.locator('.primary').click();
  const evidenceDlg = page.locator('dialog[open]', { hasText: '登记真实测试结果' });
  await expect(evidenceDlg).toBeVisible();
  await evidenceDlg.getByRole('textbox', { name: '测试命令' }).fill('node test.js');
  const code = evidenceDlg.getByRole('spinbutton');
  await evidenceDlg.locator('.dlg-foot button.primary').click();
  await expect(evidenceDlg).toBeVisible();
  expect(await code.evaluate(el => el.validity.valueMissing)).toBe(true);
  for (const exitCode of [undefined, '', '  ', null, false]) {
    const response = await request.post('/api/tasks/' + task.id + '/test-evidence', {
      data: { command: 'node test.js', exitCode, diffArtifactId: diffId }
    });
    expect(response.status()).toBe(400);
    expect((await response.json()).error).toContain('有效退出码');
  }
  const before = await (await request.get('/api/tasks/' + task.id + '/artifacts')).json();
  expect(before.artifacts.some(x => x.kind === 'test')).toBe(false);
  await code.fill('1');
  await evidenceDlg.locator('.dlg-foot button.primary').click();
  await expect(overview).toContainText('当前 Diff 的测试未通过');
  await expect(overview.locator('.primary')).toHaveText('登记测试结果');

  async function recordPassingTest(primary){
    await primary.click();
    await evidenceDlg.getByRole('textbox', { name: '测试命令' }).fill('node test.js');
    await code.fill('0');
    await evidenceDlg.locator('.ask-field textarea').fill('test passed');
    await evidenceDlg.locator('.dlg-foot button.primary').click();
  }
  await recordPassingTest(overview.locator('.primary'));
  await expect(overview.locator('.primary')).toHaveText('查看并确认');

  const latestDiff = 'art_e2e_review_latest_diff';
  addDiff(latestDiff, 'diff --git a/a b/a\n+changed\n');
  await page.reload();
  await page.locator('#navDecisions').click();
  await page.locator(`#decDlg [data-record="${review.id}"]`).click();
  const sect = page.locator('.sect[data-k="review"]');
  const primary = sect.locator('.primary');
  await expect(sect).toContainText('已有测试未绑定最新 Diff');
  await expect(primary).toHaveText('登记测试结果');
  await expect(sect.getByRole('button', { name: '人工通过' })).toHaveCount(0);

  await recordPassingTest(primary);
  await expect(primary).toHaveText('人工通过');
  await expect(primary).toBeFocused();
  await primary.click();
  await page.getByRole('dialog', { name:'人工决定依据（可选）' }).getByRole('button', { name:'确定' }).click();
  await expect(sect).toContainText('已结案');

  const artifacts = (await (await request.get('/api/tasks/' + task.id + '/artifacts')).json()).artifacts;
  const currentTest = artifacts.find((x) => x.kind === 'test' && x.meta?.diff_id === latestDiff);
  const final = (await (await request.get('/api/tasks/' + task.id + '/reviews')).json()).latest;
  expect(final.id).toBe(review.id);
  expect(final.rounds).toBe(1);
  expect(final.decision).toBe('approved');
  expect(final.evidence_ids).toContain(currentTest.id);
  expect(final.checks['evidence:test'].ok).toBe(true);
});


test('固定自动送审：从桌面选择 review Session', async ({ page, request }) => {
  const name = title('p-auto-review');
  await request.post('/api/projects', { data: { name } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('自动送审'), category: '开发' }
  })).json();
  const review = (await (await request.post('/api/tasks/' + task.id + '/sessions', {
    data: { role: 'review', agent: 'codex', working_directory: process.cwd() }
  })).json()).session;

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.getByLabel('更多操作').click();
  await page.getByRole('button', { name: '自动送审设置' }).click();
  const auto = page.locator('.sect[data-k="auto-review"] .auto-review');
  await expect(auto).toContainText('自动送审');
  await page.evaluate((sid) => {
    const sel = document.querySelector('.auto-review-target');
    sel.value = sid;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, review.id);
  await auto.locator('[data-auto-review-save]').click();
  await expect.poll(async () => {
    const r = await (await request.get('/api/tasks/' + task.id)).json();
    return r.task.auto_review_session_id;
  }).toBe(review.id);
});
