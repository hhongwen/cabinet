// 1C-2：决策卡平铺单选、确认后生成固定交接，并回到原 Session。
import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;

async function seed(request, name, decision) {
  await request.post('/api/projects', { data: { name } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: name, title: name, category: '开发' }
  })).json();
  const session = (await (await request.post('/api/tasks/' + task.id + '/sessions', {
    data: { role: 'dev', agent: 'opencode', working_directory: process.cwd() }
  })).json()).session;
  const res = await request.post('/api/tasks/' + task.id + '/decisions', {
    data: { targetSessionId: session.id, ...decision }
  });
  expect(res.ok()).toBeTruthy();
  return { task, session, decision: (await res.json()).decision };
}

async function openDecisions(page, taskId) {
  await page.goto('/#board');
  await page.locator(`.card[data-id="${taskId}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="decisions"]');
  await expect(sect).toContainText('决策');
  await sect.locator('.sect-h').click();
  return sect;
}

test('决策卡：平铺选项不默认选中，主动选择后确认并续办', async ({ page, request }) => {
  const name = title('p-decision');
  const { task, decision } = await seed(request, name, {
    question: '选 A 还是 B？',
    options: [
      { id: 'a', label: 'A', impact: '上线快' },
      { id: 'b', label: 'B', impact: '更稳妥' }
    ]
  });

  const sect = await openDecisions(page, task.id);
  await expect(sect).toContainText('选 A 还是 B');
  await expect(sect).toContainText('影响 · 上线快');
  await expect(sect).toContainText('影响 · 更稳妥');

  const choices = sect.locator('.dec-choice');
  const radios = sect.locator('.dec-choice input[type=radio]');
  const resolve = sect.locator('[data-decision-resolve]');
  await expect(choices).toHaveCount(3);
  await expect(radios.nth(0)).not.toBeChecked();
  await expect(radios.nth(1)).not.toBeChecked();
  await expect(radios.nth(2)).not.toBeChecked();
  await expect(resolve).toBeDisabled();
  await expect(resolve).toHaveText(/确认并投递给 OpenCode · 开发/);

  // 主动选中 B，而不是默认选首项。
  await choices.filter({ hasText: '更稳妥' }).click();
  await expect(radios.nth(1)).toBeChecked();
  await expect(resolve).toBeEnabled();
  await expect(resolve).toHaveClass(/primary/);

  // 原生 radio 的方向键仍然可用，选择变化也要更新草稿。
  await radios.nth(1).focus();
  await page.keyboard.press('ArrowUp');
  await expect(radios.nth(0)).toBeChecked();
  await expect(resolve).toBeEnabled();
  await page.keyboard.press('ArrowDown');
  await expect(radios.nth(1)).toBeChecked();

  // 抽屉重绘后，未提交的选择不能丢。
  await page.evaluate(() => window.drLoad());
  await expect(radios.nth(1)).toBeChecked();
  await expect(resolve).toBeEnabled();

  await resolve.click();
  await expect(sect).toContainText('已确认');
  await expect(sect).toContainText('已选 B');
  const got = await (await request.get('/api/decisions/' + decision.id)).json();
  expect(got.decision.status).toBe('resolved');
  expect(got.decision.selected_option_id).toBe('b');
  expect(got.decision.handoff_id).toBeTruthy();
  await expect.poll(async () => {
    const r = await (await request.get('/api/tasks/' + task.id + '/handoffs')).json();
    return (r.handoffs || []).find((h) => h.id === got.decision.handoff_id)?.status;
  }).toBe('delivered');
});

test('决策卡：未绑会话时按钮说明去向，投递给已选会话', async ({ page, request }) => {
  const name = title('p-decision-dest');
  await request.post('/api/projects', { data: { name } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('决策去向'), category: '开发' }
  })).json();
  const session = (await (await request.post('/api/tasks/' + task.id + '/sessions', {
    data: { role: 'dev', agent: 'opencode', working_directory: process.cwd() }
  })).json()).session;
  const decision = (await (await request.post('/api/tasks/' + task.id + '/decisions', {
    data: {
      question: '这次投给谁？',
      options: [
        { id: 'a', label: 'A', impact: '快' },
        { id: 'b', label: 'B', impact: '稳' },
        { id: 'c', label: 'C', impact: '折中' }
      ]
    }
  })).json()).decision;

  const sect = await openDecisions(page, task.id);
  const resolve = sect.locator('[data-decision-resolve]');
  await expect(sect.locator('.dec-choice')).toHaveCount(4);
  await expect(resolve).toBeDisabled();
  await expect(resolve).toHaveText('确认并写入需求共识');

  // 默认只写共识；切到已有会话后，按钮直接写明投给谁。
  const destBtn = sect.locator('.dec-row').filter({ hasText: '这次投给谁？' }).locator('.sel-btn');
  await destBtn.click();
  await sect.getByRole('option', { name: /投递给 · OpenCode · 开发/ }).click();
  await expect(resolve).toHaveText(/确认并投递给 OpenCode · 开发/);

  await sect.locator('.dec-choice').filter({ hasText: '折中' }).click();
  await expect(resolve).toBeEnabled();
  await resolve.click();
  await expect(sect).toContainText('已确认');
  await expect(sect).toContainText('已选 C');

  const got = await (await request.get('/api/decisions/' + decision.id)).json();
  expect(got.decision.status).toBe('resolved');
  expect(got.decision.selected_option_id).toBe('c');
  expect(got.decision.handoff_id).toBeTruthy();
  await expect.poll(async () => {
    const r = await (await request.get('/api/tasks/' + task.id + '/handoffs')).json();
    return (r.handoffs || []).find((h) => h.id === got.decision.handoff_id)?.status;
  }).toBe('delivered');
  const handoff = (await (await request.get('/api/tasks/' + task.id + '/handoffs')).json())
    .handoffs.find((h) => h.id === got.decision.handoff_id);
  expect(handoff.target_session_id).toBe(session.id);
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

  await page.goto('/#board');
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

test('决策卡：任务完成后禁止继续续办', async ({ page, request }) => {
  const name = title('p-decision-done');
  const { task, decision } = await seed(request, name, {
    question: '完成后还能继续吗？',
    options: [{ id: 'a', label: '能' }, { id: 'b', label: '不能' }]
  });
  const done = await request.patch('/api/tasks/' + task.id, { data: { status: 'done' } });
  expect(done.ok()).toBeTruthy();

  const sect = await openDecisions(page, task.id);
  await expect(sect).toContainText('已取消');
  await expect(sect.locator('[data-decision-resolve]')).toHaveCount(0);
  const retry = await request.post('/api/decisions/'+decision.id+'/resolve',{data:{optionId:'a'}});
  expect(retry.status()).toBe(409);
  const got = await (await request.get('/api/decisions/' + decision.id)).json();
  expect(got.decision.status).toBe('cancelled');
  expect(got.decision.handoff_id).toBeFalsy();
});

test('决策卡：支持选其他自行填写与预设项补充说明', async ({ page, request }) => {
  const name = title('p-decision-custom');
  await request.post('/api/projects', { data: { name } });
  const task = await (await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('自定义决定与补充'), category: '开发' }
  })).json();
  const d1 = (await (await request.post('/api/tasks/' + task.id + '/decisions', {
    data: {
      question: '所有选项都不适用怎么办？',
      options: [{ id: 'a', label: '方案甲' }, { id: 'b', label: '方案乙' }]
    }
  })).json()).decision;

  const sect = await openDecisions(page, task.id);
  const resolve = sect.locator('[data-decision-resolve]');
  const noteInput = sect.locator('[data-decision-note]');
  await sect.locator('.dec-choice').filter({ hasText: '其他（自行说明）' }).click();
  await expect(resolve).toBeDisabled();
  await noteInput.fill('改为走财务确认的新折算口径');
  await expect(resolve).toBeEnabled();
  await resolve.click();

  await expect(sect).toContainText('已确认');
  await expect(sect).toContainText('已选 其他（自行说明）');
  await expect(sect).toContainText('说明：改为走财务确认的新折算口径');

  const got = await (await request.get('/api/decisions/' + d1.id)).json();
  expect(got.decision.selected_option_id).toBe('__custom__');
  expect(got.decision.decision_note).toBe('改为走财务确认的新折算口径');
});
