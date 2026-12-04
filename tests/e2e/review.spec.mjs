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
  const first = (await (await request.post('/api/tasks/' + task.id + '/review/start', { data: {} })).json()).review;
  const second = (await (await request.post('/api/tasks/' + task.id + '/review/start', { data: {} })).json()).review;

  await page.goto('/');
  await page.click('#navDecisions');
  await expect(page.locator('#decDlg')).toContainText('审理待确认');
  await page.locator(`#decDlg [data-record="${first.id}"]`).click();
  const sect = page.locator('.sect[data-k="review"]');
  await expect(sect).toBeVisible();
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
  expect(cases.find(c => c.id === second.id).status).toBe('waiting_decision');
});


test('受控审理：桌面登记真实测试结果后可结案', async ({ page, request }) => {
  const name = title('p-review-evidence');
  await request.post('/api/projects', { data: { name } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('测试证据'), category: '开发' }
  })).json();
  await request.post('/api/tasks/' + task.id + '/context', {
    data: { body: '目标：真实测试通过后结案', expectedVersion: 0 }
  });

  const dataDir = path.join(os.tmpdir(), 'cabinet-e2e');
  const rel = 'artifacts/e2e-review.diff';
  fs.mkdirSync(path.join(dataDir, 'artifacts'), { recursive: true });
  const diffText = 'diff --git a/a b/a\n+ok\n';
  fs.writeFileSync(path.join(dataDir, rel), diffText, 'utf8');
  const sha = crypto.createHash('sha256').update(Buffer.from(diffText)).digest('hex');
  const diffId = 'art_e2e_review_diff';
  const db = new DatabaseSync(path.join(dataDir, 'tasks.db'));
  try {
    db.prepare(`INSERT INTO artifacts
      (id, task_id, source_kind, source_id, kind, path, sha256, bytes, media_type,
       check_state, check_note, meta, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      diffId, task.id, 'task', null, 'diff', rel, sha, Buffer.byteLength(diffText),
      'text/x-diff', 'checked', '', '{}', new Date().toISOString()
    );
  } finally { db.close(); }
  await request.post('/api/tasks/' + task.id + '/review-policies', {
    data: { acceptance: '真实测试通过', autoClose: true, maxRounds: 2, requireDiff: true, requireTest: true }
  });

  await page.goto('/');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="review"]');
  await sect.locator('.sect-h').click();
  await sect.locator('[data-test-evidence]').click();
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
  await code.fill('0');
  await evidenceDlg.locator('.ask-field textarea').fill('test passed');
  await evidenceDlg.locator('.dlg-foot button.primary').click();
  await expect.poll(async () => {
    const r = await (await request.get('/api/tasks/' + task.id + '/artifacts')).json();
    const a = (r.artifacts || []).find((x) => x.kind === 'test');
    return a?.meta?.diff_id;
  }).toBe(diffId);

  const review = await (await request.post('/api/tasks/' + task.id + '/review/start', { data: {} })).json();
  expect(review.review.status).toBe('closed');
  expect(review.review.decision).toBe('approved');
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

  await page.goto('/');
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
