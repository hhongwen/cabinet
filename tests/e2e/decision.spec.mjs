// 1C-2：决策卡确认后生成固定交接，并回到原 Session。
import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

test('决策卡：选择选项并确认续办', async ({ page, request }) => {
  const name = title('p-decision');
  await request.post('/api/projects', { data: { name } });
  const taskRes = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('决策展示'), category: '开发' }
  });
  const task = await taskRes.json();
  const sessionRes = await request.post('/api/tasks/' + task.id + '/sessions', {
    data: { role: 'dev', agent: 'opencode', working_directory: process.cwd() }
  });
  const session = (await sessionRes.json()).session;
  const decRes = await request.post('/api/tasks/' + task.id + '/decisions', {
    data: {
      question: '选 A 还是 B？',
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
      targetSessionId: session.id
    }
  });
  const decision = (await decRes.json()).decision;

  await page.goto('/');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="decisions"]');
  await expect(sect).toContainText('选 A 还是 B');
  await sect.locator('.sect-h').click();
  const choice = sect.locator('.sel-btn');
  await choice.click();
  await sect.getByRole('option', { name:'B', exact:true }).click();
  await expect(choice).toHaveText('B');
  await choice.click();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Escape');
  await expect(choice).toBeFocused();
  await expect(choice).toHaveText('B');
  await choice.click();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(choice).toHaveText('A');
  await choice.click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(choice).toHaveText('B');
  await sect.locator('[data-decision-resolve]').click();
  await expect(sect).toContainText('已确认');
  await expect(sect).toContainText('已选 B');
  const got = await (await request.get('/api/decisions/' + decision.id)).json();
  expect(got.decision.status).toBe('resolved');
  expect(got.decision.handoff_id).toBeTruthy();
  await expect.poll(async () => {
    const r = await (await request.get('/api/tasks/' + task.id + '/handoffs')).json();
    return (r.handoffs || []).find((h) => h.id === got.decision.handoff_id)?.status;
  }).toBe('delivered');
});


test('决策卡：刷新后仍显示续办状态并可重试', async ({ page, request }) => {
  const name = title('p-decision-retry');
  await request.post('/api/projects', { data: { name } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('续办重试'), category: '开发' }
  })).json();
  const session = (await (await request.post('/api/tasks/' + task.id + '/sessions', {
    data: { role: 'dev', agent: 'opencode', working_directory: process.cwd() }
  })).json()).session;
  const decision = (await (await request.post('/api/tasks/' + task.id + '/decisions', {
    data: {
      question: '是否继续？',
      options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }],
      targetSessionId: session.id
    }
  })).json()).decision;
  await request.post('/api/decisions/' + decision.id + '/resolve', {
    data: { optionId: 'yes', targetSessionId: session.id }
  });
  let got = await (await request.get('/api/decisions/' + decision.id)).json();
  const handoffId = got.decision.handoff_id;
  expect(handoffId).toBeTruthy();
  await expect.poll(async () => {
    const r = await (await request.get('/api/tasks/' + task.id + '/handoffs')).json();
    return (r.handoffs || []).find((h) => h.id === handoffId)?.status;
  }).toBe('delivered');

  // 模拟一次「确认了但发送失败，且确认未创建 Turn」；刷新后仍应能重试。
  const db = new DatabaseSync(path.join(os.tmpdir(), 'cabinet-e2e', 'tasks.db'));
  try {
    db.prepare(`UPDATE handoffs SET status='failed', turn_id=NULL, delivered_at=NULL,
      receipt='', error='接收 Agent 暂不可用' WHERE id=?`).run(handoffId);
  } finally { db.close(); }

  await page.goto('/');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="decisions"]');
  await sect.locator('.sect-h').click();
  await expect(sect).toContainText('已确认');
  await expect(sect).toContainText('发送失败，可重试');
  await sect.locator('[data-decision-retry]').click();

  await expect.poll(async () => {
    const r = await (await request.get('/api/tasks/' + task.id + '/handoffs')).json();
    return (r.handoffs || []).find((h) => h.id === handoffId)?.status;
  }).toBe('delivered');
  got = await (await request.get('/api/decisions/' + decision.id)).json();
  expect(got.decision.status).toBe('resolved');
  expect(got.decision.handoff_id).toBe(handoffId);
});
