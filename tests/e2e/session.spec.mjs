import { devDir, test } from './dev-workspace.mjs';
// Agent 会话（假 Adapter）：发送、拿到结果、停止在跑的一轮。
import { expect } from '@playwright/test';
import { addTask, newProject, title } from './helpers.mjs';

async function setupSession(request) {
  const project = await newProject(request, title('p-session'), [{ path: devDir, primary: true }]);
  const task = await addTask(request, project, { title: title('会话卡') });
  const res = await request.post(`/api/tasks/${task.id}/sessions`, {
    data: { role: 'dev', agent: 'opencode', working_directory: devDir }
  });
  expect(res.ok()).toBeTruthy();
  const session = (await res.json()).session;
  return { task, session };
}

async function sessions(request, taskId) {
  const res = await request.get(`/api/tasks/${taskId}/sessions`);
  return (await res.json()).sessions;
}

test('Agent 会话可以发送并返回结果', async ({ page, request }) => {
  const { task, session } = await setupSession(request);
  const review = (await (await request.post(`/api/tasks/${task.id}/sessions`, {
    data: { role: 'review', agent: 'codex', working_directory: devDir }
  })).json()).session;
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.click('[data-dr-tab="agents"]');

  const devButton = page.locator(`[data-agent-open="${session.id}"]`);
  await expect(page.locator('#drAgents')).toContainText('Codex');
  if (await devButton.isVisible()) await devButton.click();
  await expect(page.locator('#drRecipient')).toHaveText('OpenCode · 开发');
  await page.fill('#drInput', 'hello');
  await page.locator(`[data-agent-open="${review.id}"]`).click();
  await expect(page.locator('#drRecipient')).toHaveText('Codex · 只读审阅');
  await expect(page.locator('#drInput')).toBeEmpty();
  await devButton.click();
  await expect(page.locator('#drInput')).toHaveValue('hello');
  await page.press('#drInput', 'Control+Enter');
  await expect(page.locator('#drAgents')).toContainText('假回复：', { timeout: 15000 });

  const list = await sessions(request, task.id);
  const dev = list.find(item => item.id === session.id);
  expect(dev.last_turn.status).toBe('completed');
  expect(dev.last_turn.result_text).toContain('hello');
});

test('运行中的 Agent 可以停止', async ({ page, request }) => {
  const { task, session } = await setupSession(request);
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.click('[data-dr-tab="agents"]');

  await page.fill('#drInput', 'slow task');
  await page.press('#drInput', 'Control+Enter');
  const stop = page.locator('[data-agent-stop]');
  await expect(stop).toBeVisible({ timeout: 10000 });
  await stop.click();

  await expect.poll(async () => {
    const list = await sessions(request, task.id);
    return list[0].last_turn.status;
  }, { timeout: 15000 }).toBe('interrupted');
});

test('Agent 会话未发送草稿按 Esc 关闭再打开后仍保留', async ({ page, request }) => {
  const { task } = await setupSession(request);
  await page.goto('/#board');
  const card = page.locator(`.card[data-id="${task.id}"]`);
  await card.click();
  await page.click('[data-dr-tab="agents"]');
  await page.fill('#drInput', '未发送的调试说明草稿');
  await page.keyboard.press('Escape');
  await expect(page.locator('#drawer')).not.toHaveClass(/on/);

  await card.click();
  await page.click('[data-dr-tab="agents"]');
  await expect(page.locator('#drInput')).toHaveValue('未发送的调试说明草稿');
});

test('会话接口返回 503 时明确提示加载失败并支持重试恢复', async ({ page, request }) => {
  const { task } = await setupSession(request);
  let failSessions = true;
  await page.route(`**/api/tasks/${task.id}/sessions`, route => {
    if (failSessions) return route.fulfill({ status: 503, json: { error: '会话服务暂时过载' } });
    return route.continue();
  });

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await expect(page.locator('#drOverview')).toContainText('会话状态加载失败');
  await page.click('[data-dr-tab="agents"]');
  await expect(page.locator('#drAgents')).toContainText('会话列表加载失败');
  await expect(page.locator('#drAgents')).not.toContainText('还没有 Agent 会话');
  await expect(page.locator('#agentQuickGo')).toBeDisabled();

  failSessions = false;
  await page.locator('#drAgents [data-agent-reload]').click();
  await expect(page.locator('#drAgents')).toContainText('OpenCode · 开发');
  await expect(page.locator('#agentQuickGo')).toBeEnabled();
});

test('审阅接口延迟 2.5 秒时任务正文仍先行显示', async ({ page, request }) => {
  const project = `E2E-slow-review-${Date.now().toString(36)}`;
  await request.post('/api/projects', { data: { name: project } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project, title: '慢审阅首屏测试', text: '这是应该立即呈现的原始需求正文' }
  })).json();
  await page.route(`**/api/tasks/${task.id}/reviews*`, async route => {
    await new Promise(resolve => setTimeout(resolve, 2500));
    await route.continue();
  });

  await page.goto('/#board');
  const start = Date.now();
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await expect(page.locator('#drTitle')).toHaveText('慢审阅首屏测试', { timeout: 1500 });
  await expect(page.locator('#drOverview')).toContainText('这是应该立即呈现的原始需求正文', { timeout: 1500 });
  expect(Date.now() - start).toBeLessThan(1800);
});
