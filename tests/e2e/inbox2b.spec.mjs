import { devDir, test } from './dev-workspace.mjs';
// 2B：全局待决定聚合、独立加载与任务接管/恢复。
import { expect } from '@playwright/test';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

async function addTask(request, name, label) {
  await request.post('/api/projects', { data: { name } });
  return (await (await request.post('/api/tasks', {
    data: { classify: false, project: name, title: label, category: '开发' }
  })).json());
}

async function addDecision(request, taskId, question = '全局问题：A 还是 B？') {
  return (await (await request.post('/api/tasks/' + taskId + '/decisions', {
    data: {
      question,
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
    }
  })).json()).decision;
}

test('全局待决定聚合，任务可暂停/恢复', async ({ page, request }) => {
  const name = title('p-inbox2b');
  const task = await addTask(request, name, title('2B 待决定'));
  await request.post('/api/tasks/' + task.id + '/context', {
    data: { body: '目标：验证全局待决定', expectedVersion: 0 }
  });
  const session = (await (await request.post('/api/tasks/' + task.id + '/sessions', {
    data: { role: 'dev', agent: 'opencode', working_directory: devDir }
  })).json()).session;
  await request.post('/api/tasks/' + task.id + '/decisions', {
    data: {
      question: '全局问题：A 还是 B？',
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
      targetSessionId: session.id
    }
  });

  await request.post('/api/sessions/' + session.id + '/turns', { data: { text: 'slow 在途工作' } });

  await page.goto('/');
  await page.click('#navDecisions');
  const dlg = page.locator('#decDlg');
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText('汇总所有任务中待确认的决策与审理事项，点击任意一条跳转处理。');
  await expect(dlg).toContainText('全局问题：A 还是 B？');
  await dlg.getByRole('button', { name: /全局问题：A 还是 B/ }).click();
  await expect(page.locator('#drawer')).toHaveClass(/on/);

  await expect(page.locator('.sect[data-k="decisions"] .dec-q')).toBeVisible();
  await page.getByLabel('更多操作').click();
  await page.getByRole('button', { name: '运行与接管' }).click();
  const runtime = page.locator('.sect[data-k="runtime"]');
  await expect(runtime).toContainText('仍在执行');
  await runtime.locator('[data-runtime="paused"]').click();
  await expect.poll(async () => {
    const r = await request.get('/api/tasks/' + task.id);
    return (await r.json()).task.runtime_state;
  }).toBe('paused');
  await page.locator('.sect[data-k="runtime"] [data-runtime="active"]').click();
  await expect.poll(async () => {
    const r = await request.get('/api/tasks/' + task.id);
    return (await r.json()).task.runtime_state;
  }).toBe('active');
});

test('全局待决定：决策失败不拖累审理，数量显示未知而不是 0', async ({ page, request }) => {
  const name = title('p-inbox2b-split');
  const task = await addTask(request, name, title('2B 审理独立'));
  await request.post('/api/tasks/' + task.id + '/context', {
    data: { body: '目标：验证决策与审理独立加载', expectedVersion: 0 }
  });
  await addDecision(request, task.id, '全局决策问题：A 还是 B？');
  const policy = await request.post('/api/tasks/' + task.id + '/review-policies', {
    data: { acceptanceItems: ['页面可用'], requireDiff: false, requireTest: false, autoClose: false }
  });
  expect(policy.ok()).toBeTruthy();
  const started = await request.post('/api/tasks/' + task.id + '/review/start', { data: {} });
  expect(started.ok()).toBeTruthy();
  expect(['waiting_decision', 'blocked']).toContain((await started.json()).review.status);

  await page.route('**/api/decisions/open', route => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: '决策接口故障' })
  }));
  const reviewsReady = page.waitForResponse(r =>
    r.url().includes('/api/reviews/open') && r.status() === 200);
  await page.goto('/');
  await reviewsReady;

  const cnt = page.locator('#cntDecisions');
  await page.click('#navDecisions');
  const dlg = page.locator('#decDlg');
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toContainText('决策加载失败，暂无可显示数据');
  await expect(dlg).toContainText('审理待确认：');
  await expect(dlg).not.toContainText('全局决策问题');
  await expect(cnt).toHaveText('—');

  await page.unroute('**/api/decisions/open');
  await dlg.locator('[data-inbox-retry="decisions"]').click();
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toHaveCount(0);
  await expect(dlg).toContainText('全局决策问题');
  await expect(cnt).toHaveText(/^\d+$/);
});

test('全局待决定：失败保留旧数据、提示过期并可重试', async ({ page, request }) => {
  const name = title('p-inbox2b-stale');
  const task = await addTask(request, name, title('2B 旧数据'));
  await addDecision(request, task.id, '保留旧数据的问题');

  await page.goto('/');
  await page.click('#navDecisions');
  const dlg = page.locator('#decDlg');
  const cnt = page.locator('#cntDecisions');
  await expect(dlg).toContainText('保留旧数据的问题');
  await expect(cnt).toHaveText(/^\d+$/);
  const before = await cnt.textContent();

  await page.route('**/api/decisions/open', route => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: '决策接口故障' })
  }));
  await page.evaluate(() => window.loadDecisionInbox());
  await expect(dlg.locator('[data-inbox-stale="decisions"]'))
    .toContainText('决策加载失败，显示上次数据（可能已过期）');
  await expect(dlg).toContainText('保留旧数据的问题');
  await expect(cnt).toHaveText(before);

  await page.unroute('**/api/decisions/open');
  await dlg.locator('[data-inbox-retry="decisions"]').click();
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toHaveCount(0);
  await expect(cnt).toHaveText(before);
});

test('全局待决定：轮询同步新增与处理后的数量', async ({ page, request }) => {
  await page.goto('/');
  const cnt = page.locator('#cntDecisions');
  await expect(cnt).toHaveText(/^\d+$/);
  const before = Number(await cnt.textContent());

  const name = title('p-inbox2b-poll');
  const task = await addTask(request, name, title('2B 轮询'));
  const decision = await addDecision(request, task.id, '轮询新增的问题');
  await expect(cnt).toHaveText(String(before + 1), { timeout: 12000 });

  await request.post('/api/decisions/' + decision.id + '/resolve', { data: { optionId: 'a' } });
  await expect(cnt).toHaveText(String(before), { timeout: 12000 });
});
