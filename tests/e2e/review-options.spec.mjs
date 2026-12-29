import { test, expect } from '@playwright/test';
import { apiPost, getSessions, openCard, seedTask, title, withSettings } from './helpers.mjs';

test('送审前区分普通审阅、强复核与档位，配置入口直达角色', async ({ page, request }) => {
  const roles = {
    design_review: { agent: 'opencode', model: 'magpie/auto/glm-5.3-flash', effort: 'xhigh' },
    design_review_strong: { agent: '', model: '' },
    plan: { agent: 'opencode', model: 'planner' }
  };
  await withSettings(request, { role_defaults: roles }, async () => {
    const { task } = await seedTask(request, '审阅检查', { title: title('汇总方案') }, {
      dirs: [{ path: process.cwd(), primary: true }]
    });
    await apiPost(request, `/api/tasks/${task.id}/dispatch`, { role: 'plan' });
    await expect.poll(async () => (await getSessions(request, task.id))[0]?.last_turn?.status).toBe('completed');

    const ov = await openCard(page, task.id);
    await expect(ov.locator('[aria-label="送审配置"]')).toContainText('glm-5.3-flash');
    await expect(ov.locator('#drStrongReview')).toBeDisabled();
    const reviewBtn = ov.locator('[data-flow-review-plan]');
    await expect(reviewBtn).toBeEnabled();
    await expect(reviewBtn).toBeInViewport();
    await expect(ov.getByText('方案全文')).toBeVisible();

    await ov.getByText(/^审阅设置/).click();
    await ov.getByRole('button', { name: '配置强模型复核' }).click();
    const model = page.locator('#c-rd-design_review_strong');
    const effort = page.locator('#cfg-role-advanced [data-role="design_review_strong"] [data-role-effort]');
    await expect(page.locator('[data-role="design_review"] [data-role-effort]')).toHaveValue('xhigh');
    for (const [val, expected] of [['magpie/auto/glm-5.3-flash', 'max'], ['another/model', '']]) {
      await model.fill(val);
      await model.press('Tab');
      await expect(effort).toHaveValue(expected);
    }
    await expect(page.locator('#cfg-role-advanced [data-role="design_review_strong"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#cfg')).not.toBeVisible();

    await ov.getByText('本次 OpenCode 审阅用默认档位').click();
    let sent;
    await page.route('**/review-plan', (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({ status: 202, json: { queued: true } });
    });
    await reviewBtn.click();
    await expect.poll(() => sent).toMatchObject({ strongReview: false, defaultReviewEffort: true });
  });
});
