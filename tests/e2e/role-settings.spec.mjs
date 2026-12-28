// 1B-2 C1：角色 Prompt 版本与 Adapter 能力在设置里可见、可保存。
import { test, expect } from '@playwright/test';

test('设置：角色 Prompt 保存新版本，能力登记可见', async ({ page, request }) => {
  await page.goto('/');
  await page.click('#settingsBtn');
  await expect(page.getByRole('tab', { name: '常规与模型' })).toBeFocused();
  await expect(page.locator('#c-capabilities')).toBeVisible();
  await expect(page.locator('#c-capabilities')).toContainText('opencode');
  await page.keyboard.press('ArrowRight');
  const rolesTab = page.getByRole('tab', { name: '角色与 Prompt' });
  await expect(rolesTab).toBeFocused();
  await page.keyboard.press('Space');
  await expect(rolesTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#c-capabilities')).toBeHidden();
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
  await page.keyboard.press('Escape');
  await expect(page.locator('#settingsBtn')).toBeFocused();
});

test('设置：读取失败时禁止保存，重新加载成功后恢复保存', async ({ page }) => {
  let failSettings = true;
  let saves = 0;
  await page.route('**/api/settings', route => {
    if (route.request().method() === 'POST') {
      saves += 1;
      return route.fulfill({ status: 500 });
    }
    return failSettings ? route.fulfill({ status: 503 }) : route.continue();
  });

  await page.goto('/');
  await page.click('#settingsBtn');
  const dialog = page.getByRole('dialog', { name: '设置' });
  const save = dialog.getByRole('button', { name: '保存', exact: true });
  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('读取设置失败，请关闭后重试：HTTP 503');
  await expect(save).toBeDisabled();
  await dialog.locator('form').dispatchEvent('submit', { cancelable: true });
  await expect(alert).toContainText('读取设置失败');

  await dialog.getByRole('button', { name: '取消' }).click();
  failSettings = false;
  await page.click('#settingsBtn');
  await expect(save).toBeEnabled();
  await expect(alert).toBeHidden();
  expect(saves).toBe(0);
});

test('设置：飞书页签加载群绑定并在离开或关闭时停止轮询', async ({ page }) => {
  let statusRequests = 0;
  await page.clock.install();
  await page.route('**/api/feishu/status', route => {
    statusRequests += 1;
    return route.fulfill({ json: {
      state: 'connected', bot: { name: `测试机器人 ${statusRequests}` },
      bindings: [{ chat_id: 'oc_test', chat_name: '测试群', role: 'admin' }]
    } });
  });
  await page.goto('/');
  await page.click('#settingsBtn');
  const feishu = page.getByRole('tab', { name: '飞书接入' });
  await expect(page.locator('#f-app-id')).toBeHidden();
  expect(statusRequests).toBe(0);

  await feishu.click();
  await expect(page.locator('#f-app-id')).toBeVisible();
  await expect(page.locator('#f-chats summary')).toHaveText('测试群 · 管理群');
  await page.clock.runFor(3000);
  await expect(page.locator('#f-status')).toContainText('测试机器人 2');
  await page.getByRole('tab', { name: '项目管理' }).click();
  await page.clock.runFor(3000);
  expect(statusRequests).toBe(2);

  await feishu.click();
  await expect(page.locator('#f-status')).toContainText('测试机器人 3');
  await page.keyboard.press('Escape');
  await expect(page.locator('#cfg')).toBeHidden();
  await page.clock.runFor(3000);
  expect(statusRequests).toBe(3);
});

test('快捷配置仅在点击应用时覆盖角色，单独修改后同步提示', async ({ page, request }) => {
  const before = (await (await request.get('/api/settings')).json()).role_defaults;
  try {
    await request.post('/api/settings', { data: { role_defaults: {
      ...before, plan: { agent: 'opencode', model: 'test/plan' }, dev: { agent: 'codex', model: 'test/dev' }
    } } });
    await page.goto('/');
    await page.click('#settingsBtn');
    await page.getByRole('tab', { name: '角色与 Prompt' }).click();
    const quick = page.locator('[data-quick-group="build"]');
    const plan = page.locator('#c-rd-plan');
    const dev = page.locator('#c-rd-dev');
    await expect(quick).toContainText('各角色独立配置');
    await quick.locator('select').evaluate(el => { el.value = 'opencode'; el.dispatchEvent(new Event('change', { bubbles:true })); });
    await expect(plan).toHaveValue('test/plan');
    await expect(dev).toHaveValue('test/dev');
    await quick.locator('#c-rq-build').fill('test/common');
    await expect(dev).toHaveValue('test/dev');
    await quick.getByRole('button', { name:'应用到两个角色' }).click();
    await expect(plan).toHaveValue('test/common');
    await expect(dev).toHaveValue('test/common');
    await plan.fill('test/individual');
    await plan.dispatchEvent('change');
    await expect(quick).toContainText('各角色独立配置');
    await expect(dev).toHaveValue('test/common');
  } finally {
    await request.post('/api/settings', { data:{ role_defaults:before } });
  }
});
