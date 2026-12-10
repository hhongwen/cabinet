// 2B：全局待决定聚合与任务接管/恢复。
import { test, expect } from '@playwright/test';
import process from 'node:process';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

test('全局待决定聚合，任务可暂停/恢复', async ({ page, request }) => {
  const name = title('p-inbox2b');
  await request.post('/api/projects', { data: { name } });
  const taskRes = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('2B 待决定'), category: '开发' }
  });
  const task = await taskRes.json();
  await request.post('/api/tasks/' + task.id + '/context', {
    data: { body: '目标：验证全局待决定', expectedVersion: 0 }
  });
  const sessRes = await request.post('/api/tasks/' + task.id + '/sessions', {
    data: { role: 'dev', agent: 'opencode', working_directory: process.cwd() }
  });
  const session = (await sessRes.json()).session;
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
