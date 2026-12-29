import { devDir, test } from './dev-workspace.mjs';
import { expect } from '@playwright/test';
import {
  addDecision, addSession, apiPost, expectTexts, getTask, openMoreAction, saveContext, seedTask, title
} from './helpers.mjs';

const seedDec = (request, taskId, question = '全局问题：A 还是 B？', extra = {}) =>
  addDecision(request, taskId, { question, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], ...extra });

const failDecisions = (page) => page.route('**/api/decisions/open', (route) => route.fulfill({
  status: 500, json: { error: '决策接口故障' }
}));

test('全局待决定聚合，任务可暂停/恢复', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-inbox2b', { title: title('2B 待决定'), category: '开发' });
  await saveContext(request, task.id, '目标：验证全局待决定');
  const session = await addSession(request, task.id, { role: 'dev', agent: 'opencode', working_directory: devDir });
  await seedDec(request, task.id, '全局问题：A 还是 B？', { targetSessionId: session.id });
  await apiPost(request, `/api/sessions/${session.id}/turns`, { text: 'slow 在途工作' });

  await page.goto('/');
  await page.click('#navDecisions');
  const dlg = page.locator('#decDlg');
  await expect(dlg).toBeVisible();
  await expectTexts(dlg, ['汇总所有任务中待确认的决策与审理事项，点击任意一条跳转处理。', '全局问题：A 还是 B？']);
  await dlg.getByRole('button', { name: /全局问题：A 还是 B/ }).click();
  await expect(page.locator('#drawer')).toHaveClass(/on/);

  await expect(page.locator('.sect[data-k="decisions"] .dec-q')).toBeVisible();
  await openMoreAction(page, '运行与接管');
  const runtime = page.locator('.sect[data-k="runtime"]');
  await expect(runtime).toContainText('仍在执行');
  for (const state of ['paused', 'active']) {
    await runtime.locator(`[data-runtime="${state}"]`).click();
    await expect.poll(async () => (await getTask(request, task.id)).task.runtime_state).toBe(state);
  }
});

test('全局待决定：决策失败不拖累审理，数量显示未知而不是 0', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-inbox2b-split', { title: title('2B 审理独立'), category: '开发' });
  await saveContext(request, task.id, '目标：验证决策与审理独立加载');
  await seedDec(request, task.id, '全局决策问题：A 还是 B？');
  await apiPost(request, `/api/tasks/${task.id}/review-policies`, {
    acceptanceItems: ['页面可用'], requireDiff: false, requireTest: false, autoClose: false
  });
  const started = await apiPost(request, `/api/tasks/${task.id}/review/start`, {});
  expect(['waiting_decision', 'blocked']).toContain(started.review.status);

  await failDecisions(page);
  const reviewsReady = page.waitForResponse((r) => r.url().includes('/api/reviews/open') && r.status() === 200);
  await page.goto('/');
  await reviewsReady;

  const cnt = page.locator('#cntDecisions');
  await page.click('#navDecisions');
  const dlg = page.locator('#decDlg');
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toContainText('决策加载失败，暂无可显示数据');
  await expect(dlg).toContainText('审理待确认：');
  await expect(dlg).not.toContainText('全局决策问题');
  await expect(cnt).toHaveText('—');

  await page.unroute('**/api/decisions/open');
  await dlg.locator('[data-inbox-retry="decisions"]').click();
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toHaveCount(0);
  await expect(dlg).toContainText('全局决策问题');
  await expect(cnt).toHaveText(/^\d+$/);
});

test('全局待决定：失败保留旧数据、提示过期并可重试', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-inbox2b-stale', { title: title('2B 旧数据'), category: '开发' });
  await seedDec(request, task.id, '保留旧数据的问题');

  await page.goto('/');
  await page.click('#navDecisions');
  const dlg = page.locator('#decDlg');
  const cnt = page.locator('#cntDecisions');
  await expect(dlg).toContainText('保留旧数据的问题');
  await expect(cnt).toHaveText(/^\d+$/);
  const before = await cnt.textContent();

  await failDecisions(page);
  await page.evaluate(() => window.loadDecisionInbox());
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toContainText('决策加载失败，显示上次数据（可能已过期）');
  await expect(dlg).toContainText('保留旧数据的问题');
  await expect(cnt).toHaveText(before);

  await page.unroute('**/api/decisions/open');
  await dlg.locator('[data-inbox-retry="decisions"]').click();
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toHaveCount(0);
  await expect(cnt).toHaveText(before);
});

test('全局待决定：轮询同步新增与处理后的数量', async ({ page, request }) => {
  await page.goto('/');
  const cnt = page.locator('#cntDecisions');
  await expect(cnt).toHaveText(/^\d+$/);
  const before = Number(await cnt.textContent());

  const { task } = await seedTask(request, 'p-inbox2b-poll', { title: title('2B 轮询'), category: '开发' });
  const decision = await seedDec(request, task.id, '轮询新增的问题');
  await expect(cnt).toHaveText(String(before + 1), { timeout: 12000 });
  await apiPost(request, `/api/decisions/${decision.id}/resolve`, { optionId: 'a' });
  await expect(cnt).toHaveText(String(before), { timeout: 12000 });
});
