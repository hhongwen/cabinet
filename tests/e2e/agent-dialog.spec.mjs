import { test, expect } from '@playwright/test';
import process from 'node:process';
import { getSessions, openCard, seedTask, title } from './helpers.mjs';

test('挂 Agent：选择角色后弹窗保留并真正提交', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-agent-role', { title: title('角色选择') });
  const models = [{ id: 'test/a' }, { id: 'test/b' }];
  await page.route('**/api/models', (route) => route.fulfill({ json: { agents: { opencode: models, codex: models } } }));
  const catalogue = page.waitForResponse('**/api/models');
  await openCard(page, task.id, { tab: 'agents' });
  await catalogue;

  const quick = page.locator('#agentQuick');
  await quick.locator('.agent-quick-role').selectOption('plan');
  await quick.getByRole('button', { name: '展开模型清单' }).click();
  await quick.getByRole('option', { name: 'test/b' }).click();
  await expect(quick.getByRole('combobox', { name: '会话模型' })).toHaveValue('test/b');

  const custom = page.locator('[data-agent-new="1"]');
  await expect(custom).toHaveText('自定义新建…');
  await expect(custom).toHaveAttribute('title', '自定义 Agent、角色与工作目录');
  await custom.click();

  const dlg = page.locator('.rel-dlg');
  const model = dlg.getByRole('combobox', { name: '模型' });
  await expect(model).toBeVisible();
  const roleSel = dlg.locator('.agent-form .sel').nth(0);
  await roleSel.locator('.sel-btn').click();
  await roleSel.locator('.sel-opt', { hasText: '审阅' }).click();
  await expect(dlg).toBeVisible();
  await expect(roleSel.locator('.lbl')).toHaveText('审阅');
  await expect(dlg.locator('.agent-role')).toHaveValue('review');

  await dlg.getByRole('button', { name: '展开模型清单' }).click();
  await expect(dlg.getByRole('option', { name: 'test/b' })).toBeVisible();
  await model.press('Escape');
  await expect(dlg).toBeVisible();
  await expect(model).toHaveAttribute('aria-expanded', 'false');
  await dlg.getByRole('button', { name: '展开模型清单' }).click();
  await model.press('ArrowDown');
  await model.press('Enter');
  await expect(model).toHaveValue('test/b');

  await dlg.locator('.agent-dir').fill(process.cwd());
  await dlg.locator('[data-ok]').click();
  await expect(dlg).toBeHidden();
  await expect(page.locator('#drAgents')).toContainText('审阅');
  expect(await getSessions(request, task.id)).toEqual([expect.objectContaining({ role: 'review', model: 'test/b' })]);
});
