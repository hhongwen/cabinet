import { test, expect } from '@playwright/test';
import path from 'node:path';
import process from 'node:process';
import {
  apiGet, createProject, initGitRepo, makeTempDir, openSettingsTab, title
} from './helpers.mjs';

const findProject = async (request, id) => {
  const res = await apiGet(request, '/api/projects');
  return (res.projects || res).find((p) => p.id === id);
};

test('项目设置：查证授权显式开启/撤销', async ({ page, request }) => {
  const project = await createProject(request, title('p-verify-settings'), { dirs: [{ path: process.cwd(), primary: true }] });
  const projectsTab = await openSettingsTab(page, '项目管理', '/');
  const row = page.locator(`#projList .proj-row[data-pid="${project.id}"]`);
  const model = page.locator('#p-verify-model');
  const save = page.locator('#projForm button[type="submit"]');
  const auth = page.locator('label.chk').filter({ has: page.locator('#p-verify') });

  await row.click();
  await expect(page.locator('#p-verify')).not.toBeChecked();
  await expect(model).toBeHidden();
  await auth.click();
  await page.getByLabel('查证模型（选填）', { exact: true }).fill('fake/verify-model');
  await page.locator('#p-test-command').fill('npm test');
  await save.click();
  await expect(projectsTab).toBeVisible();
  await expect(projectsTab).toHaveAttribute('aria-selected', 'true');

  expect(await findProject(request, project.id)).toMatchObject({
    verify_enabled: true, verify_dirs: [process.cwd()], verify_model: 'fake/verify-model', test_command: 'npm test'
  });

  await row.click();
  await expect(page.locator('#p-verify')).toBeChecked();
  await expect(model).toHaveValue('fake/verify-model');
  await expect(page.locator('#p-test-command')).toHaveValue('npm test');
  await auth.click();
  await expect(model).toBeHidden();
  await save.click();
  await expect(projectsTab).toBeVisible();
  await expect(projectsTab).toHaveAttribute('aria-selected', 'true');

  expect(await findProject(request, project.id)).toMatchObject({ verify_enabled: false, verify_authorized_at: null });
});

test('项目管理：取消、归档和删除后返回项目列表', async ({ page, request }) => {
  const project = await createProject(request, title('p-manage'));
  const projectsTab = await openSettingsTab(page, '项目管理', '/');
  const row = page.locator(`#projList .proj-row[data-pid="${project.id}"]`);
  const editor = page.locator('#projDlg');

  const newProjectBtn = page.locator('#newProjectBtn');
  await newProjectBtn.click();
  await editor.getByRole('button', { name: '取消' }).click();
  await expect(newProjectBtn).toBeFocused();

  await row.click();
  await editor.getByRole('button', { name: '归档项目' }).click();
  await page.getByRole('dialog', { name: '归档这个项目？' }).getByRole('button', { name: '归档项目' }).click();
  await expect(projectsTab).toBeVisible();
  await expect(projectsTab).toHaveAttribute('aria-selected', 'true');
  await expect(row).toHaveCount(0);

  await page.locator('#projShowArchived').check();
  await row.getByRole('button', { name: '恢复' }).click();
  await expect(row).not.toHaveAttribute('data-arch', '1');
  await row.click();
  await editor.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog', { name: '删除这个项目？' }).getByRole('button', { name: '删除项目' }).click();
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
  const tmp = makeTempDir('cabinet-repo-tests-');
  try {
    const a = path.join(tmp.dir, 'a'), b = path.join(tmp.dir, 'b');
    for (const repo of [a, b]) initGitRepo(repo);
    const project = await createProject(request, title('repo-tests'), {
      dirs: [{ path: tmp.dir, primary: true }, { path: a }],
      verify_enabled: true, verify_dirs: [a], test_command: 'legacy'
    });
    await openSettingsTab(page, '项目管理', '/');
    const row = page.locator(`#projList .proj-row[data-pid="${project.id}"]`);
    await row.click();
    const input = page.locator('#p-test-targets');
    const value = `${a} | node a.mjs\n${b} | node b.mjs`;
    await page.locator('#p-test-raw-fold summary').click();
    await input.fill(value);
    await expect(page.locator('#p-test-rows .test-target-row')).toHaveCount(2);
    await page.locator('#p-test-rows .test-target-cmd').first().fill('node a.mjs');
    await page.locator('#projForm button[type="submit"]').click();
    await expect(page.locator('#projDlg')).not.toBeVisible();
    expect(await findProject(request, project.id)).toMatchObject({
      test_targets: [{ workspace: a, command: 'node a.mjs' }, { workspace: b, command: 'node b.mjs' }],
      test_command: 'legacy', verify_dirs: [a], verify_authorized_at: project.verify_authorized_at
    });
    await row.click();
    await expect(input).toHaveValue(value);
  } finally {
    tmp.cleanup();
  }
});
