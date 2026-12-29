import { test, expect } from '@playwright/test';
import {
  addDecision, addTask, allTasks, apiPatch, apiPost, btn, cardOf, clickBtn, dragCardTo,
  expectNoOverflow, expectTexts, expectVisible, getTask, newProject, openCard, openMoreAction,
  saveContext, seedTask, title
} from './helpers.mjs';

test('看板加载与底栏新增任务', async ({ page }) => {
  await page.goto('/#board');
  await expect(page.locator('#board')).toBeVisible();
  const t = title('新增');
  await page.fill('#text', t);
  await page.press('#text', 'Enter');
  await page.locator('#navProjects .nav-link', { hasText: '默认' }).click();
  await expect(page.locator('.card', { hasText: t })).toBeVisible();
});

test('抽屉打开与页签切换', async ({ page, request }) => {
  const project = await newProject(request, title('p-drawer'));
  const task = await addTask(request, project, { title: title('长标题'.repeat(12)), text: '长需求 '.repeat(70) });
  const second = await addTask(request, project, { title: title('第二张卡') });
  await page.goto('/#board');
  const [firstCard, secondCard] = [cardOf(page, task.id), cardOf(page, second.id)];
  await firstCard.focus();
  await firstCard.press('Enter');
  await expect(page.locator('#drawer')).toHaveClass(/on/);
  await expectTexts(page.locator('#drOverview'), ['原始需求', '长需求']);
  await page.click('[data-dr-tab="agents"]');
  await expect(page.locator('#drTabBody')).toHaveAttribute('data-tab', 'agents');
  await expect(btn(page.locator('#drMeta'), /任务状态/)).toBeVisible();
  await secondCard.click();
  await expect(page.locator('#drTitle')).toHaveText(second.title);
  await page.keyboard.press('Escape');
  await expect(secondCard).toBeFocused();
  await expect(page.locator('#drawer')).not.toHaveClass(/on/);

  await page.setViewportSize({ width: 560, height: 750 });
  await firstCard.click();
  await expect(page.locator('#app')).toHaveAttribute('inert', '');
  await page.locator('#drOverview [data-doc-open="raw"]').click();
  await expect(page.locator('#drawer')).toHaveClass(/doc-full/);
  await expect(page.locator('#drDocBody')).toContainText('长需求');
  await expect(page.locator('#drDocClose')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#drTabBody')).toHaveAttribute('data-tab', 'req');
  await expect(page.locator('#drOverview [data-doc-open="raw"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(firstCard).toBeFocused();
});

test('任务抽屉头部直接修改优先级、项目和状态', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-fields', { title: title('修改任务属性'), priority: 'p3', status: 'todo' });
  const target = await newProject(request, title('p-fields-target'));
  const saved = async () => (await getTask(request, task.id)).task;

  await page.setViewportSize({ width: 360, height: 740 });
  await openCard(page, task.id);
  const fields = page.locator('#drMeta #drFields');
  await expect(fields.locator('.sel-btn')).toHaveCount(3);
  await expectNoOverflow(fields);
  await expect(page.locator('#drManage')).toBeHidden();

  for (const [label, opt, exact, key, val] of [
    [/优先级/, 'P1 紧急', true, 'priority', 'p1'],
    [/所属项目/, target, false, 'project', target]
  ]) {
    const field = btn(fields, label);
    const menu = await field.getAttribute('aria-controls');
    await field.click();
    await fields.getByRole('option', { name: opt, exact }).click();
    await expect.poll(async () => (await saved())[key]).toBe(val);
    await expect(field).not.toHaveAttribute('aria-controls', menu);
  }
  const status = btn(fields, /任务状态/);
  const menu = await status.getAttribute('aria-controls');
  await status.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await saved()).status).toBe('doing');
  await expect(status).not.toHaveAttribute('aria-controls', menu);
  await expect(status).toHaveText('进行中');
  await expect(status).toBeFocused();
});

test('表格视图与行内编辑负责人', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-table', { title: title('表格') });
  await page.goto('/#board');
  await page.click('[data-view="table"]');
  const cell = page.locator(`tr[data-id="${task.id}"] td[data-edit="owner"]`);
  await expect(cell).toBeVisible();
  await cell.click();
  await cell.locator('input').fill('张工');
  await page.keyboard.press('Enter');
  await expect(cell).toHaveText('张工');
  expect((await allTasks(request)).find((x) => x.id === task.id).owner).toBe('张工');
});

test('看板拖拽把卡片换到进行中', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-drag', { title: title('拖拽') });
  await page.goto('/#board');
  await expect(cardOf(page, task.id)).toBeVisible();
  await dragCardTo(page, task.id, 'doing');
  await page.waitForTimeout(400);
  expect((await allTasks(request)).find((x) => x.id === task.id).status).toBe('doing');
});

test('待澄清视图能看到没写清的需求', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-draft', {
    title: title('待澄清'), dev_ready: false, dev_gaps: ['缺少模块', '缺少验收标准']
  });
  await openCard(page, task.id, { view: 'clarify' });
  await expect(page.locator('#drawer')).toContainText('缺少模块');
});

test('归档视图取回任务', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-arch', { title: title('归档'), status: 'done' });
  await apiPatch(request, `/api/tasks/${task.id}`, { archived_at: '2026-01-01T00:00:00.000Z' });
  await page.setViewportSize({ width: 768, height: 900 });
  await page.goto('/#board');
  const archive = btn(page, '已归档任务');
  await expect(archive).toBeVisible();
  await archive.press('Enter');
  await expect(archive).toHaveAttribute('aria-pressed', 'true');
  await expect(cardOf(page, task.id)).toBeVisible();
  await page.locator(`[data-unarchive="${task.id}"]`).click();
  await page.waitForTimeout(400);
  expect((await allTasks(request)).find((x) => x.id === task.id).archived_at).toBeNull();
});

test('看板与表格全局关键词搜索及清空', async ({ page, request }) => {
  const project = await newProject(request, title('p-search'));
  const t1 = await addTask(request, project, { title: title('返利汇总报表') });
  const t2 = await addTask(request, project, { title: title('权限审计告警') });
  await page.goto('/#board');
  const search = page.locator('#fltSearch');
  await search.fill('返利汇总');
  await expectVisible(cardOf(page, t1.id), page.locator('#fltReset'));
  await expect(cardOf(page, t2.id)).toHaveCount(0);
  await page.locator('[data-view="table"]').click();
  await expect(page.locator('#board')).toContainText('返利汇总报表');
  await expect(page.locator('#board')).not.toContainText('权限审计告警');
  await page.locator('#fltReset').click();
  await expect(search).toHaveValue('');
  await expect(page.locator('#board')).toContainText('权限审计告警');
});

test('设置弹窗手动切换浅/深/跟随系统主题并持久化', async ({ page }) => {
  await page.goto('/#board');
  await page.locator('#settingsBtn').click();
  await expect(page.locator('#cfg')).toBeVisible();
  await page.locator('#c-theme').selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.locator('#settingsBtn').click();
  await page.locator('#c-theme').selectOption('light');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.locator('#c-theme').selectOption('system');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.+/);
});

test('右上角可直接删除任务', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-delete', { title: title('待删除任务') });
  await openCard(page, task.id);
  const del = btn(page, '删除任务', true);
  await expect(del).toBeVisible();
  await expect(del).toBeInViewport();
  await del.click();
  const dlg = page.getByRole('dialog', { name: `删除「${task.title}」？` });
  await expect(dlg).toBeVisible();
  await clickBtn(dlg, '删除任务');
  await expect(cardOf(page, task.id)).toHaveCount(0);
  expect((await allTasks(request)).find((x) => x.id === task.id)).toBeUndefined();
});

test('关系与管理直达抽屉底部关系区', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-manage-jump', { title: title('管理入口') });
  await openCard(page, task.id);
  await openMoreAction(page, '关系与管理');
  await expect(page.locator('.sect[data-k="rel"]')).toBeInViewport();
});

test('快捷澄清可填入有效推荐项但不自动提交', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-recommend', {
    title: title('推荐澄清'), dev_ready: false, dev_gaps: ['选择模式', '选择范围'],
    gap_options: [
      { gap: '选择模式', options: ['常规模式', '简化模式'], recommended: '简化模式', reason: '减少调整' },
      { gap: '选择范围', options: ['局部', '全量'], recommended: '不存在' }
    ]
  });
  expect(task.gap_options[0].recommended).toBe('简化模式');
  expect(task.gap_options[1].recommended).toBeUndefined();
  const drawer = await openCard(page, task.id, { view: 'clarify' });
  const [mode, range] = [drawer.locator('[data-flow-question="选择模式"]'), drawer.locator('[data-flow-question="选择范围"]')];
  await expect(mode.locator('.flow-rec-tag')).toHaveText('推荐');
  await expect(mode).toContainText('减少调整');
  await expect(mode.locator('input[type="radio"]:checked')).toHaveCount(0);
  await clickBtn(drawer, '填入推荐项');
  await expect(mode.locator('input[value="简化模式"]')).toBeChecked();
  await expect(range.locator('input[type="radio"]:checked')).toHaveCount(0);
  await expect(mode.locator('input[value="常规模式"]')).not.toBeChecked();
  await mode.locator('input[value="常规模式"]').check();
  await expect(mode.locator('input[value="常规模式"]')).toBeChecked();
  expect((await allTasks(request)).find((t) => t.id === task.id).dev_ready).toBe(false);
});

test('短任务号统一显示在看板、抽屉、待决定、工作台和表格，支持搜索', async ({ page, request }) => {
  const project = await newProject(request, title('p-task-no'));
  const task = await addTask(request, project, { title: title('核对编号'), priority: 'p0' });
  const other = await addTask(request, project, { title: title('其他编号') });
  expect(task.no).toMatch(/^T-\d{3,}$/);
  expect(other.no).not.toBe(task.no);
  await saveContext(request, task.id, '目标：核对短任务号');
  await addDecision(request, task.id, { question: title('确认编号？'), options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] });
  await apiPost(request, `/api/tasks/${task.id}/review-policies`, {
    acceptanceItems: ['编号可见'], requireDiff: false, requireTest: false, autoClose: false
  });
  await apiPost(request, `/api/tasks/${task.id}/review/start`, {});

  await page.goto('/');
  await expect.soft(page.locator(`#workspace [data-id="${task.id}"]`)).toContainText(task.no);
  await page.locator('#navDecisions').click();
  const dlg = page.locator('#decDlg');
  await expect(dlg).toBeVisible();
  for (const sec of ['decisions', 'review']) {
    await expect.soft(dlg.locator(`[data-task="${task.id}"][data-section="${sec}"]`)).toContainText(task.no);
  }
  await page.keyboard.press('Escape');
  await page.locator('#navMenu [data-filter="all"]').click();
  const card = cardOf(page, task.id);
  await expect.soft(card).toContainText(task.no);
  await card.click();
  const number = page.locator('#drNo');
  await expect(number).toBeVisible();
  await expect(number).toHaveText(task.no);
  await expect(page.locator('#drTitle')).toHaveText(task.title);
  await page.locator('#drTitle').click();
  await expect(number).toHaveText(task.no);
  const renamed = title('核对编号-已改标题');
  const editTitle = page.getByLabel('任务标题', { exact: true });
  await editTitle.fill(renamed);
  await editTitle.press('Enter');
  await expect(page.locator('#drTitle')).toHaveText(renamed);
  await expect(number).toHaveText(task.no);
  await page.keyboard.press('Escape');
  await cardOf(page, other.id).click();
  await expect.soft(page.locator('#drNo')).toHaveText(other.no);
  await page.keyboard.press('Escape');
  await page.locator('[data-view="table"]').click();
  await expect(page.locator(`tr[data-id="${task.id}"]`)).toContainText(task.no);
  await page.locator('#fltSearch').fill(task.no.toLowerCase());
  for (const [view, sel] of [['table', 'tr'], ['board', '.card']]) {
    if (view === 'board') await page.locator('[data-view="board"]').click();
    await expect.soft(page.locator(`${sel}[data-id="${task.id}"]`)).toBeVisible();
    await expect(page.locator(`${sel}[data-id="${other.id}"]`)).toHaveCount(0);
  }
});
