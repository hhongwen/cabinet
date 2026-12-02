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

  await page.goto('/');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.click('[data-dr-tab="agents"]');
  await page.click('[data-agent-new]');

  const dlg = page.locator('.rel-dlg');
  await expect(dlg).toBeVisible();

  // 第一个 .sel 是角色。选「审阅」后，pickSel 会重建菜单节点；
  // 如果事件继续冒泡，document 的「点外面关闭」会把整个弹窗收掉。
  await dlg.locator('.agent-form .sel').nth(0).locator('.sel-btn').click();
  await dlg.locator('.agent-form .sel').nth(0).locator('.sel-opt', { hasText: '审阅' }).click();

  await expect(dlg).toBeVisible();
  await expect(dlg.locator('.agent-form .sel').nth(0).locator('.lbl')).toHaveText('审阅');
  await expect(dlg.locator('.agent-role')).toHaveValue('review');

  // 填一个真实目录并提交，确认角色不是只在 UI 里变了。
  await dlg.locator('.agent-dir').fill(process.cwd());
  await dlg.locator('[data-ok]').click();
  await expect(dlg).toBeHidden();
  await expect(page.locator('#drAgents')).toContainText('审阅');
});
