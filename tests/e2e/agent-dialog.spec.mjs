// 挂 Agent 会话弹窗：自定义下拉选完角色后，弹窗不能被误关、选项不能被重置。
import { test, expect } from '@playwright/test';
import process from 'node:process';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

test('挂 Agent：选择角色后弹窗保留并真正提交', async ({ page, request }) => {
  const name = title('p-agent-role');
  await request.post('/api/projects', { data: { name } });
  const res = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('角色选择') }
  });
  expect(res.ok()).toBeTruthy();
  const task = await res.json();

  const models = [{ id: 'test/a' }, { id: 'test/b' }];
  await page.route('**/api/models', route => route.fulfill({
    json: { agents: { opencode: models, codex: models } }
  }));
  const catalogue = page.waitForResponse('**/api/models');
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.click('[data-dr-tab="agents"]');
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

  // 第一个 .sel 是角色。选「审阅」后，pickSel 会重建菜单节点；
  // 如果事件继续冒泡，document 的「点外面关闭」会把整个弹窗收掉。
  await dlg.locator('.agent-form .sel').nth(0).locator('.sel-btn').click();
  await dlg.locator('.agent-form .sel').nth(0).locator('.sel-opt', { hasText: '审阅' }).click();

  await expect(dlg).toBeVisible();
  await expect(dlg.locator('.agent-form .sel').nth(0).locator('.lbl')).toHaveText('审阅');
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
  const saved = await request.get(`/api/tasks/${task.id}/sessions`);
  expect((await saved.json()).sessions).toEqual([
    expect.objectContaining({ role: 'review', model: 'test/b' })
  ]);
});
