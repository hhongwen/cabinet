// 1B-0：项目查证授权必须显式勾选，保存后能读回；老项目默认关闭。
import { test, expect } from '@playwright/test';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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
  const projectsTab = page.getByRole('tab', { name: '项目管理' });
  const row = page.locator(`#projList .proj-row[data-pid="${project.id}"]`);
  const model = page.locator('#p-verify-model');
  const save = page.locator('#projForm button[type="submit"]');
  await projectsTab.click();
  await row.click();
  await expect(page.locator('#p-verify')).not.toBeChecked();
  await expect(model).toBeHidden();
  const authorization = page.locator('label.chk').filter({ has:page.locator('#p-verify') });
  await authorization.click();
  await page.getByLabel('查证模型（选填）', { exact: true }).fill('fake/verify-model');
  await page.locator('#p-test-command').fill('npm test');
  await save.click();
  await expect(projectsTab).toBeVisible();
  await expect(projectsTab).toHaveAttribute('aria-selected', 'true');

  const after = await (await request.get('/api/projects')).json();
  const saved = (after.projects || after).find((p) => p.id === project.id);
  expect(saved.verify_enabled).toBe(true);
  expect(saved.verify_dirs).toEqual([process.cwd()]);
  expect(saved.verify_model).toBe('fake/verify-model');
  expect(saved.test_command).toBe('npm test');

  await row.click();
  await expect(page.locator('#p-verify')).toBeChecked();
  await expect(model).toHaveValue('fake/verify-model');
  await expect(page.locator('#p-test-command')).toHaveValue('npm test');
  await authorization.click();
  await expect(model).toBeHidden();
  await save.click();
  await expect(projectsTab).toBeVisible();
  await expect(projectsTab).toHaveAttribute('aria-selected', 'true');

  const revoked = await (await request.get('/api/projects')).json();
  const off = (revoked.projects || revoked).find((p) => p.id === project.id);
  expect(off.verify_enabled).toBe(false);
  expect(off.verify_authorized_at).toBeNull();
});

test('项目管理：取消、归档和删除后返回项目列表', async ({ page, request }) => {
  const created = await request.post('/api/projects', { data: { name: title('p-manage') } });
  expect(created.ok()).toBeTruthy();
  const project = await created.json();
  const projectsTab = page.getByRole('tab', { name: '项目管理' });
  const row = page.locator(`#projList .proj-row[data-pid="${project.id}"]`);
  const editor = page.locator('#projDlg');

  await page.goto('/');
  await page.locator('#settingsBtn').click();
  await projectsTab.click();
  const newProject = page.locator('#newProjectBtn');
  await newProject.click();
  await editor.getByRole('button', { name: '取消' }).click();
  await expect(newProject).toBeFocused();

  await row.click();
  await editor.getByRole('button', { name: '归档项目' }).click();
  await page.getByRole('dialog', { name: '归档这个项目？' })
    .getByRole('button', { name: '归档项目' }).click();
  await expect(projectsTab).toBeVisible();
  await expect(projectsTab).toHaveAttribute('aria-selected', 'true');
  await expect(row).toHaveCount(0);

  await page.locator('#projShowArchived').check();
  await row.getByRole('button', { name: '恢复' }).click();
  await expect(row).not.toHaveAttribute('data-arch', '1');
  await row.click();
  await editor.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog', { name: '删除这个项目？' })
    .getByRole('button', { name: '删除项目' }).click();
  await expect(projectsTab).toBeVisible();
  await expect(projectsTab).toHaveAttribute('aria-selected', 'true');
  await expect(row).toHaveCount(0);
});

test('侧栏新建项目：添加目录展开查证模型，取消回到入口', async ({ page }) => {
  await page.goto('/');
  const addProject = page.locator('#sideNewProj');
  await addProject.click();
  const model = page.locator('#p-verify-model');
  await expect(model).toBeHidden();
  await page.locator('#addDir').click();
  await expect(page.locator('#p-verify')).toBeChecked();
  await expect(model).toBeVisible();
  await expect(model).toBeEditable();
  await page.locator('#projCancel').click();
  await expect(page.locator('#projDlg')).toBeHidden();
  await expect(page.locator('#cfg')).toBeHidden();
  await expect(addProject).toBeFocused();
});

test('项目设置：按仓库配置测试，不扩大既有查证授权', async ({ page, request }) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-repo-tests-')));
  try {
    const a = path.join(root, 'a'), b = path.join(root, 'b');
    for (const repo of [a, b]) { fs.mkdirSync(repo); execFileSync('git', ['-C', repo, 'init', '-q']); }
    const created = await request.post('/api/projects', { data: {
      name: title('repo-tests'), dirs: [{ path: root, primary: true }, { path: a }],
      verify_enabled: true, verify_dirs: [a], test_command: 'legacy'
    }});
    expect(created.ok()).toBeTruthy();
    const project = await created.json();
    await page.goto('/');
    await page.click('#settingsBtn');
    await page.getByRole('tab', { name: '项目管理' }).click();
    const row = page.locator('#projList .proj-row[data-pid="' + project.id + '"]');
    await row.click();
    const input = page.locator('#p-test-targets');
    const value = a + ' | node a.mjs\n' + b + ' | node b.mjs';
    await page.locator('#p-test-raw-fold summary').click();
    await input.fill(value);
    await expect(page.locator('#p-test-rows .test-target-row')).toHaveCount(2);
    await page.locator('#p-test-rows .test-target-cmd').first().fill('node a.mjs');
    await page.locator('#projForm button[type="submit"]').click();
    await expect(page.locator('#projDlg')).not.toBeVisible();
    const saved = (await (await request.get('/api/projects')).json()).projects.find(p => p.id === project.id);
    expect(saved.test_targets).toEqual([{ workspace:a, command:'node a.mjs' }, { workspace:b, command:'node b.mjs' }]);
    expect(saved.test_command).toBe('legacy');
    expect(saved.verify_dirs).toEqual([a]);
    expect(saved.verify_authorized_at).toBe(project.verify_authorized_at);
    await row.click();
    await expect(input).toHaveValue(value);
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});
