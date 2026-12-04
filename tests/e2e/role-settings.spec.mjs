// 1B-2 C1：角色 Prompt 版本与 Adapter 能力在设置里可见、可保存。
import { test, expect } from '@playwright/test';

test('设置：角色 Prompt 保存新版本，能力登记可见', async ({ page, request }) => {
  await page.goto('/');
  await page.click('#settingsBtn');
  await expect(page.locator('#c-capabilities')).toContainText('opencode');
  await expect(page.locator('#c-role-prompt')).not.toHaveValue('');
  const before = await page.locator('#c-role-hint').textContent();
  await page.locator('#c-role-prompt').fill('规划 v2：只做最小必要方案');
  await page.locator('#c-role-save').click();
  await expect(page.locator('#c-role-hint')).toContainText('已保存 v2');
  const roles = await (await request.get('/api/roles')).json();
  const plan = (roles.roles || []).filter((x) => x.role === 'plan').sort((a, b) => b.version - a.version)[0];
  expect(plan.version).toBe(2);
  expect(plan.prompt).toContain('只做最小必要方案');
  expect(before).toContain('v1');
});
