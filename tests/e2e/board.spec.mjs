// D2.0 前端回归基线（第一批）：把最常用的 6 条界面路径固化下来。
// 全部跑在隔离数据目录上，自动分类关闭；不依赖真实模型或 Agent。
import { test, expect } from '@playwright/test';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

async function newProject(request, name) {
  await request.post('/api/projects', { data: { name } });
  return name;
}

async function addTask(request, project, over = {}) {
  const res = await request.post('/api/tasks', { data: { classify: false, project, ...over } });
  expect(res.ok()).toBeTruthy();
  return res.json();
}

async function allTasks(request) {
  const res = await request.get('/api/tasks?include_archived=1');
  expect(res.ok()).toBeTruthy();
  return (await res.json()).tasks;
}

test('看板加载与底栏新增任务', async ({ page }) => {
  await page.goto('/#board');
  await expect(page.locator('#board')).toBeVisible();
  const t = title('新增');
  await page.fill('#text', t);
  await page.press('#text', 'Enter');
  // 关闭自动分类后新任务没有项目，按流水线进「默认」未分配筐，不进看板三列。
  await page.locator('#navProjects .nav-link', { hasText: '默认' }).click();
  await expect(page.locator('.card', { hasText: t })).toBeVisible();
});

test('抽屉打开与页签切换', async ({ page, request }) => {
  const project = await newProject(request, title('p-drawer'));
  const task = await addTask(request, project, { title: title('长标题'.repeat(12)), text: '长需求 '.repeat(70) });
  const second = await addTask(request, project, { title: title('第二张卡') });
  await page.goto('/#board');
  const firstCard = page.locator(`.card[data-id="${task.id}"]`);
  const secondCard = page.locator(`.card[data-id="${second.id}"]`);
  await firstCard.focus();
  await firstCard.press('Enter');
  await expect(page.locator('#drawer')).toHaveClass(/on/);
  await expect(page.locator('#drOverview')).toContainText('原始需求');
  await expect(page.locator('#drOverview')).toContainText('长需求');
  await page.click('[data-dr-tab="agents"]');
  await expect(page.locator('#drTabBody')).toHaveAttribute('data-tab', 'agents');
  await expect(page.locator('#drMeta').getByRole('button', { name: /任务状态/ })).toBeVisible();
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
  const project = await newProject(request, title('p-fields'));
  const target = await newProject(request, title('p-fields-target'));
  const task = await addTask(request, project, { title: title('修改任务属性'), priority: 'p3', status: 'todo' });
  const taskRoute = `/api/tasks/${task.id}`;
  const savedTask = async () => (await (await request.get(taskRoute)).json()).task;

  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const meta = page.locator('#drMeta');
  const fields = meta.locator('#drFields');
  await expect(fields.locator('.sel-btn')).toHaveCount(3);
  expect(await fields.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(page.locator('#drManage')).toBeHidden();

  const priority = fields.getByRole('button', { name: /优先级/ });
  const priorityMenu = await priority.getAttribute('aria-controls');
  await priority.click();
  await fields.getByRole('option', { name: 'P1 紧急', exact: true }).click();
  await expect.poll(async () => (await savedTask()).priority).toBe('p1');
  await expect(priority).not.toHaveAttribute('aria-controls', priorityMenu);

  const projectField = fields.getByRole('button', { name: /所属项目/ });
  const projectMenu = await projectField.getAttribute('aria-controls');
  await projectField.click();
  await fields.getByRole('option', { name: target }).click();
  await expect.poll(async () => (await savedTask()).project).toBe(target);
  await expect(projectField).not.toHaveAttribute('aria-controls', projectMenu);

  const status = fields.getByRole('button', { name: /任务状态/ });
  const menu = await status.getAttribute('aria-controls');
  await status.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await savedTask()).status).toBe('doing');
  await expect(status).not.toHaveAttribute('aria-controls', menu);
  await expect(status).toHaveText('进行中');
  await expect(status).toBeFocused();
});

test('表格视图与行内编辑负责人', async ({ page, request }) => {
  const project = await newProject(request, title('p-table'));
  const task = await addTask(request, project, { title: title('表格') });
  await page.goto('/#board');
  await page.click('[data-view="table"]');
  const row = page.locator(`tr[data-id="${task.id}"]`);
  await expect(row).toBeVisible();
  await row.locator('td[data-edit="owner"]').click();
  await row.locator('td[data-edit="owner"] input').fill('张工');
  await page.keyboard.press('Enter');
  await expect(row.locator('td[data-edit="owner"]')).toHaveText('张工');
  const list = await allTasks(request);
  expect(list.find((x) => x.id === task.id).owner).toBe('张工');
});

test('看板拖拽把卡片换到进行中', async ({ page, request }) => {
  const project = await newProject(request, title('p-drag'));
  const task = await addTask(request, project, { title: title('拖拽') });
  await page.goto('/#board');
  await expect(page.locator(`.card[data-id="${task.id}"]`)).toBeVisible();
  await page.evaluate((id) => {
    const src = document.querySelector(`.card[data-id="${id}"]`);
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    const col = document.querySelector('.col[data-col="doing"]');
    col.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    col.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
  }, task.id);
  await page.waitForTimeout(400);
  const list = await allTasks(request);
  expect(list.find((x) => x.id === task.id).status).toBe('doing');
});

test('待澄清视图能看到没写清的需求', async ({ page, request }) => {
  const project = await newProject(request, title('p-draft'));
  const task = await addTask(request, project, {
    title: title('待澄清'),
    dev_ready: false,
    dev_gaps: ['缺少模块', '缺少验收标准']
  });
  await page.goto('/#board');
  await page.click('[data-view="clarify"]');
  await expect(page.locator(`.card[data-id="${task.id}"]`)).toBeVisible();
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await expect(page.locator('#drawer')).toContainText('缺少模块');
});

test('归档视图取回任务', async ({ page, request }) => {
  const project = await newProject(request, title('p-arch'));
  const task = await addTask(request, project, { title: title('归档'), status: 'done' });
  const patched = await request.patch(`/api/tasks/${task.id}`, {
    data: { archived_at: '2026-01-01T00:00:00.000Z' }
  });
  expect(patched.ok()).toBeTruthy();

  await page.setViewportSize({ width:768, height:900 });
  await page.goto('/#board');
  const archive = page.getByRole('button', { name:'已归档任务' });
  await expect(archive).toBeVisible();
  await archive.press('Enter');
  await expect(archive).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator(`.card[data-id="${task.id}"]`)).toBeVisible();
  await page.locator(`[data-unarchive="${task.id}"]`).click();
  await page.waitForTimeout(400);
  const list = await allTasks(request);
  expect(list.find((x) => x.id === task.id).archived_at).toBeNull();
});

test('看板与表格全局关键词搜索及清空', async ({ page, request }) => {
  const project = await newProject(request, title('p-search'));
  const t1 = await addTask(request, project, { title: title('返利汇总报表') });
  const t2 = await addTask(request, project, { title: title('权限审计告警') });

  await page.goto('/#board');
  const search = page.locator('#fltSearch');
  await search.fill('返利汇总');
  await expect(page.locator(`.card[data-id="${t1.id}"]`)).toBeVisible();
  await expect(page.locator(`.card[data-id="${t2.id}"]`)).toHaveCount(0);
  await expect(page.locator('#fltReset')).toBeVisible();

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
  const project = await newProject(request, title('p-delete'));
  const task = await addTask(request, project, { title: title('待删除任务') });
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const del = page.getByRole('button', { name: '删除任务', exact: true });
  await expect(del).toBeVisible();
  await expect(del).toBeInViewport();
  await del.click();
  const dlg = page.getByRole('dialog', { name: `删除「${task.title}」？` });
  await expect(dlg).toBeVisible();
  await dlg.getByRole('button', { name: '删除任务' }).click();
  await expect(page.locator(`.card[data-id="${task.id}"]`)).toHaveCount(0);
  const list = await allTasks(request);
  expect(list.find((x) => x.id === task.id)).toBeUndefined();
});

test('关系与管理直达抽屉底部关系区', async ({ page, request }) => {
  const project = await newProject(request, title('p-manage-jump'));
  const task = await addTask(request, project, { title: title('管理入口') });
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.getByLabel('更多操作').click();
  await page.getByRole('button', { name: '关系与管理' }).click();
  await expect(page.locator('.sect[data-k="rel"]')).toBeInViewport();
});

test('快捷澄清可填入有效推荐项但不自动提交', async ({ page, request }) => {
  const project = await newProject(request, title('p-recommend'));
  const task = await addTask(request, project, {
    title: title('推荐澄清'), dev_ready: false,
    dev_gaps: ['选择模式', '选择范围'],
    gap_options: [
      { gap: '选择模式', options: ['常规模式', '简化模式'], recommended: '简化模式', reason: '减少调整' },
      { gap: '选择范围', options: ['局部', '全量'], recommended: '不存在' }
    ]
  });
  expect(task.gap_options[0].recommended).toBe('简化模式');
  expect(task.gap_options[1].recommended).toBeUndefined();
  await page.goto('/#board');
  await page.click('[data-view="clarify"]');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const drawer = page.locator('#drOverview');
  const mode = drawer.locator('[data-flow-question="选择模式"]');
  const range = drawer.locator('[data-flow-question="选择范围"]');
  await expect(mode.locator('.flow-rec-tag')).toHaveText('推荐');
  await expect(mode).toContainText('减少调整');
  await expect(mode.locator('input[type="radio"]:checked')).toHaveCount(0);
  await drawer.getByRole('button', { name: '填入推荐项' }).click();
  await expect(mode.locator('input[value="简化模式"]')).toBeChecked();
  await expect(range.locator('input[type="radio"]:checked')).toHaveCount(0);
  await expect(mode.locator('input[value="常规模式"]')).not.toBeChecked();
  await mode.locator('input[value="常规模式"]').check();
  await expect(mode.locator('input[value="常规模式"]')).toBeChecked();
  expect((await allTasks(request)).find(t => t.id === task.id).dev_ready).toBe(false);
});

test('短任务号统一显示在看板、抽屉、待决定、工作台和表格，支持搜索', async ({ page, request }) => {
  const project = await newProject(request, title('p-task-no'));
  const task = await addTask(request, project, { title: title('核对编号'), priority:'p0' });
  const other = await addTask(request, project, { title: title('其他编号') });
  expect(task.no).toMatch(/^T-\d{3,}$/);
  expect(other.no).not.toBe(task.no);
  const ctx = await request.post('/api/tasks/' + task.id + '/context', {
    data: { body:'目标：核对短任务号', expectedVersion:0 }
  });
  expect(ctx.ok()).toBeTruthy();
  const question = title('确认编号？');
  const decision = await request.post('/api/tasks/' + task.id + '/decisions', {
    data: { question, options: [{id:'a',label:'A'},{id:'b',label:'B'}] }
  });
  expect(decision.ok()).toBeTruthy();
  const policy = await request.post('/api/tasks/' + task.id + '/review-policies', {
    data: { acceptanceItems:['编号可见'], requireDiff:false, requireTest:false, autoClose:false }
  });
  expect(policy.ok()).toBeTruthy();
  const review = await request.post('/api/tasks/' + task.id + '/review/start', { data:{} });
  expect(review.ok()).toBeTruthy();
  await page.goto('/');
  await expect.soft(page.locator('#workspace [data-id="' + task.id + '"]')).toContainText(task.no);
  await page.locator('#navDecisions').click();
  const dlg = page.locator('#decDlg');
  await expect(dlg).toBeVisible();
  await expect.soft(dlg.locator('[data-task="' + task.id + '"][data-section="decisions"]')).toContainText(task.no);
  await expect.soft(dlg.locator('[data-task="' + task.id + '"][data-section="review"]')).toContainText(task.no);
  await page.keyboard.press('Escape');
  await page.locator('#navMenu [data-filter="all"]').click();
  const card = page.locator('.card[data-id="' + task.id + '"]');
  await expect.soft(card).toContainText(task.no);
  await card.click();
  const number = page.locator('#drNo');
  await expect(number).toBeVisible();
  await expect(number).toHaveText(task.no);
  // 编号与标题是两份独立字段；改标题不改变任务号。
  await expect(page.locator('#drTitle')).toHaveText(task.title);
  await page.locator('#drTitle').click();
  await expect(number).toHaveText(task.no);
  const renamed = title('核对编号-已改标题');
  const editTitle = page.getByLabel('任务标题', {exact:true});
  await editTitle.fill(renamed);
  await editTitle.press('Enter');
  await expect(page.locator('#drTitle')).toHaveText(renamed);
  await expect(number).toHaveText(task.no);
  await page.keyboard.press('Escape');
  await page.locator('.card[data-id="' + other.id + '"]').click();
  await expect.soft(page.locator('#drNo')).toHaveText(other.no);
  await page.keyboard.press('Escape');
  await page.locator('[data-view="table"]').click();
  await expect(page.locator('tr[data-id="' + task.id + '"]')).toContainText(task.no);
  const search = page.locator('#fltSearch');
  await search.fill(task.no.toLowerCase());
  await expect.soft(page.locator('tr[data-id="' + task.id + '"]')).toBeVisible();
  await expect(page.locator('tr[data-id="' + other.id + '"]')).toHaveCount(0);
  await page.locator('[data-view="board"]').click();
  await expect.soft(card).toBeVisible();
  await expect(page.locator('.card[data-id="' + other.id + '"]')).toHaveCount(0);
});
