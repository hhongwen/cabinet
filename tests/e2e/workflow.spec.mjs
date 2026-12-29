import { test, expect } from '@playwright/test';
import process from 'node:process';
import {
  addDecision, allTasks, apiGet, apiPost, expectTexts, getSessions, openCard, saveContext, seedTask, title
} from './helpers.mjs';

test('概览：待澄清展开、快捷澄清入口与一键查证', async ({ page, request }) => {
  const { project, task } = await seedTask(request, 'p-flow', {
    title: title('待澄清'), text: '需要把报表查询耗时优化到 3 秒内',
    dev_ready: false, dev_gaps: ['目标数据库是哪个？', '要优化到几秒？']
  }, { dirs: [{ path: process.cwd(), primary: true }] });
  expect(project.verify_enabled).toBeFalsy();

  const ov = await openCard(page, task.id, { view: 'clarify' });
  await expect(ov.locator('.dr-stages .dr-stage.on')).toContainText('需求澄清');
  await expectTexts(ov, ['原始需求', '需要把报表查询耗时优化到 3 秒内', '快捷澄清', '目标数据库是哪个？', '要优化到几秒？']);
  await expect(ov.getByRole('button', { name: '先出方案' })).toHaveClass(/primary/);
  await expect(ov.getByRole('button', { name: '直接开发' })).toBeVisible();
  await expect(ov.getByRole('button', { name: '开启本项目只读查证并查库' })).toBeVisible();
  await expect(ov.locator('.dr-stages')).toBeVisible();
});

test('决策卡：不绑会话也能创建，并可选「仅写入共识」', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-flow-dec', { title: title('无会话决策') });
  const dec = await addDecision(request, task.id, {
    question: '没有会话时怎么决定？',
    options: [{ id: 'a', label: '只写共识' }, { id: 'b', label: '先等等' }]
  });
  expect(dec.target_session_id).toBeNull();

  const sect = await openCard(page, task.id, { tab: 'materials', sect: 'decisions', toggleSect: true });
  await expect(sect).toContainText('没有会话时怎么决定');
  const dest = sect.locator('.dec-dest');
  await expect(dest).toBeVisible();
  await expectTexts(dest, ['仅写入需求共识', '新建规划会话并投递', '新建开发会话并投递']);
});

test('会话页：快捷启动条按角色一键启动', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-quick', { title: title('快捷启动') }, {
    dirs: [{ path: process.cwd(), primary: true }], default_agent: 'opencode'
  });
  await openCard(page, task.id, { tab: 'agents' });
  const quick = page.locator('#agentQuick');
  await expect(quick).toBeVisible();
  await quick.locator('.agent-quick-role').selectOption('plan');
  await quick.locator('#agentQuickGo').click();
  await expect.poll(async () => (await getSessions(request, task.id)).map((s) => s.role)).toContain('plan');
});

test('异构 Agent：角色默认不被项目默认模型串用', async ({ page, request }) => {
  await apiPost(request, '/api/settings', { role_defaults: { review: { agent: 'codex', model: 'gpt-6.2-sol' } } });
  const { task } = await seedTask(request, 'p-hetero', { title: title('异构角色') }, {
    dirs: [{ path: process.cwd(), primary: true }],
    default_agent: 'opencode', default_model: 'magpie/auto/project-model'
  });
  await openCard(page, task.id, { tab: 'agents' });
  const quick = page.locator('#agentQuick');
  await quick.locator('.agent-quick-role').selectOption('review');
  await expect(quick.locator('#agentQuickModel')).toHaveValue('gpt-6.2-sol');
  await expect(quick.locator('#agentQuickGo')).toBeVisible();
});

test('需求共识：只写共识后概览正文与验收标准同步', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-consensus', { title: title('共识同步') });
  const body = '## 目标\n把导出压缩到 10 秒\n\n## 验收标准\n- 100 万行导出在 10 秒内完成\n- 导出文件行数一致';
  await saveContext(request, task.id, body, { source: 'manual' });
  expect((await allTasks(request)).find((x) => x.id === task.id).brief).toBe(body);

  await openCard(page, task.id);
  await expectTexts(page.locator('#drOverview .dr-consensus'), [
    '需求共识 · v1', '把导出压缩到 10 秒', '100 万行导出在 10 秒内完成'
  ]);
});

test('设置：角色默认模型表可编辑并保存', async ({ page, request }) => {
  await apiPost(request, '/api/settings', { role_defaults: {} });
  await page.goto('/#board');
  await page.click('#settingsBtn');
  await page.locator('#c-model').fill('auto/deepseek-v4.1-flash');
  const roles = page.locator('[data-cfg-tab="roles"]');
  await roles.click();
  await expect(page.locator('#roleDefaults .role-default-row:visible')).toHaveCount(4);
  const dev = page.locator('#roleDefaults .role-default-row[data-role="dev"]');
  await dev.getByRole('button', { name: /开发 Agent/ }).click();
  await dev.getByRole('option', { name: 'OpenCode' }).click();
  await page.locator('#c-rd-dev').fill('magpie/auto/dev-default');
  const advanced = page.locator('.cfg-role-more');
  const summary = advanced.locator('summary');
  await expect(summary).toContainText('5 个，已自定义 0 个');
  await summary.click();
  await expect(page.locator('#roleDefaults .role-default-row:visible')).toHaveCount(9);
  await page.locator('[data-role="verification"] [data-role-skill]').fill('custom-verification');
  await page.locator('[data-cfg-tab="general"]').click();
  await page.locator('#cfgForm button[type="submit"]').click();
  await expect(page.locator('#cfg')).toBeHidden();
  await expect.poll(async () => (await apiGet(request, '/api/settings')).role_defaults).toMatchObject({
    dev: { agent: 'opencode', model: 'magpie/auto/dev-default' },
    verification: { skill: 'custom-verification' }
  });
  await page.reload();
  await page.click('#settingsBtn');
  await roles.click();
  await expect(advanced).toHaveAttribute('open', '');
  await expect(summary).toContainText('5 个，已自定义 1 个');
});
