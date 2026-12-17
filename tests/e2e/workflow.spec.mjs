// 主流程收敛：待澄清卡片在概览里就能澄清；老项目可一键开启查证；
// 决策卡不绑会话也能创建并选择去向。
import { test, expect } from '@playwright/test';
import process from 'node:process';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

test('概览：待澄清展开、快捷澄清入口与一键查证', async ({ page, request }) => {
  const projectName = title('p-flow');
  const created = await request.post('/api/projects', {
    data: { name: projectName, dirs: [{ path: process.cwd(), primary: true }] }
  });
  expect(created.ok()).toBeTruthy();
  const project = await created.json();
  expect(project.verify_enabled).toBeFalsy();

  const task = await (await request.post('/api/tasks', {
    data: {
      classify: false, project: projectName, title: title('待澄清'),
      text: '需要把报表查询耗时优化到 3 秒内',
      dev_ready: false, dev_gaps: ['目标数据库是哪个？', '要优化到几秒？']
    }
  })).json();

  await page.goto('/#board');
  await page.click('[data-view="clarify"]');
  await page.locator(`.card[data-id="${task.id}"]`).click();

  const ov = page.locator('#drOverview');
  await expect(ov.locator('.dr-stages .dr-stage.on')).toContainText('需求澄清');
  await expect(ov).toContainText('原始需求');
  await expect(ov).toContainText('需要把报表查询耗时优化到 3 秒内');
  await expect(ov).toContainText('快捷澄清');
  await expect(ov).toContainText('目标数据库是哪个？');
  await expect(ov).toContainText('要优化到几秒？');
  await expect(ov.getByRole('button', { name: '先出方案' })).toHaveClass(/primary/);
  await expect(ov.getByRole('button', { name: '直接开发' })).toBeVisible();
  await expect(ov.getByRole('button', { name: '开启本项目只读查证并查库' })).toBeVisible();
  // 阶段条存在
  await expect(ov.locator('.dr-stages')).toBeVisible();
});

test('决策卡：不绑会话也能创建，并可选「仅写入共识」', async ({ page, request }) => {
  const projectName = title('p-flow-dec');
  await request.post('/api/projects', { data: { name: projectName } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: projectName, title: title('无会话决策') }
  })).json();
  const dec = await (await request.post('/api/tasks/' + task.id + '/decisions', {
    data: {
      question: '没有会话时怎么决定？',
      options: [{ id: 'a', label: '只写共识' }, { id: 'b', label: '先等等' }]
    }
  })).json();
  expect(dec.decision.target_session_id).toBeNull();

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="decisions"]');
  await sect.locator('.sect-h').click();
  await expect(sect).toContainText('没有会话时怎么决定');
  const dest = sect.locator('.dec-dest');
  await expect(dest).toBeVisible();
  await expect(dest).toContainText('仅写入需求共识');
  await expect(dest).toContainText('新建规划会话并投递');
  await expect(dest).toContainText('新建开发会话并投递');
});

test('会话页：快捷启动条按角色一键启动', async ({ page, request }) => {
  const projectName = title('p-quick');
  await request.post('/api/projects', {
    data: {
      name: projectName, dirs: [{ path: process.cwd(), primary: true }],
      default_agent: 'opencode'
    }
  });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: projectName, title: title('快捷启动') }
  })).json();

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="agents"]').click();
  const quick = page.locator('#agentQuick');
  await expect(quick).toBeVisible();
  await quick.locator('.agent-quick-role').selectOption('plan');
  await quick.locator('#agentQuickGo').click();
  await expect.poll(async () => {
    const r = await (await request.get('/api/tasks/' + task.id + '/sessions')).json();
    return (r.sessions || []).map((s) => s.role);
  }).toContain('plan');
});

test('异构 Agent：角色默认不被项目默认模型串用', async ({ page, request }) => {
  await request.post('/api/settings', {
    data: { role_defaults: { review: { agent: 'codex', model: 'gpt-6.2-sol' } } }
  });
  const projectName = title('p-hetero');
  await request.post('/api/projects', {
    data: {
      name: projectName, dirs: [{ path: process.cwd(), primary: true }],
      default_agent: 'opencode', default_model: 'magpie/auto/project-model'
    }
  });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: projectName, title: title('异构角色') }
  })).json();

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="agents"]').click();
  const quick = page.locator('#agentQuick');
  await quick.locator('.agent-quick-role').selectOption('review');
  // 审阅角色全局指定 Codex：模型要跟着 Codex，而不是项目的 magpie/...
  await expect(quick.locator('#agentQuickModel')).toHaveValue('gpt-6.2-sol');
  await expect(quick.locator('#agentQuickGo')).toBeVisible();
});

test('需求共识：只写共识后概览正文与验收标准同步', async ({ page, request }) => {
  const projectName = title('p-consensus');
  await request.post('/api/projects', { data: { name: projectName } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: projectName, title: title('共识同步') }
  })).json();
  const body = '## 目标\n把导出压缩到 10 秒\n\n## 验收标准\n- 100 万行导出在 10 秒内完成\n- 导出文件行数一致';
  const saved = await request.post('/api/tasks/' + task.id + '/context', {
    data: { body, expectedVersion: 0, source: 'manual' }
  });
  expect(saved.ok()).toBeTruthy();
  const list = await (await request.get('/api/tasks?include_archived=1')).json();
  const got = (list.tasks || []).find((x) => x.id === task.id);
  expect(got.brief).toBe(body);

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const consensus = page.locator('#drOverview .dr-consensus');
  await expect(consensus).toContainText('需求共识 · v1');
  await expect(consensus).toContainText('把导出压缩到 10 秒');
  await expect(consensus).toContainText('100 万行导出在 10 秒内完成');
});

test('设置：角色默认模型表可编辑并保存', async ({ page, request }) => {
  const reset = await request.post('/api/settings', { data: { role_defaults: {} } });
  expect(reset.ok()).toBeTruthy();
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
  await expect.poll(async () => {
    const s = await (await request.get('/api/settings')).json();
    return s.role_defaults;
  }).toMatchObject({
    dev: { agent: 'opencode', model: 'magpie/auto/dev-default' },
    verification: { skill: 'custom-verification' }
  });
  await page.reload();
  await page.click('#settingsBtn');
  await roles.click();
  await expect(advanced).toHaveAttribute('open', '');
  await expect(summary).toContainText('5 个，已自定义 1 个');
});
