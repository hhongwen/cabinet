import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let repo;
let originalRoles;

test.beforeEach(async ({ request }) => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-e2e-flow-')));
  fs.writeFileSync(path.join(repo, 'autopilot.txt'), 'baseline\n');
  fs.writeFileSync(path.join(repo, 'check.mjs'), 'console.log("verified by test command");\n');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q', '-b', 'feature/e2e');
  git('add', '-A');
  git('-c', 'user.name=Cabinet', '-c', 'user.email=cabinet@example.test', 'commit', '-qm', 'baseline');
  originalRoles = (await (await request.get('/api/settings')).json()).role_defaults;
  await request.post('/api/settings', { data: { role_defaults: {
    dev: { agent: 'opencode' }, plan: { agent: 'opencode' }, review: { agent: 'codex' }
  } } });
});

test.afterEach(async ({ request }) => {
  await request.post('/api/settings', { data: { role_defaults: originalRoles } });
  fs.rmSync(repo, { recursive: true, force: true });
});

async function projectFor(request, config = {}) {
  const result = await request.post('/api/projects', { data: {
    name: path.basename(repo), dirs: [{ path: repo, primary: true }], ...config
  } });
  expect(result.ok()).toBeTruthy();
  return result.json();
}

test('录入、点选、交办与批阅单直接签字', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  await page.goto('/#board');
  await page.locator('#navProjects').getByText(project.name, { exact: true }).click();
  await page.locator('#text').fill('交付自测：增加新模式\n\n## 验收标准\n- 新模式符合选择');
  const created = page.waitForResponse(r => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
  await page.locator('#go').click();
  const task = await (await created).json();
  expect(task.project_id).toBe(project.id);
  await page.locator('[data-view="clarify"]').click();
  const card = page.locator(`.card[data-id="${task.id}"]`);
  await expect(card.locator('.card-flow')).toContainText('待点选澄清 (1)');
  await card.click();
  const overview = page.locator('#drOverview');
  await overview.getByRole('radio', { name: '简化模式' }).check();
  await overview.getByRole('button', { name: '直接开发' }).click();
  await expect(overview.getByRole('status')).toBeVisible();
  await page.getByRole('button', { name: '关闭任务详情' }).click();
  await page.locator('[data-filter="all"]').click();
  await expect(card.locator('.card-flow')).toContainText('开发中');
  await expect(card.locator('.card-flow')).toContainText('待签字', { timeout: 15000 });
  await page.locator('#navMenu [data-view="home"]').click();
  const ready = page.locator('#workspace [data-id="' + task.id + '"]');
  await expect(ready).toContainText('查看成果');
  await ready.click();
  await expect(overview.locator('.dr-outcome')).toContainText('1 个文件');
  await expect(overview.locator('.dr-outcome')).toContainText('审阅通过');
  await expect(overview).toContainText('项目测试通过');
  await expect(overview).toContainText('只读审阅通过');
  await expect(overview).toContainText('新模式符合选择');
  // 代码改动默认折叠在次级区域，避免首屏糊满代码文件名
  const codeFold = overview.locator('.dr-code-fold');
  await expect(codeFold).toHaveJSProperty('open', false);
  // 验收标准核对直接前置在顶部签字卡里（不需向下翻找，也不显示伪按钮「待人工点验」）
  const topCard = overview.locator('.dr-priority');
  const acBlock = topCard.locator('.dr-ac-block');
  await expect(acBlock).toBeVisible();
  await expect(acBlock).not.toContainText('待人工点验');
  const acCheck = acBlock.getByRole('checkbox', { name: /新模式符合选择/ });
  await expect(acCheck).toHaveAttribute('aria-checked', 'false');
  await acCheck.click();
  await expect(acBlock.getByRole('checkbox', { name: /新模式符合选择/ })).toHaveAttribute('aria-checked', 'true');
  await expect(acBlock).toContainText('已核对 1/1');
  // 展开代码改动明细后仍可点击查看 Diff
  await codeFold.locator('summary').click();
  await overview.getByRole('button', { name: 'autopilot.txt (+1/−0)' }).click();
  await expect(page.locator('#drDoc')).toContainText('+developed');
  await page.locator('#drDocClose').click();
  await topCard.getByRole('button', { name: '确认验收完成' }).click();
  await expect(overview).toContainText('交付已签字');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const saved = await (await request.get(`/api/tasks/${task.id}`)).json();
  expect(saved.task.status).toBe('done');
  expect(saved.task.brief).toContain('简化模式');
});

test('待签字交付发现验收标准不符合时，可直接点不符合并退回开发', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const task = await (await request.post('/api/tasks', { data: {
    title: '验收不符合退回测试', project_id: project.id, classify: false,
    text: '汇总页\n## 验收标准\n- 支持按经销商导出明细'
  } })).json();
  const route = '/api/tasks/' + task.id;
  await request.post(route + '/dispatch', { data: { role: 'dev' } });
  await page.goto('/#board');
  const card = page.locator(`.card[data-id="${task.id}"]`);
  await expect(card.locator('.card-flow')).toContainText('测试与审阅已过 · 待签字', { timeout: 15000 });
  await card.click();
  const overview = page.locator('#drOverview');
  const topCard = overview.locator('.dr-priority');
  await expect(topCard.locator('.dr-ac-block')).toContainText('支持按经销商导出明细');
  const firstAck = await topCard.getByRole('button', { name: '确认验收完成' }).getAttribute('data-flow-ack');
  await topCard.locator('.dr-ac-block').getByRole('button', { name: '不符合' }).click();
  await expect(topCard.locator('#drReworkNote')).toHaveValue(/验收不符合：支持按经销商导出明细/);
  await topCard.locator('#drReworkNote').fill('验收不符合：支持按经销商导出明细 — 导出按钮点击后报错 500');
  const reworkBtn = topCard.getByRole('button', { name: '退回开发修复' });
  await expect(reworkBtn).toHaveAttribute('data-sheet-id', firstAck);
  const firstDiff = (await (await request.get(route + '/delivery')).json()).delivery.diff_id;
  await expect(reworkBtn).toHaveAttribute('data-flow-diff', firstDiff);
  const reworkResponse = page.waitForResponse(r => r.url().endsWith('/rework') && r.request().method() === 'POST');
  await reworkBtn.click();
  const response = await reworkResponse;
  expect(response.ok()).toBeTruthy();
  expect(response.request().postDataJSON()).toMatchObject({ deliveryId: firstAck, diffId: firstDiff });
  await expect(async () => {
    const { delivery } = await (await request.get(route + '/delivery')).json();
    expect(delivery?.state).toBe('ready');
    expect(delivery?.id).not.toBe(firstAck);
  }).toPass({ timeout: 15000 });
  const { sessions } = await (await request.get(route + '/sessions')).json();
  const dev = sessions.find(s => s.role === 'dev');
  expect(dev.turn_count).toBe(2);
  expect(dev.last_turn.user_text).toContain('导出按钮点击后报错 500');
});

test('直通开发的审阅意见可选中退回原会话', async ({ page, request }) => {
  const project = await projectFor(request);
  await page.goto('/#board');
  await expect(page.locator('#fastGo')).toBeHidden();
  await page.locator('#navProjects').getByText(project.name, { exact: true }).click();
  await page.locator('#text').fill('交付自测：要求退回');
  const creation = page.waitForResponse(r => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
  await page.locator('#fastGo').click();
  const task = await (await creation).json();
  const card = page.locator(`.card[data-id="${task.id}"]`);
  await expect(card.locator('.card-flow')).toContainText('审阅有建议 (1)', { timeout: 15000 });
  await card.click();
  const overview = page.locator('#drOverview');
  await expect(overview.getByRole('button', { name: '确认验收完成' })).toHaveCount(0);
  // 具体问题清单直接前置在顶部裁决卡片里，无需翻到下方
  const topCard = overview.locator('.dr-priority');
  await expect(topCard).toContainText('请处理边界情况');
  await topCard.getByRole('checkbox', { name: /请处理边界情况/ }).check();
  await topCard.locator('#drReworkNote').fill('顺便补一条负数单测');
  await topCard.getByRole('button', { name: '将选中项退回开发修复' }).click();
  await expect(overview.getByRole('button', { name: '确认验收完成' })).toBeVisible({ timeout: 15000 });
  const { sessions } = await (await request.get(`/api/tasks/${task.id}/sessions`)).json();
  const dev = sessions.filter(session => session.role === 'dev');
  expect(dev).toHaveLength(1);
  expect(dev[0].turn_count).toBe(2);
  const { collaboration } = await (await request.get('/api/tasks/'+task.id+'/sessions')).json();
  expect(collaboration.rework_count).toBe(1);
  expect(collaboration.turns.some(t=>t.rework_reason==='人工退回')).toBeTruthy();
  expect(dev[0].last_turn.user_text).toContain('请处理边界情况');
  expect(dev[0].last_turn.user_text).toContain('顺便补一条负数单测');
});

test('知悉审阅建议后仍可正常签字', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const task = await (await request.post('/api/tasks', { data: {
    title: '要求退回的交付', project_id: project.id, classify: false
  } })).json();
  const route = '/api/tasks/' + task.id;
  await request.post(route + '/dispatch', { data: { role: 'dev' } });
  await page.goto('/#board');
  const card = page.locator(`.card[data-id="${task.id}"]`);
  await expect(card.locator('.card-flow')).toContainText('审阅有建议 (1)', { timeout: 15000 });
  await card.click();
  const overview = page.locator('#drOverview');
  await expect(overview).toContainText('项目测试通过');
  const signOff = overview.getByRole('button', { name: '知悉审阅意见并确认验收' });
  await expect(signOff).toBeVisible();
  await overview.locator('#drReworkNote').fill('本期先保留原命名，下期统一整理');
  await expect(signOff).toBeDisabled();
  await overview.locator('.dr-ac-toggle').first().click();
  await signOff.click();
  await expect(overview).toContainText('交付已签字');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const { latest } = await (await request.get(route + '/reviews')).json();
  expect(latest.decision).toBe('approved');
  expect(latest.reason).toContain('已知悉审阅意见');
  expect(latest.reason).toContain('本期先保留原命名，下期统一整理');
  const { sessions } = await (await request.get(route + '/sessions')).json();
  expect(sessions.find(s => s.role === 'dev').turn_count).toBe(1);
});

test('接力受阻后卡片保留状态，并可查看原因', async ({ page, request }) => {
  const project = await projectFor(request);
  const task = await (await request.post('/api/tasks', { data: {
    title: '无工作区变更', project_id: project.id, classify: false
  } })).json();
  const route = '/api/tasks/' + task.id;
  await request.post(route + '/dispatch', { data: { role: 'dev' } });
  await page.goto('/#board');
  const card = page.locator(`.card[data-id="${task.id}"]`);
  await expect(card.locator('.card-flow')).toContainText('接力受阻 · 待核对');
  await card.click();
  const ov = page.locator('#drOverview');
  await expect(ov).toContainText('这轮没有可验收的工作区改动');
  await expect(ov.getByRole('button', { name: '先出方案' })).toHaveCount(0);
  await expect(ov.getByRole('button', { name: '直接开发' })).toHaveCount(0);
});

test('归属待确认的交付可直接在卡片核对放行并继续测试审阅', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const task = await (await request.post('/api/tasks', { data: {
    title: '无归属记录', project_id: project.id, classify: false
  } })).json();
  const route = '/api/tasks/' + task.id;
  await request.post(route + '/dispatch', { data: { role: 'dev' } });
  await page.goto('/#board');
  const card = page.locator(`.card[data-id="${task.id}"]`);
  await expect(card.locator('.card-flow')).toContainText('接力受阻 · 待核对', { timeout: 15000 });
  await card.click();
  const ov = page.locator('#drOverview');
  await expect(ov).toContainText('核对未归属改动并继续验收');
  await expect(ov).toContainText('autopilot.txt');
  await expect(ov.getByRole('button', { name: '先出方案' })).toHaveCount(0);
  await expect(ov.getByRole('button', { name: '直接开发' })).toHaveCount(0);
  await ov.getByRole('button', { name: '确认归属并继续测试 / 送审' }).click();
  await expect(ov.getByRole('button', { name: '确认验收完成' })).toBeVisible({ timeout: 15000 });
  await expect(ov).toContainText('项目测试通过');
  await ov.locator('.dr-ac-toggle').first().click();
  await ov.getByRole('button', { name: '确认验收完成' }).click();
  await expect(ov).toContainText('交付已签字');
  expect((await (await request.get(route)).json()).task.status).toBe('done');
});

test('可自定义澄清、先出方案并采纳后交办开发', async ({ page, request }) => {
  const project = await projectFor(request);
  const response = await request.post('/api/tasks', { data: {
    title: '先出实施方案', project_id: project.id, classify: false, dev_ready: false, dev_gaps: ['保留范围？']
  } });
  const task = await response.json();
  let releaseModels;
  const modelsReady = new Promise(resolve => { releaseModels = resolve; });
  await page.route('**/api/models', async route => {
    await modelsReady;
    await route.fulfill({ json: { agents: { opencode: [{ id: 'magpie/e2e-dev' }, { id: 'magpie/e2e-plan' }] } } });
  });
  await page.goto('/#board');
  await page.locator('[data-view="clarify"]').click();
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const overview = page.locator('#drOverview');
  const advanced = overview.locator('.flow-adv');
  const dispatchActions = overview.locator('.dr-clarify .flow-actions');
  try {
    await expect(dispatchActions.getByRole('button')).toHaveText(['先出方案', '直接开发']);
    await expect(advanced).toHaveJSProperty('open', false);
    await advanced.getByText('高级派工与模型覆盖').click();
    await expect(advanced.getByRole('button', { name: '双模型盲写' })).toBeVisible();
    await advanced.getByText('强模型交叉合成').click();
  } finally {
    releaseModels();
  }
  await expect(advanced.locator('[data-flow-model="plan"] option')).toHaveCount(3);
  await expect(advanced).toHaveJSProperty('open', true);
  await expect(advanced.getByRole('checkbox', { name: '强模型交叉合成' })).toBeChecked();
  const planModel = advanced.getByRole('button', { name: /^规划模型/ });
  await planModel.click();
  await overview.getByRole('listbox', { name: '规划模型' }).getByRole('option', { name: 'magpie/e2e-plan' }).click();
  await expect(planModel).toBeFocused();
  await expect(overview.getByRole('radio', { name: '按常规默认处理' })).toBeVisible();
  await overview.getByRole('radio', { name: '自定义…' }).check();
  await overview.getByRole('textbox', { name: /保留范围/ }).fill('只保留旧数据');
  await overview.getByText('补充说明 / AI 改卡', { exact: true }).click();
  await overview.getByRole('textbox', { name: '补充说明' }).fill('上线前安排一次备份');
  await overview.getByRole('button', { name: '先出方案' }).click();
  await expect(overview).toContainText('方案待采纳');
  const before = await (await request.get(`/api/tasks/${task.id}/sessions`)).json();
  expect(before.sessions.map(s => s.role)).toEqual(['plan']);
  expect(before.sessions[0].model).toBe('magpie/e2e-plan');
  await expect(overview.locator('.flow-actions').getByRole('button'))
    .toHaveText(['送方案审阅', '查看规划会话']);
  await expect(overview.locator('[data-flow-plan]')).toBeHidden();
  await overview.getByText('跳过审阅，直接开发').click();
  const planOptions = overview.locator('.flow-options');
  await expect(planOptions.getByRole('checkbox', { name: '复杂需求·追加强模型复核' })).toBeVisible();
  const devModel = planOptions.getByRole('button', { name: /^开发模型/ });
  await devModel.press('ArrowDown');
  await expect(overview.getByRole('listbox', { name: '开发模型' })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(devModel).toHaveAccessibleName('开发模型 · magpie/e2e-dev');
  await overview.getByRole('button', { name: '直接拍板并开发' }).click();
  await expect(overview.getByRole('button', { name: '确认验收完成' })).toBeVisible({ timeout: 15000 });
  const { sessions } = await (await request.get(`/api/tasks/${task.id}/sessions`)).json();
  expect(sessions.find(s => s.role === 'dev').model).toBe('magpie/e2e-dev');
  const detail = await (await request.get(`/api/tasks/${task.id}`)).json();
  expect(detail.task.brief).toContain('只保留旧数据');
  expect(detail.task.brief).toContain('已采纳的方案');
  const consensus = detail.task.brief.split('\n\n## 已采纳的方案\n')[0];
  expect(consensus.match(/上线前安排一次备份/g)).toHaveLength(1);
});

test('可从卡片关闭自动接力并停止概览中的执行', async ({ page, request }) => {
  const project = await projectFor(request);
  const task = await (await request.post('/api/tasks', { data: {
    title: 'slow 开发', project_id: project.id, classify: false
  } })).json();
  const route = '/api/tasks/' + task.id;
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.getByLabel('更多操作').click();
  await page.getByRole('button', { name: '关闭自动接力' }).click();
  await expect.poll(async () => (await (await request.get(route)).json()).task.autopilot).toBe(false);
  const overview = page.locator('#drOverview');
  await overview.getByRole('button', { name: '直接开发' }).click();
  await expect(overview.getByRole('status')).toBeVisible();
  await expect.poll(async () => (await (await request.get(route + '/sessions')).json()).sessions.length).toBe(1);
  await overview.getByRole('button', { name: '停止', exact: true }).click();
  await expect.poll(async () => (await (await request.get(route + '/sessions')).json()).sessions[0].last_turn.status)
    .toBe('interrupted');
  expect((await (await request.get(route)).json()).delivery).toBeNull();
  await expect(overview.locator('.dr-stages .dr-stage.on')).toContainText('开发实现');
  await expect(overview).toContainText('开发回合已中断，待继续');
  await expect(overview.getByRole('button', { name: '继续开发' })).toBeVisible();
  await expect(overview.getByRole('button', { name: '先出方案' })).toHaveCount(0);
  await expect(overview.getByRole('button', { name: '直接开发' })).toHaveCount(0);
});

test('已创建开发会话且仅有方案审阅会话时停在开发实现，不跳测试验收也不回退直接开发', async ({ page, request }) => {
  const project = await projectFor(request);
  const task = await (await request.post('/api/tasks', { data: {
    title: '方案过审后开发未启动', project_id: project.id, classify: false
  } })).json();
  const base = '/api/tasks/' + task.id;
  await request.post(base + '/sessions', { data: { role: 'review', slot: 'design_review', agent: 'codex', working_directory: repo } });
  await request.post(base + '/sessions', { data: { role: 'dev', agent: 'opencode', working_directory: repo } });
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const overview = page.locator('#drOverview');
  await expect(overview.locator('.dr-stages .dr-stage.on')).toContainText('开发实现');
  await expect(overview).toContainText('开发会话已创建，尚未执行回合');
  await expect(overview.getByRole('button', { name: '重新发起开发' })).toBeVisible();
  await expect(overview.getByRole('button', { name: '先出方案' })).toHaveCount(0);
  await expect(overview.getByRole('button', { name: '直接开发' })).toHaveCount(0);
});

test('五项方案口径一起确认，重审后再开工', async ({page,request}) => {
  const project = await projectFor(request);
  await request.post('/api/settings', {data:{role_defaults:{
    plan:{agent:'opencode'}, design_review:{agent:'codex'}
  }}});
  const {addTask} = await import('./helpers.mjs');
  const t = await addTask(request,project.name,{title:'五项汇总口径'});
  const base = '/api/tasks/'+t.id;
  expect((await request.post(base+'/dispatch',{data:{role:'plan'}})).ok()).toBeTruthy();
  await expect.poll(async()=> (await (await request.get(base)).json()).task.pending_plan).toBeTruthy();
  expect((await request.post(base+'/review-plan',{data:{}})).ok()).toBeTruthy();
  await expect.poll(async()=> (await (await request.get(base)).json()).task.open_decision_count).toBe(5);
  await page.goto('/#board');
  await page.locator('.card[data-id="'+t.id+'"]').click();
  const ov = page.locator('#drOverview');
  await expect(ov.locator('.dr-stages .dr-stage.on')).toContainText('方案评审');
  const save = ov.locator('[data-plan-choices]');
  await expect(save).toBeDisabled();
  const rows = ov.locator('.dec-row');
  await expect(rows).toHaveCount(5);
  // 桌面视口滚到最后一项点击选项时，抽屉壳不应发生意外滚动或裁切头部。
  await page.setViewportSize({width:1280,height:720});
  await rows.nth(4).scrollIntoViewIfNeeded();
  await rows.nth(4).locator('label.dec-choice').filter({hasText:'其他（自行说明）'}).click();
  const drawerScroll = await page.evaluate(() => ({
    drawer: document.querySelector('#drawer').scrollTop,
    pane: document.querySelector('.dr-pane').scrollTop,
    tabbody: document.querySelector('#drTabBody').scrollTop,
    headTop: Math.round(document.querySelector('.dr-head').getBoundingClientRect().top)
  }));
  expect(drawerScroll).toEqual({ drawer: 0, pane: 0, tabbody: 0, headTop: 0 });
  await expect(save).toBeDisabled();
  await rows.nth(4).locator('[data-decision-note]').fill('自定义第 5 项口径');
  await page.setViewportSize({width:390,height:844});
  await expect(save).toBeVisible();
  expect(await page.locator('.dec-batch').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  for(let i=0;i<4;i++) {
    await expect(save).toBeDisabled();
    await rows.nth(i).locator('label.dec-choice').first().click();
  }
  await rows.nth(0).locator('[data-decision-note]').fill('第 1 项附加说明');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(ov.locator('[data-flow-plan]')).toHaveCount(0);
  const ctx = (await (await request.get(base + '/context')).json()).context;
  expect(ctx.body).toContain('第 1 项附加说明');
  expect(ctx.body).toContain('自定义第 5 项口径');
  expect(ctx.structured.plan_rules).toHaveLength(5);
  await expect(ov.getByRole('button',{name:'拍板并开始开发'})).toBeVisible({timeout:12000});
  const detail = await (await request.get(base)).json();
  await ov.locator('.dr-consensus-fold > summary').click();
  await ov.getByText('已确认口径 · 5 项',{exact:true}).click();
  await expect(ov.locator('.dr-consensus-fold details[open]').filter({has:page.getByText('已确认口径 · 5 项',{exact:true})})).toContainText('自定义第 5 项口径');
  expect(detail.plan_review.revised_from).toBeTruthy();
  expect(detail.plan_review.plan_turn_id).not.toEqual(detail.plan_review.revised_from);
  expect(detail.task.open_decision_count).toBe(0);
  const sessions = (await (await request.get(base+'/sessions')).json()).sessions;
  expect(sessions.some(s=>s.role==='dev')).toBe(false);
  expect(sessions.find(s=>s.role==='plan').last_turn.user_text).toContain('自定义第 5 项口径');
});

test('旧窗口停留在旧交付单 A 时，新版 B 就绪后旧按钮不能误签新版 B', async ({ page, context, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const task = await (await request.post('/api/tasks', { data: {
    title: '双窗口签字版本校验', project_id: project.id, classify: false
  } })).json();
  const route = '/api/tasks/' + task.id;
  await request.post(route + '/dispatch', { data: { role: 'dev' } });
  let firstDeliveryId = '';
  await expect.poll(async () => {
    const d = (await (await request.get(route)).json()).delivery;
    if (d?.state === 'ready') firstDeliveryId = d.id;
    return d?.state;
  }, { timeout: 15000 }).toBe('ready');

  // 窗口 1 打开旧交付单 A，拦截后续刷新保持在 A 的按钮上
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const signBtnA = page.locator('#drOverview').getByRole('button', { name: '确认验收完成' });
  await expect(signBtnA).toBeVisible();
  await expect(signBtnA).toHaveAttribute('data-flow-ack', firstDeliveryId);
  await page.locator('#drOverview .dr-ac-toggle').first().click();
  await expect(signBtnA).toBeEnabled();
  await page.route('**/api/state*', r => r.abort());

  // 后台触发新一轮开发并产出新交付单 B
  const page2 = await context.newPage();
  await page2.goto('/#board');
  const nextDevRes = await request.post(route + '/dispatch', { data: { role: 'dev', note: '生成交付 B' } });
  expect(nextDevRes.ok()).toBeTruthy();
  let secondDeliveryId = '';
  await expect.poll(async () => {
    const d = (await (await request.get(route)).json()).delivery;
    if (d?.state === 'ready' && d.id !== firstDeliveryId) secondDeliveryId = d.id;
    return secondDeliveryId;
  }, { timeout: 15000 }).toBeTruthy();

  // 窗口 1 点旧交付单 A 的「确认验收完成」必须被拒，不得误签新版 B
  const signResp = page.waitForResponse(r => r.url().endsWith('/sign-off') && r.request().method() === 'POST');
  await signBtnA.click();
  expect((await signResp).status()).toBe(400);
  await expect(page.locator('#toast')).toContainText('交付单已变化');
  expect((await (await request.get(route)).json()).task.status).toBe('doing');

  // 窗口 2 打开新版 B 可以正常签字结案
  await page2.locator(`.card[data-id="${task.id}"]`).click();
  const signBtnB = page2.locator('#drOverview').getByRole('button', { name: '确认验收完成' });
  await expect(signBtnB).toHaveAttribute('data-flow-ack', secondDeliveryId);
  await expect(signBtnB).toBeDisabled();
  await page2.locator('#drOverview .dr-ac-toggle').first().click();
  await signBtnB.click();
  await expect(page2.locator('#drOverview')).toContainText('交付已签字');
  expect((await (await request.get(route)).json()).task.status).toBe('done');
  await page2.close();
});

test('已采纳方案的历史审阅不完整时，空开发会话让位于完整补审', async ({page,request}) => {
  const project = await projectFor(request);
  await request.post('/api/settings',{data:{role_defaults:{
    plan:{agent:'opencode'},design_review:{agent:'codex'},dev:{agent:'opencode'}
  }}});
  const task = await (await request.post('/api/tasks',{data:{
    title:'历史方案补审',project_id:project.id,classify:false
  }})).json();
  const base = '/api/tasks/'+task.id;
  const sessions = async () => (await (await request.get(base+'/sessions')).json()).sessions;
  await request.post(base+'/dispatch',{data:{role:'plan'}});
  await expect.poll(async()=> (await sessions()).find(s=>s.role==='plan')?.last_turn?.status).toBe('completed');
  const plan = (await sessions()).find(s=>s.role==='plan').last_turn;
  await request.post(base+'/context',{data:{source:'dispatch',body:'已采纳的旧共识',structured:{plan_turn_id:plan.id}}});
  await request.post(base+'/sessions',{data:{role:'dev',agent:'opencode',working_directory:repo}});
  // 仅模拟旧版回执。实际补审、状态刷新和后续派工走真实 HTTP 路由与模拟 Agent。
  await page.route('**'+base,async route=>{
    const response=await route.fetch();
    const json=await response.json();
    json.plan_review ??= {id:'legacy',plan_turn_id:plan.id,state:'ready',stale:true,
      material_complete:false,integrity_error:'历史审阅材料未覆盖完整方案，请重新送审完整方案'};
    await route.fulfill({response,json});
  });
  await page.goto('/#board');
  await page.locator('.card[data-id="'+task.id+'"]').click();
  const ov=page.locator('#drOverview');
  await expect(ov.locator('.dr-stage.on')).toContainText('方案评审');
  await expect(ov.getByRole('button',{name:'重新发起开发'})).toHaveCount(0);
  await ov.getByRole('button',{name:'重新送审完整方案'}).click();
  await expect.poll(async()=> (await (await request.get(base)).json()).plan_review?.material_complete).toBe(true);
  await expect(ov.locator('.dr-stage.on')).toContainText('开发实现');
  const resume=ov.getByRole('button',{name:'重新发起开发'});
  await expect(resume).toBeVisible();
  expect((await sessions()).some(s=>s.role==='dev' && s.last_turn)).toBe(false);
  await resume.click();
  await expect.poll(async()=> (await sessions()).some(s=>s.role==='dev' && s.last_turn?.status==='completed')).toBe(true);
});

test('受保护分支在交办前拦截，切换工作分支后可原地重试', async ({page, request}) => {
  const project = await projectFor(request);
  execFileSync('git', ['-C', repo, 'switch', '-q', '-c', 'main']);
  const task = await (await request.post('/api/tasks', {data: {
    title: '开发分支检查', project_id: project.id, classify:false
  }})).json();
  const base = '/api/tasks/'+task.id;
  await page.goto('/#board');
  await page.locator('.card[data-id="'+task.id+'"]').click();
  const overview = page.locator('#drOverview');
  const start = overview.getByRole('button', {name:'直接开发'});
  await start.click();
  await expect(overview.locator('[data-branch-warning]')).toContainText('main');
  expect((await (await request.get(base+'/sessions')).json()).sessions).toHaveLength(0);
  execFileSync('git', ['-C', repo, 'switch', '-q', 'feature/e2e']);
  await start.click();
  await expect.poll(async () => (await (await request.get(base+'/sessions')).json())
    .sessions.some(s => s.role === 'dev' && s.last_turn?.status === 'completed')).toBe(true);
});

test('验收缺口会阻止签字，可独立绑定证据、记录豁免并保留版本', async ({page, request})=>{
  const project = await projectFor(request,{test_command:'node check.mjs'});
  const task = await (await request.post('/api/tasks',{data:{
    project_id:project.id,title:'返利验收',classify:false,
    text:'返利汇总\n## 验收标准\n- 汇总金额\n- 日期包含关系\n- 旧总览兼容\n- 明细追溯'
  }})).json();
  const route='/api/tasks/'+task.id;
  await request.post(route+'/dispatch',{data:{role:'dev'}});
  await page.goto('/#board');
  const card=page.locator('.card[data-id="'+task.id+'"]');
  await expect(card.locator('.card-flow')).toContainText('待签字',{timeout:15000});
  await card.click();
  const ov=page.locator('#drOverview');
  const sign=ov.locator('[data-flow-action="sign-off"]');
  await expect(sign).toBeDisabled();
  await ov.locator('[data-bind-proof="a1"]').click();
  const dialog=page.locator('dialog[open]');
  await dialog.locator('select').selectOption({index:1});
  await dialog.getByRole('button',{name:'绑定证据'}).click();
  await expect(ov.locator('[data-acceptance-item="a1"]').first()).toHaveAttribute('aria-checked','true');
  for(const id of ['a2','a3','a4']) {
    const item=ov.locator('.dr-ac-toggle[data-acceptance-item="'+id+'"]');
    await item.click();
    await expect(item).toHaveAttribute('aria-checked','true');
  }
  await expect(sign).toBeEnabled();
  await ov.locator('[data-acceptance-reject]').first().click();
  await expect(sign).toBeDisabled();
  await expect(ov.locator('[data-gap-warning]')).toContainText('不符合');
  await ov.locator('#drReworkNote').fill('a2 未补浏览器走查；a3 未重跑旧回归');
  await expect(ov.locator('[data-gap-warning]')).toContainText('A2、A3');
  await expect(sign).toBeDisabled();
  await ov.locator('[data-waive-item="a3"]').click();
  await dialog.locator('textarea').fill('仅用于试验，接受未覆盖的风险');
  await dialog.getByRole('button',{name:'确认豁免'}).click();
  await expect(ov.locator('[data-gap-warning]')).not.toContainText('A3');
  await ov.locator('#drReworkNote').fill('a2 已补走查；a3 未重跑旧回归');
  await sign.click();
  await expect(ov).toContainText('交付已签字');
  await expect(ov.locator('.dr-ac-summary')).toHaveText('已绑定证据 1 · 人工确认 2 · 已豁免 1');
  await expect(ov).toContainText('UAT 未登记');
  const {delivery} = await (await request.get(route)).json();
  expect(delivery.acceptance.map(i=>i.status)).toEqual(['verified','manual','waived','manual']);
});
