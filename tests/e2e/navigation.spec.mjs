import { test, expect } from '@playwright/test';
import { cardOf, seedTask, title } from './helpers.mjs';

test('点侧栏项目只显示该项目任务', async ({ page, request }) => {
  const { task: a } = await seedTask(request, 'p-nav-A', { title: title('属于A') });
  const { project: p2, task: b } = await seedTask(request, 'p-nav-B', { title: title('属于B') });
  await page.goto('/#board');
  await expect(cardOf(page, a.id)).toBeVisible();
  await expect(cardOf(page, b.id)).toBeVisible();

  await page.locator('#navProjects .nav-link', { hasText: p2.name }).click();
  await expect(cardOf(page, b.id)).toBeVisible();
  await expect(cardOf(page, a.id)).toHaveCount(0);

  await page.locator('#navMenu [data-filter="all"]').click();
  await expect(cardOf(page, a.id)).toBeVisible();
});
