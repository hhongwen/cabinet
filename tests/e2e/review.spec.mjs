import { test, expect } from '@playwright/test';
import {
  addSession, apiGet, apiPost, getTask, insertArtifact, openCard, openMoreAction, saveContext, seedTask, title
} from './helpers.mjs';

test('全局待决定：打开指定审理并仅确认该记录', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-review', { title: title('审理展示'), category: '开发' });
  await saveContext(request, task.id, '目标：验证审理');
  await apiPost(request, `/api/tasks/${task.id}/review-policies`, {
    acceptance: '人工确认即可', autoClose: false, maxRounds: 2, requireDiff: false, requireTest: false
  });
  const startRoute = `/api/tasks/${task.id}/review/start`;
  const sect = await openCard(page, task.id, { tab: 'materials', sect: 'review' });
  await expect(sect.locator('.sect-h button')).toHaveCount(1);
  await sect.locator('.sect-toggle').press('Enter');
  const actions = sect.locator('.sect-b .dec-act');
  await expect(actions.getByRole('button')).toHaveText(['更新审理授权', '登记测试结果', '开始审理', '人工结案']);
  const firstRes = page.waitForResponse((res) => res.url().endsWith(startRoute) && res.request().method() === 'POST');
  await actions.getByRole('button', { name: '开始审理' }).click();
  const first = (await (await firstRes).json()).review;
  await expect(sect.locator('.sect-toggle')).toContainText('受控审理 ·');
  await page.locator('#drClose').click();
  const second = (await apiPost(request, startRoute, {})).review;

  await page.click('#navDecisions');
  await expect(page.locator('#decDlg')).toContainText('审理待确认');
  await page.locator(`#decDlg [data-record="${first.id}"]`).click();
  await expect(sect).toBeVisible();
  await sect.getByRole('button', { name: '人工确认', exact: true }).click();
  await expect(sect).toContainText('待验收');
  await expect(sect.locator('[data-review-action="approve"]')).toHaveAttribute('data-review-id', first.id);

  const noteDlg = page.locator('dialog[open]', { hasText: '人工决定依据' });
  for (const dismiss of [() => noteDlg.getByRole('button', { name: '取消' }).click(), () => page.keyboard.press('Escape')]) {
    await sect.getByRole('button', { name: '人工通过' }).click();
    await expect(noteDlg).toBeVisible();
    await dismiss();
    await expect(noteDlg).toHaveCount(0);
  }
  const { cases: pending } = await apiGet(request, `/api/tasks/${task.id}/reviews`);
  expect(pending.find((c) => c.id === first.id).status).toBe('waiting_decision');

  await sect.getByRole('button', { name: '人工通过' }).click();
  await noteDlg.locator('.ask-field input').fill('人工复核通过');
  await noteDlg.locator('.dlg-foot button.primary').click();
  await expect(sect).toContainText('已结案');
  const { cases } = await apiGet(request, `/api/tasks/${task.id}/reviews`);
  expect(cases.find((c) => c.id === first.id).status).toBe('closed');
  expect(cases.find((c) => c.id === second.id).status).toBe('superseded');
  expect((await getTask(request, task.id)).task.status).toBe('done');
});

test('受控审理：缺证、失败、旧 Diff 和人工通过都有可操作的下一步', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-review-evidence', { title: title('测试证据'), category: '开发' });
  await saveContext(request, task.id, '目标：真实测试通过后结案');
  const addDiff = (id, content) => insertArtifact(task.id, { id, rel: `artifacts/${id}.diff`, content });
  const diffId = 'art_e2e_review_diff';
  addDiff(diffId, 'diff --git a/a b/a\n+ok\n');
  await apiPost(request, `/api/tasks/${task.id}/review-policies`, {
    acceptance: '真实测试通过', autoClose: false, maxRounds: 1, requireDiff: true, requireTest: true
  });
  const { review } = await apiPost(request, `/api/tasks/${task.id}/review/start`, {});
  await apiPost(request, `/api/reviews/${review.id}/acceptance`, { itemId: 'a1', mode: 'manual' });

  await openCard(page, task.id);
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
  expect(await code.evaluate((el) => el.validity.valueMissing)).toBe(true);
  for (const exitCode of [undefined, '', '  ', null, false]) {
    const body = await apiPost(request, `/api/tasks/${task.id}/test-evidence`, {
      command: 'node test.js', exitCode, diffArtifactId: diffId
    }, 400);
    expect(body.error).toContain('有效退出码');
  }
  expect((await apiGet(request, `/api/tasks/${task.id}/artifacts`)).artifacts.some((x) => x.kind === 'test')).toBe(false);
  await code.fill('1');
  await evidenceDlg.locator('.dlg-foot button.primary').click();
  await expect(overview).toContainText('当前 Diff 的测试未通过');
  await expect(overview.locator('.primary')).toHaveText('登记测试结果');

  const recordPassingTest = async (btn) => {
    await btn.click();
    await evidenceDlg.getByRole('textbox', { name: '测试命令' }).fill('node test.js');
    await code.fill('0');
    await evidenceDlg.locator('.ask-field textarea').fill('test passed');
    await evidenceDlg.locator('.dlg-foot button.primary').click();
  };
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
  await page.getByRole('dialog', { name: '人工决定依据（可选）' }).getByRole('button', { name: '确定' }).click();
  await expect(sect).toContainText('已结案');

  const { artifacts } = await apiGet(request, `/api/tasks/${task.id}/artifacts`);
  const currentTest = artifacts.find((x) => x.kind === 'test' && x.meta?.diff_id === latestDiff);
  const { latest: final } = await apiGet(request, `/api/tasks/${task.id}/reviews`);
  expect(final).toMatchObject({ id: review.id, rounds: 1, decision: 'approved' });
  expect(final.evidence_ids).toContain(currentTest.id);
  expect(final.checks['evidence:test'].ok).toBe(true);
});

test('固定自动送审：从桌面选择 review Session', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-auto-review', { title: title('自动送审'), category: '开发' });
  const review = await addSession(request, task.id, { role: 'review', agent: 'codex', working_directory: process.cwd() });
  await openCard(page, task.id);
  await openMoreAction(page, '自动送审设置');
  const auto = page.locator('.sect[data-k="auto-review"] .auto-review');
  await expect(auto).toContainText('自动送审');
  await page.evaluate((sid) => {
    const sel = document.querySelector('.auto-review-target');
    sel.value = sid;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, review.id);
  await auto.locator('[data-auto-review-save]').click();
  await expect.poll(async () => (await getTask(request, task.id)).task.auto_review_session_id).toBe(review.id);
});
