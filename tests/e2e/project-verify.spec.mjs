// 1B-0：项目查证授权必须显式勾选，保存后能读回；老项目默认关闭。
import { test, expect } from '@playwright/test';
import process from 'node:process';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

test('项目设置：查证授权显式开启/撤销', async ({ page, request }) => {
  const name = title('p-verify-settings');
  const created = await request.post('/api/projects', {
    data: { name, dirs: [{ path: process.cwd(), primary: true }] }
  });
  expect(created.ok()).toBeTruthy();
  const project = await created.json();

  await page.goto('/');
  await page.click('#settingsBtn');
  await page.locator(`#projList .proj-row[data-pid="${project.id}"]`).click();
  await expect(page.locator('#p-verify')).not.toBeChecked();
  const authorization = page.locator('label.chk').filter({ has:page.locator('#p-verify') });
  await authorization.click();
  await page.locator('#p-verify-model').fill('fake/verify-model');
  await page.locator('#p-test-command').fill('npm test');
  await page.locator('#projForm button[type="submit"]').click();

  const after = await (await request.get('/api/projects')).json();
  const saved = (after.projects || after).find((p) => p.id === project.id);
  expect(saved.verify_enabled).toBe(true);
  expect(saved.verify_dirs).toEqual([process.cwd()]);
  expect(saved.verify_model).toBe('fake/verify-model');
  expect(saved.test_command).toBe('npm test');

  await page.click('#settingsBtn');
  await page.locator(`#projList .proj-row[data-pid="${project.id}"]`).click();
  await expect(page.locator('#p-verify')).toBeChecked();
  await expect(page.locator('#p-test-command')).toHaveValue('npm test');
  await authorization.click();
  await page.locator('#projForm button[type="submit"]').click();

  const revoked = await (await request.get('/api/projects')).json();
  const off = (revoked.projects || revoked).find((p) => p.id === project.id);
  expect(off.verify_enabled).toBe(false);
  expect(off.verify_authorized_at).toBeNull();
});
