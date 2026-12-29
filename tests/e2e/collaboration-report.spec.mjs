import { devDir, test } from './dev-workspace.mjs';
import { expect } from '@playwright/test';
import { addSession, apiGet, apiPost, expectNoOverflow, expectTexts, openCard, seedTask, title } from './helpers.mjs';

test('任务概览显示本任务的用量且未上报费用不显示免费', async ({ page, request }) => {
  const { task } = await seedTask(request, '资源报告', { title: title('资源报告') }, {
    dirs: [{ path: devDir, primary: true }]
  });
  const session = await addSession(request, task.id, { agent: 'opencode', role: 'dev', working_directory: devDir });
  await apiPost(request, `/api/sessions/${session.id}/turns`, { text: 'CAB-EXP-002' });
  const read = async () => (await apiGet(request, `/api/tasks/${task.id}/sessions`)).collaboration;
  await expect.poll(async () => (await read())?.measured_count).toBe(1);
  expect((await read()).totals).toMatchObject({ input_tokens: 345, cache_read_tokens: 120, cost: null });

  const ov = await openCard(page, task.id);
  const panel = ov.locator('details').filter({ hasText: 'AI 协作报告' }).last();
  await panel.locator('summary').first().click();
  await expectTexts(panel, ['345', '120', '未知']);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(panel).toBeVisible();
  await expectNoOverflow(panel, 2);
});
