import { test, expect } from '@playwright/test';
import {
  addDecision, apiGet, cardOf, dragCardTo, expectNoOverflow, seedTask, title
} from './helpers.mjs';

async function mockWorkspace(page, tasks = []) {
  await page.route('**/api/state?*', (r) => r.fulfill({ json: { tasks, projects: [], counts: {} } }));
  await page.route('**/api/decisions/open', (r) => r.fulfill({ json: { items: [] } }));
  await page.route('**/api/reviews/open', (r) => r.fulfill({ json: { reviews: [] } }));
}

test('工作台按任务聚合，打开原决定并能回到看板', async ({ page, request }) => {
  const { task } = await seedTask(request, '首页', { title: title('金额导出'), priority: 'p0' });
  for (const question of ['保留空白吗？', '金额是否保留两位？']) {
    await addDecision(request, task.id, { question, options: [{ id: 'y', label: '是' }, { id: 'n', label: '否' }] });
  }
  await page.goto('/');
  const row = page.locator(`#workspace [data-id="${task.id}"]`);
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-section', 'decisions');
  const question = await row.locator('strong').innerText();
  await row.click();
  await expect(page.locator('.dec-q').first()).toHaveText(question);
  await page.keyboard.press('Escape');
  await page.click('#navMenu [data-filter="all"]');
  await expect(cardOf(page, task.id)).toBeVisible();
  await page.click('#navMenu [data-view="home"]');
  await expect(row).toBeVisible();
});

test('首次使用入口不会丢失原有草稿', async ({ page }) => {
  await mockWorkspace(page);
  await page.goto('/');
  await page.locator('#text').fill('已有草稿');
  await page.click('#collapseBtn');
  await page.getByRole('button', { name: '记录第一件事' }).click();
  await expect(page.locator('#text')).toBeFocused();
  await expect(page.locator('#text')).toHaveValue('已有草稿');
});

test('窄屏深色、长标题和两千条任务，按实际完成时间统计离开期间的变更', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('ti.workspace.leftAt', String(Date.now() - 120000)));
  const now = new Date().toISOString();
  const tasks = Array.from({ length: 2000 }, (_, i) => ({
    id: String(i), status: i === 0 ? 'done' : 'todo', title: `金额校验${i}${'a'.repeat(80)}`,
    project: '月报', dev_ready: true, priority: 'p2', updated_at: now, done_at: i === 0 ? now : null, board_view: 'board'
  }));
  await mockWorkspace(page, tasks);
  await page.goto('/');
  const home = page.locator('#workspace');
  await expect(home).toContainText('离开期间，1 件完成，1999 件未完成任务有更新');
  await expect(home.locator('.ws-row')).toHaveCount(5);
  await home.locator('[data-more="todo"]').click();
  await expect(home.locator('.ws-row')).toHaveCount(25);
  await expectNoOverflow(home);
});

test('刷新失败保留已有任务，重试恢复', async ({ page, request }) => {
  const { task } = await seedTask(request, '刷新', { title: title('工作台重试'), priority: 'p0' });
  let fail = false;
  await page.route('**/api/state?*', (r) => (fail ? r.fulfill({ status: 503, json: {} }) : r.continue()));
  await page.goto('/');
  const row = page.locator(`#workspace [data-id="${task.id}"]`);
  await expect(row).toBeVisible();
  fail = true;
  await expect(page.locator('#workspace .ws-alert')).toContainText('任务同步失败', { timeout: 9000 });
  await expect(row).toBeVisible();
  fail = false;
  await page.locator('#workspace [data-retry]').click();
  await expect(page.locator('#workspace .ws-alert')).toHaveCount(0);
});

test('拖动完成前明确提醒，取消不丢决定，确认后不再允许续办', async ({ page, request }) => {
  const { task } = await seedTask(request, '结案', { title: title('确认关闭决定') });
  const decision = await addDecision(request, task.id, { question: '清理待办吗？', options: ['是', '否'] });
  await page.goto('/#board');
  await expect(cardOf(page, task.id)).toContainText('待决定');
  await dragCardTo(page, task.id, 'done');
  const prompt = page.getByRole('dialog');
  await expect(prompt).toContainText('1 条决定未处理');
  await prompt.getByRole('button', { name: '取消', exact: true }).click();
  const read = async () => (await apiGet(request, `/api/decisions/${decision.id}`)).decision.status;
  expect(await read()).toBe('pending');
  await dragCardTo(page, task.id, 'done');
  await prompt.getByRole('button', { name: '完成并取消待办' }).click();
  await expect.poll(read).toBe('cancelled');
  await expect(page.locator(`.col[data-col="done"] .card[data-id="${task.id}"]`)).toBeVisible();
});

test('审理服务异常仍能打开决定，首页重试后恢复计数', async ({ page, request }) => {
  const { task } = await seedTask(request, '审理不可用', { title: title('核对单价'), priority: 'p0' });
  const question = title('保留几位小数');
  await addDecision(request, task.id, { question, options: ['一位', '两位'] });
  await page.route('**/api/reviews/open', (r) => r.fulfill({ status: 503, json: { error: '暂不可用' } }));
  await page.goto('/');
  await expect(page.locator('#cntDecisions')).toHaveText('—');
  await page.locator(`#workspace [data-id="${task.id}"]`).click();
  await expect(page.locator('.dec-q')).toHaveText(question);
  await page.keyboard.press('Escape');
  await page.unroute('**/api/reviews/open');
  await page.locator('#workspace [data-retry]').click();
  await expect(page.locator('#cntDecisions')).toHaveText(/^[1-9]\d*$/);
  await expect(page.locator('#workspace .ws-alert')).toHaveCount(0);
});
