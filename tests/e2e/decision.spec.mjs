import { devDir, test } from './dev-workspace.mjs';
import { expect } from '@playwright/test';
import {
  addDecision, addSession, apiGet, apiPatch, apiPost, expectTexts, openCard, seedTask, title, withE2EDb
} from './helpers.mjs';

async function seed(request, name, decision, { withSession = true, bindSession = true } = {}) {
  const { task } = await seedTask(request, name, { category: '开发' });
  const session = withSession
    ? await addSession(request, task.id, { role: 'dev', agent: 'opencode', working_directory: devDir })
    : null;
  const dec = await addDecision(request, task.id, {
    ...(bindSession && session ? { targetSessionId: session.id } : {}),
    ...decision
  });
  return { task, session, decision: dec };
}

const openDecisions = (page, taskId) => openCard(page, taskId, { tab: 'materials', sect: 'decisions', toggleSect: true });

async function pollHandoffDelivered(request, taskId, handoffId) {
  await expect.poll(async () => {
    const { handoffs = [] } = await apiGet(request, `/api/tasks/${taskId}/handoffs`);
    return handoffs.find((h) => h.id === handoffId)?.status;
  }).toBe('delivered');
  return (await apiGet(request, `/api/tasks/${taskId}/handoffs`)).handoffs.find((h) => h.id === handoffId);
}

test('决策卡：平铺选项不默认选中，主动选择后确认并续办', async ({ page, request }) => {
  const { task, decision } = await seed(request, 'p-decision', {
    question: '选 A 还是 B？',
    options: [{ id: 'a', label: 'A', impact: '上线快' }, { id: 'b', label: 'B', impact: '更稳妥' }]
  });
  const sect = await openDecisions(page, task.id);
  await expectTexts(sect, ['决策', '选 A 还是 B', '影响 · 上线快', '影响 · 更稳妥']);

  const choices = sect.locator('.dec-choice');
  const radios = sect.locator('.dec-choice input[type=radio]');
  const resolve = sect.locator('[data-decision-resolve]');
  await expect(choices).toHaveCount(3);
  for (let i = 0; i < 3; i++) await expect(radios.nth(i)).not.toBeChecked();
  await expect(resolve).toBeDisabled();
  await expect(resolve).toHaveText(/确认并投递给 OpenCode · 开发/);

  await choices.filter({ hasText: '更稳妥' }).click();
  await expect(radios.nth(1)).toBeChecked();
  await expect(resolve).toBeEnabled();
  await expect(resolve).toHaveClass(/primary/);

  await radios.nth(1).focus();
  await page.keyboard.press('ArrowUp');
  await expect(radios.nth(0)).toBeChecked();
  await expect(resolve).toBeEnabled();
  await page.keyboard.press('ArrowDown');
  await expect(radios.nth(1)).toBeChecked();

  await page.evaluate(() => window.drLoad());
  await expect(radios.nth(1)).toBeChecked();
  await expect(resolve).toBeEnabled();

  await resolve.click();
  await expectTexts(sect, ['已确认', '已选 B']);
  const { decision: got } = await apiGet(request, `/api/decisions/${decision.id}`);
  expect(got).toMatchObject({ status: 'resolved', selected_option_id: 'b' });
  expect(got.handoff_id).toBeTruthy();
  await pollHandoffDelivered(request, task.id, got.handoff_id);
});

test('决策卡：未绑会话时按钮说明去向，投递给已选会话', async ({ page, request }) => {
  const { task, session, decision } = await seed(request, 'p-decision-dest', {
    question: '这次投给谁？',
    options: [
      { id: 'a', label: 'A', impact: '快' },
      { id: 'b', label: 'B', impact: '稳' },
      { id: 'c', label: 'C', impact: '折中' }
    ]
  }, { bindSession: false });

  const sect = await openDecisions(page, task.id);
  const resolve = sect.locator('[data-decision-resolve]');
  await expect(sect.locator('.dec-choice')).toHaveCount(4);
  await expect(resolve).toBeDisabled();
  await expect(resolve).toHaveText('确认并写入需求共识');

  await sect.locator('.dec-row').filter({ hasText: '这次投给谁？' }).locator('.sel-btn').click();
  await sect.getByRole('option', { name: /投递给 · OpenCode · 开发/ }).click();
  await expect(resolve).toHaveText(/确认并投递给 OpenCode · 开发/);
  await sect.locator('.dec-choice').filter({ hasText: '折中' }).click();
  await expect(resolve).toBeEnabled();
  await resolve.click();
  await expectTexts(sect, ['已确认', '已选 C']);

  const { decision: got } = await apiGet(request, `/api/decisions/${decision.id}`);
  expect(got).toMatchObject({ status: 'resolved', selected_option_id: 'c' });
  expect(got.handoff_id).toBeTruthy();
  const handoff = await pollHandoffDelivered(request, task.id, got.handoff_id);
  expect(handoff.target_session_id).toBe(session.id);
});

test('决策卡：刷新后仍显示续办状态并可重试', async ({ page, request }) => {
  const { task, session, decision } = await seed(request, 'p-decision-retry', {
    question: '是否继续？',
    options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }]
  });
  await apiPost(request, `/api/decisions/${decision.id}/resolve`, { optionId: 'yes', targetSessionId: session.id });
  const handoffId = (await apiGet(request, `/api/decisions/${decision.id}`)).decision.handoff_id;
  expect(handoffId).toBeTruthy();
  await pollHandoffDelivered(request, task.id, handoffId);

  withE2EDb((db) => {
    db.prepare(`UPDATE handoffs SET status='failed', turn_id=NULL, delivered_at=NULL,
      receipt='', error='接收 Agent 暂不可用' WHERE id=?`).run(handoffId);
  });

  const sect = await openDecisions(page, task.id);
  await expectTexts(sect, ['已确认', '发送失败，可重试']);
  await sect.locator('[data-decision-retry]').click();
  await pollHandoffDelivered(request, task.id, handoffId);
  const { decision: got } = await apiGet(request, `/api/decisions/${decision.id}`);
  expect(got).toMatchObject({ status: 'resolved', handoff_id: handoffId });
});

test('决策卡：任务完成后禁止继续续办', async ({ page, request }) => {
  const { task, decision } = await seed(request, 'p-decision-done', {
    question: '完成后还能继续吗？',
    options: [{ id: 'a', label: '能' }, { id: 'b', label: '不能' }]
  });
  await apiPatch(request, `/api/tasks/${task.id}`, { status: 'done' });
  const sect = await openDecisions(page, task.id);
  await expect(sect).toContainText('已取消');
  await expect(sect.locator('[data-decision-resolve]')).toHaveCount(0);
  await apiPost(request, `/api/decisions/${decision.id}/resolve`, { optionId: 'a' }, 409);
  const { decision: got } = await apiGet(request, `/api/decisions/${decision.id}`);
  expect(got.status).toBe('cancelled');
  expect(got.handoff_id).toBeFalsy();
});

test('决策卡：支持选其他自行填写与预设项补充说明', async ({ page, request }) => {
  const { task, decision } = await seed(request, 'p-decision-custom', {
    question: '所有选项都不适用怎么办？',
    options: [{ id: 'a', label: '方案甲' }, { id: 'b', label: '方案乙' }]
  }, { withSession: false });
  const sect = await openDecisions(page, task.id);
  const resolve = sect.locator('[data-decision-resolve]');
  await sect.locator('.dec-choice').filter({ hasText: '其他（自行说明）' }).click();
  await expect(resolve).toBeDisabled();
  await sect.locator('[data-decision-note]').fill('改为走财务确认的新折算口径');
  await expect(resolve).toBeEnabled();
  await resolve.click();
  await expectTexts(sect, ['已确认', '已选 其他（自行说明）', '说明：改为走财务确认的新折算口径']);
  const { decision: got } = await apiGet(request, `/api/decisions/${decision.id}`);
  expect(got).toMatchObject({ selected_option_id: '__custom__', decision_note: '改为走财务确认的新折算口径' });
});
