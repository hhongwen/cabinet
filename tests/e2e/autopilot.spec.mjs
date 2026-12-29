import { test, expect } from '@playwright/test';
import path from 'node:path';
import {
  addSession, addTask, apiGet, apiPost, btn, cardOf, clickBtn, createProject,
  expectHiddenButtons, expectNoOverflow, expectTexts, expectVisible, getSessions,
  getTask, makeTempRepo, openCard, openMoreAction, waitPost
} from './helpers.mjs';

let repo, originalRoles;
const projectFor = (request, config = {}) =>
  createProject(request, path.basename(repo.dir), { dirs: [{ path: repo.dir, primary: true }], ...config });

async function dispatchAndOpen(page, request, project, data, flowText) {
  const task = await addTask(request, { project_id: project.id, ...data });
  await apiPost(request, `/api/tasks/${task.id}/dispatch`, { role: 'dev' });
  await page.goto('/#board');
  const card = cardOf(page, task.id);
  await expect(card.locator('.card-flow')).toContainText(flowText, { timeout: 15000 });
  await card.click();
  return { task, ov: page.locator('#drOverview') };
}

test.beforeEach(async ({ request }) => {
  repo = makeTempRepo('cabinet-e2e-flow-', {
    'autopilot.txt': 'baseline\n',
    'check.mjs': 'console.log("verified by test command");\n'
  });
  originalRoles = (await apiGet(request, '/api/settings')).role_defaults;
  await apiPost(request, '/api/settings', {
    role_defaults: { dev: { agent: 'opencode' }, plan: { agent: 'opencode' }, review: { agent: 'codex' } }
  });
});

test.afterEach(async ({ request }) => {
  await apiPost(request, '/api/settings', { role_defaults: originalRoles });
  repo.cleanup();
});

test('录入、点选、交办与批阅单直接签字', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  await page.goto('/#board');
  await page.locator('#navProjects').getByText(project.name, { exact: true }).click();
  await page.locator('#text').fill('交付自测：增加新模式\n\n## 验收标准\n- 新模式符合选择');
  const task = await (await waitPost(page, '/api/tasks', () => page.locator('#go').click())).json();
  expect(task.project_id).toBe(project.id);
  await page.locator('[data-view="clarify"]').click();
  const card = cardOf(page, task.id);
  await expect(card.locator('.card-flow')).toContainText('待点选澄清 (1)');
  await card.click();
  const ov = page.locator('#drOverview');
  await ov.getByRole('radio', { name: '简化模式' }).check();
  await clickBtn(ov, '直接开发');
  await expect(ov.getByRole('status')).toBeVisible();
  await clickBtn(page, '关闭任务详情');
  await page.locator('[data-filter="all"]').click();
  await expectTexts(card.locator('.card-flow'), ['开发中', '待签字'], { timeout: 15000 });
  await page.locator('#navMenu [data-view="home"]').click();
  const ready = page.locator(`#workspace [data-id="${task.id}"]`);
  await expect(ready).toContainText('查看成果');
  await ready.click();
  await expectTexts(ov.locator('.dr-outcome'), ['1 个文件', '审阅通过']);
  await expectTexts(ov, ['项目测试通过', '只读审阅通过', '新模式符合选择']);
  const codeFold = ov.locator('.dr-code-fold');
  await expect(codeFold).toHaveJSProperty('open', false);
  const topCard = ov.locator('.dr-priority');
  const acBlock = topCard.locator('.dr-ac-block');
  await expect(acBlock).toBeVisible();
  await expect(acBlock).not.toContainText('待人工点验');
  const acCheck = acBlock.getByRole('checkbox', { name: /新模式符合选择/ });
  await expect(acCheck).toHaveAttribute('aria-checked', 'false');
  await acCheck.click();
  await expect(acCheck).toHaveAttribute('aria-checked', 'true');
  await expect(acBlock).toContainText('已核对 1/1');
  await codeFold.locator('summary').click();
  await clickBtn(ov, 'autopilot.txt (+1/−0)');
  await expect(page.locator('#drDoc')).toContainText('+developed');
  await page.locator('#drDocClose').click();
  await clickBtn(topCard, '确认验收完成');
  await expect(ov).toContainText('交付已签字');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const saved = await getTask(request, task.id);
  expect(saved.task.status).toBe('done');
  expect(saved.task.brief).toContain('简化模式');
});

test('待签字交付发现验收标准不符合时，可直接点不符合并退回开发', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const { task, ov } = await dispatchAndOpen(page, request, project, {
    title: '验收不符合退回测试', text: '汇总页\n## 验收标准\n- 支持按经销商导出明细'
  }, '测试与审阅已过 · 待签字');
  const topCard = ov.locator('.dr-priority');
  await expect(topCard.locator('.dr-ac-block')).toContainText('支持按经销商导出明细');
  const firstAck = await btn(topCard, '确认验收完成').getAttribute('data-flow-ack');
  await clickBtn(topCard.locator('.dr-ac-block'), '不符合');
  await expect(topCard.locator('#drReworkNote')).toHaveValue(/验收不符合：支持按经销商导出明细/);
  await topCard.locator('#drReworkNote').fill('验收不符合：支持按经销商导出明细 — 导出按钮点击后报错 500');
  const reworkBtn = btn(topCard, '退回开发修复');
  const firstDiff = (await apiGet(request, `/api/tasks/${task.id}/delivery`)).delivery.diff_id;
  await expect(reworkBtn).toHaveAttribute('data-sheet-id', firstAck);
  await expect(reworkBtn).toHaveAttribute('data-flow-diff', firstDiff);
  const res = await waitPost(page, '/rework', () => reworkBtn.click());
  expect(res.ok()).toBeTruthy();
  expect(res.request().postDataJSON()).toMatchObject({ deliveryId: firstAck, diffId: firstDiff });
  await expect(async () => {
    const { delivery } = await apiGet(request, `/api/tasks/${task.id}/delivery`);
    expect(delivery?.state).toBe('ready');
    expect(delivery?.id).not.toBe(firstAck);
  }).toPass({ timeout: 15000 });
  const dev = (await getSessions(request, task.id)).find((s) => s.role === 'dev');
  expect(dev.turn_count).toBe(2);
  expect(dev.last_turn.user_text).toContain('导出按钮点击后报错 500');
});

test('直通开发的审阅意见可选中退回原会话', async ({ page, request }) => {
  const project = await projectFor(request);
  await page.goto('/#board');
  await expect(page.locator('#fastGo')).toBeHidden();
  await page.locator('#navProjects').getByText(project.name, { exact: true }).click();
  await page.locator('#text').fill('交付自测：要求退回');
  const task = await (await waitPost(page, '/api/tasks', () => page.locator('#fastGo').click())).json();
  const card = cardOf(page, task.id);
  await expect(card.locator('.card-flow')).toContainText('审阅有建议 (1)', { timeout: 15000 });
  await card.click();
  const ov = page.locator('#drOverview');
  await expectHiddenButtons(ov, ['确认验收完成']);
  const topCard = ov.locator('.dr-priority');
  await expect(topCard).toContainText('请处理边界情况');
  await topCard.getByRole('checkbox', { name: /请处理边界情况/ }).check();
  await topCard.locator('#drReworkNote').fill('顺便补一条负数单测');
  await clickBtn(topCard, '将选中项退回开发修复');
  await expect(btn(ov, '确认验收完成')).toBeVisible({ timeout: 15000 });
  const { sessions, collaboration } = await apiGet(request, `/api/tasks/${task.id}/sessions`);
  const dev = sessions.filter((s) => s.role === 'dev');
  expect(dev).toHaveLength(1);
  expect(dev[0].turn_count).toBe(2);
  expect(collaboration.rework_count).toBe(1);
  expect(collaboration.turns.some((t) => t.rework_reason === '人工退回')).toBeTruthy();
  expect(dev[0].last_turn.user_text).toContain('请处理边界情况');
  expect(dev[0].last_turn.user_text).toContain('顺便补一条负数单测');
});

test('知悉审阅建议后仍可正常签字', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const { task, ov } = await dispatchAndOpen(page, request, project, { title: '要求退回的交付' }, '审阅有建议 (1)');
  await expect(ov).toContainText('项目测试通过');
  const signOff = btn(ov, '知悉审阅意见并确认验收');
  await expect(signOff).toBeVisible();
  await ov.locator('#drReworkNote').fill('本期先保留原命名，下期统一整理');
  await expect(signOff).toBeDisabled();
  await ov.locator('.dr-ac-toggle').first().click();
  await signOff.click();
  await expect(ov).toContainText('交付已签字');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const { latest } = await apiGet(request, `/api/tasks/${task.id}/reviews`);
  expect(latest.decision).toBe('approved');
  expect(latest.reason).toContain('已知悉审阅意见');
  expect(latest.reason).toContain('本期先保留原命名，下期统一整理');
  expect((await getSessions(request, task.id)).find((s) => s.role === 'dev').turn_count).toBe(1);
});

test('接力受阻后卡片保留状态，并可查看原因', async ({ page, request }) => {
  const project = await projectFor(request);
  const { ov } = await dispatchAndOpen(page, request, project, { title: '无工作区变更' }, '接力受阻 · 待核对');
  await expect(ov).toContainText('这轮没有可验收的工作区改动');
  await expectHiddenButtons(ov, ['先出方案', '直接开发']);
});

test('归属待确认的交付可直接在卡片核对放行并继续测试审阅', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const { task, ov } = await dispatchAndOpen(page, request, project, { title: '无归属记录' }, '接力受阻 · 待核对');
  await expectTexts(ov, ['核对未归属改动并继续验收', 'autopilot.txt']);
  await expectHiddenButtons(ov, ['先出方案', '直接开发']);
  await clickBtn(ov, '确认归属并继续测试 / 送审');
  await expect(btn(ov, '确认验收完成')).toBeVisible({ timeout: 15000 });
  await expect(ov).toContainText('项目测试通过');
  await ov.locator('.dr-ac-toggle').first().click();
  await clickBtn(ov, '确认验收完成');
  await expect(ov).toContainText('交付已签字');
  expect((await getTask(request, task.id)).task.status).toBe('done');
});

test('可自定义澄清、先出方案并采纳后交办开发', async ({ page, request }) => {
  const project = await projectFor(request);
  const task = await addTask(request, { title: '先出实施方案', project_id: project.id, dev_ready: false, dev_gaps: ['保留范围？'] });
  let releaseModels;
  const modelsReady = new Promise((resolve) => { releaseModels = resolve; });
  await page.route('**/api/models', async (route) => {
    await modelsReady;
    await route.fulfill({ json: { agents: { opencode: [{ id: 'magpie/e2e-dev' }, { id: 'magpie/e2e-plan' }] } } });
  });
  const ov = await openCard(page, task.id, { view: 'clarify' });
  const advanced = ov.locator('.flow-adv');
  try {
    await expect(ov.locator('.dr-clarify .flow-actions').getByRole('button')).toHaveText(['先出方案', '直接开发']);
    await expect(advanced).toHaveJSProperty('open', false);
    await advanced.getByText('高级派工与模型覆盖').click();
    await expect(btn(advanced, '双模型盲写')).toBeVisible();
    await advanced.getByText('强模型交叉合成').click();
  } finally {
    releaseModels();
  }
  await expect(advanced.locator('[data-flow-model="plan"] option')).toHaveCount(3);
  await expect(advanced).toHaveJSProperty('open', true);
  await expect(advanced.getByRole('checkbox', { name: '强模型交叉合成' })).toBeChecked();
  const planModel = btn(advanced, /^规划模型/);
  await planModel.click();
  await ov.getByRole('listbox', { name: '规划模型' }).getByRole('option', { name: 'magpie/e2e-plan' }).click();
  await expect(planModel).toBeFocused();
  await expect(ov.getByRole('radio', { name: '按常规默认处理' })).toBeVisible();
  await ov.getByRole('radio', { name: '自定义…' }).check();
  await ov.getByRole('textbox', { name: /保留范围/ }).fill('只保留旧数据');
  await ov.getByText('补充说明 / AI 改卡', { exact: true }).click();
  await ov.getByRole('textbox', { name: '补充说明' }).fill('上线前安排一次备份');
  await clickBtn(ov, '先出方案');
  await expect(ov).toContainText('方案待采纳');
  const before = await getSessions(request, task.id);
  expect(before.map((s) => s.role)).toEqual(['plan']);
  expect(before[0].model).toBe('magpie/e2e-plan');
  await expect(ov.locator('.flow-actions').getByRole('button')).toHaveText(['送方案审阅', '查看规划会话']);
  await expect(ov.locator('[data-flow-plan]')).toBeHidden();
  await ov.getByText('跳过审阅，直接开发').click();
  const planOptions = ov.locator('.flow-options');
  await expect(planOptions.getByRole('checkbox', { name: '复杂需求·追加强模型复核' })).toBeVisible();
  const devModel = btn(planOptions, /^开发模型/);
  await devModel.press('ArrowDown');
  await expect(ov.getByRole('listbox', { name: '开发模型' })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(devModel).toHaveAccessibleName('开发模型 · magpie/e2e-dev');
  await clickBtn(ov, '直接拍板并开发');
  await expect(btn(ov, '确认验收完成')).toBeVisible({ timeout: 15000 });
  expect((await getSessions(request, task.id)).find((s) => s.role === 'dev').model).toBe('magpie/e2e-dev');
  const { task: detail } = await getTask(request, task.id);
  expect(detail.brief).toContain('只保留旧数据');
  expect(detail.brief).toContain('已采纳的方案');
  expect(detail.brief.split('\n\n## 已采纳的方案\n')[0].match(/上线前安排一次备份/g)).toHaveLength(1);
});

test('可从卡片关闭自动接力并停止概览中的执行', async ({ page, request }) => {
  const project = await projectFor(request);
  const task = await addTask(request, { title: 'slow 开发', project_id: project.id });
  const ov = await openCard(page, task.id);
  await openMoreAction(page, '关闭自动接力');
  await expect.poll(async () => (await getTask(request, task.id)).task.autopilot).toBe(false);
  await clickBtn(ov, '直接开发');
  await expect(ov.getByRole('status')).toBeVisible();
  await expect.poll(async () => (await getSessions(request, task.id)).length).toBe(1);
  await clickBtn(ov, '停止', true);
  await expect.poll(async () => (await getSessions(request, task.id))[0].last_turn.status).toBe('interrupted');
  expect((await getTask(request, task.id)).delivery).toBeNull();
  await expect(ov.locator('.dr-stages .dr-stage.on')).toContainText('开发实现');
  await expect(ov).toContainText('开发回合已中断，待继续');
  await expect(btn(ov, '继续开发')).toBeVisible();
  await expectHiddenButtons(ov, ['先出方案', '直接开发']);
});

test('已创建开发会话且仅有方案审阅会话时停在开发实现，不跳测试验收也不回退直接开发', async ({ page, request }) => {
  const project = await projectFor(request);
  const task = await addTask(request, { title: '方案过审后开发未启动', project_id: project.id });
  await addSession(request, task.id, { role: 'review', slot: 'design_review', agent: 'codex', working_directory: repo.dir });
  await addSession(request, task.id, { role: 'dev', agent: 'opencode', working_directory: repo.dir });
  const ov = await openCard(page, task.id);
  await expect(ov.locator('.dr-stages .dr-stage.on')).toContainText('开发实现');
  await expect(ov).toContainText('开发会话已创建，尚未执行回合');
  await expect(btn(ov, '重新发起开发')).toBeVisible();
  await expectHiddenButtons(ov, ['先出方案', '直接开发']);
});

test('五项方案口径一起确认，重审后再开工', async ({ page, request }) => {
  const project = await projectFor(request);
  await apiPost(request, '/api/settings', { role_defaults: { plan: { agent: 'opencode' }, design_review: { agent: 'codex' } } });
  const t = await addTask(request, { project_id: project.id, title: '五项汇总口径' });
  await apiPost(request, `/api/tasks/${t.id}/dispatch`, { role: 'plan' });
  await expect.poll(async () => (await getTask(request, t.id)).task.pending_plan).toBeTruthy();
  await apiPost(request, `/api/tasks/${t.id}/review-plan`, {});
  await expect.poll(async () => (await getTask(request, t.id)).task.open_decision_count).toBe(5);
  const ov = await openCard(page, t.id);
  await expect(ov.locator('.dr-stages .dr-stage.on')).toContainText('方案评审');
  const save = ov.locator('[data-plan-choices]');
  const rows = ov.locator('.dec-row');
  await expect(save).toBeDisabled();
  await expect(rows).toHaveCount(5);
  await page.setViewportSize({ width: 1280, height: 720 });
  await rows.nth(4).scrollIntoViewIfNeeded();
  await rows.nth(4).locator('label.dec-choice').filter({ hasText: '其他（自行说明）' }).click();
  expect(await page.evaluate(() => ({
    drawer: document.querySelector('#drawer').scrollTop,
    pane: document.querySelector('.dr-pane').scrollTop,
    tabbody: document.querySelector('#drTabBody').scrollTop,
    headTop: Math.round(document.querySelector('.dr-head').getBoundingClientRect().top)
  }))).toEqual({ drawer: 0, pane: 0, tabbody: 0, headTop: 0 });
  await expect(save).toBeDisabled();
  await rows.nth(4).locator('[data-decision-note]').fill('自定义第 5 项口径');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(save).toBeVisible();
  await expectNoOverflow(page.locator('.dec-batch'));
  for (let i = 0; i < 4; i++) {
    await expect(save).toBeDisabled();
    await rows.nth(i).locator('label.dec-choice').first().click();
  }
  await rows.nth(0).locator('[data-decision-note]').fill('第 1 项附加说明');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(ov.locator('[data-flow-plan]')).toHaveCount(0);
  const { context: ctx } = await apiGet(request, `/api/tasks/${t.id}/context`);
  expect(ctx.body).toContain('第 1 项附加说明');
  expect(ctx.body).toContain('自定义第 5 项口径');
  expect(ctx.structured.plan_rules).toHaveLength(5);
  await expect(btn(ov, '拍板并开始开发')).toBeVisible({ timeout: 12000 });
  const detail = await getTask(request, t.id);
  await ov.locator('.dr-consensus-fold > summary').click();
  await ov.getByText('已确认口径 · 5 项', { exact: true }).click();
  await expect(ov.locator('.dr-consensus-fold details[open]')
    .filter({ has: page.getByText('已确认口径 · 5 项', { exact: true }) })).toContainText('自定义第 5 项口径');
  expect(detail.plan_review.revised_from).toBeTruthy();
  expect(detail.plan_review.plan_turn_id).not.toEqual(detail.plan_review.revised_from);
  expect(detail.task.open_decision_count).toBe(0);
  const sessions = await getSessions(request, t.id);
  expect(sessions.some((s) => s.role === 'dev')).toBe(false);
  expect(sessions.find((s) => s.role === 'plan').last_turn.user_text).toContain('自定义第 5 项口径');
});

test('旧窗口停留在旧交付单 A 时，新版 B 就绪后旧按钮不能误签新版 B', async ({ page, context, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const task = await addTask(request, { project_id: project.id, title: '双窗口签字版本校验' });
  await apiPost(request, `/api/tasks/${task.id}/dispatch`, { role: 'dev' });
  const pollReady = async (notId) => {
    let id = '';
    await expect.poll(async () => {
      const d = (await getTask(request, task.id)).delivery;
      if (d?.state === 'ready' && d.id !== notId) id = d.id;
      return id;
    }, { timeout: 15000 }).toBeTruthy();
    return id;
  };
  const firstId = await pollReady('');
  const ov1 = await openCard(page, task.id);
  const signBtnA = btn(ov1, '确认验收完成');
  await expect(signBtnA).toBeVisible();
  await expect(signBtnA).toHaveAttribute('data-flow-ack', firstId);
  await ov1.locator('.dr-ac-toggle').first().click();
  await expect(signBtnA).toBeEnabled();
  await page.route('**/api/state*', (r) => r.abort());

  const page2 = await context.newPage();
  await page2.goto('/#board');
  await apiPost(request, `/api/tasks/${task.id}/dispatch`, { role: 'dev', note: '生成交付 B' });
  const secondId = await pollReady(firstId);

  expect((await waitPost(page, '/sign-off', () => signBtnA.click())).status()).toBe(400);
  await expect(page.locator('#toast')).toContainText('交付单已变化');
  expect((await getTask(request, task.id)).task.status).toBe('doing');

  await cardOf(page2, task.id).click();
  const ov2 = page2.locator('#drOverview');
  const signBtnB = btn(ov2, '确认验收完成');
  await expect(signBtnB).toHaveAttribute('data-flow-ack', secondId);
  await expect(signBtnB).toBeDisabled();
  await ov2.locator('.dr-ac-toggle').first().click();
  await signBtnB.click();
  await expect(ov2).toContainText('交付已签字');
  expect((await getTask(request, task.id)).task.status).toBe('done');
  await page2.close();
});

test('已采纳方案的历史审阅不完整时，空开发会话让位于完整补审', async ({ page, request }) => {
  const project = await projectFor(request);
  await apiPost(request, '/api/settings', {
    role_defaults: { plan: { agent: 'opencode' }, design_review: { agent: 'codex' }, dev: { agent: 'opencode' } }
  });
  const task = await addTask(request, { project_id: project.id, title: '历史方案补审' });
  await apiPost(request, `/api/tasks/${task.id}/dispatch`, { role: 'plan' });
  const sessions = () => getSessions(request, task.id);
  await expect.poll(async () => (await sessions()).find((s) => s.role === 'plan')?.last_turn?.status).toBe('completed');
  const plan = (await sessions()).find((s) => s.role === 'plan').last_turn;
  await apiPost(request, `/api/tasks/${task.id}/context`, {
    source: 'dispatch', body: '已采纳的旧共识', structured: { plan_turn_id: plan.id }
  });
  await addSession(request, task.id, { role: 'dev', agent: 'opencode', working_directory: repo.dir });
  await page.route(`**/api/tasks/${task.id}`, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.plan_review ??= {
      id: 'legacy', plan_turn_id: plan.id, state: 'ready', stale: true,
      material_complete: false, integrity_error: '历史审阅材料未覆盖完整方案，请重新送审完整方案'
    };
    await route.fulfill({ response, json });
  });
  const ov = await openCard(page, task.id);
  await expect(ov.locator('.dr-stage.on')).toContainText('方案评审');
  await expectHiddenButtons(ov, ['重新发起开发']);
  await clickBtn(ov, '重新送审完整方案');
  await expect.poll(async () => (await getTask(request, task.id)).plan_review?.material_complete).toBe(true);
  await expect(ov.locator('.dr-stage.on')).toContainText('开发实现');
  const resume = btn(ov, '重新发起开发');
  await expect(resume).toBeVisible();
  expect((await sessions()).some((s) => s.role === 'dev' && s.last_turn)).toBe(false);
  await resume.click();
  await expect.poll(async () => (await sessions()).some((s) => s.role === 'dev' && s.last_turn?.status === 'completed')).toBe(true);
});

test('受保护分支在交办前拦截，切换工作分支后可原地重试', async ({ page, request }) => {
  const project = await projectFor(request);
  repo.git('switch', '-q', '-c', 'main');
  const task = await addTask(request, { title: '开发分支检查', project_id: project.id });
  const ov = await openCard(page, task.id);
  const start = btn(ov, '直接开发');
  await start.click();
  await expect(ov.locator('[data-branch-warning]')).toContainText('main');
  expect(await getSessions(request, task.id)).toHaveLength(0);
  repo.git('switch', '-q', 'feature/e2e');
  await start.click();
  await expect.poll(async () => (await getSessions(request, task.id))
    .some((s) => s.role === 'dev' && s.last_turn?.status === 'completed')).toBe(true);
});

test('验收缺口会阻止签字，可独立绑定证据、记录豁免并保留版本', async ({ page, request }) => {
  const project = await projectFor(request, { test_command: 'node check.mjs' });
  const { task, ov } = await dispatchAndOpen(page, request, project, {
    title: '返利验收', text: '返利汇总\n## 验收标准\n- 汇总金额\n- 日期包含关系\n- 旧总览兼容\n- 明细追溯'
  }, '待签字');
  const sign = ov.locator('[data-flow-action="sign-off"]');
  const dialog = page.locator('dialog[open]');
  await expect(sign).toBeDisabled();
  await ov.locator('[data-bind-proof="a1"]').click();
  await dialog.locator('select').selectOption({ index: 1 });
  await clickBtn(dialog, '绑定证据');
  await expect(ov.locator('[data-acceptance-item="a1"]').first()).toHaveAttribute('aria-checked', 'true');
  for (const id of ['a2', 'a3', 'a4']) {
    const item = ov.locator(`.dr-ac-toggle[data-acceptance-item="${id}"]`);
    await item.click();
    await expect(item).toHaveAttribute('aria-checked', 'true');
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
  await clickBtn(dialog, '确认豁免');
  await expect(ov.locator('[data-gap-warning]')).not.toContainText('A3');
  await ov.locator('#drReworkNote').fill('a2 已补走查；a3 未重跑旧回归');
  await sign.click();
  await expectTexts(ov, ['交付已签字', 'UAT 未登记']);
  await expect(ov.locator('.dr-ac-summary')).toHaveText('已绑定证据 1 · 人工确认 2 · 已豁免 1');
  expect((await getTask(request, task.id)).delivery.acceptance.map((i) => i.status))
    .toEqual(['verified', 'manual', 'waived', 'manual']);
});
