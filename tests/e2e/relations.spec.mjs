import { test, expect } from '@playwright/test';
import {
  addTask, allTasks, apiGet, apiPost, cardOf, dragCardTo, newProject, openMoreAction, title
} from './helpers.mjs';

test('合并：产物带【合】，原卡变只读历史', async ({ page, request }) => {
  const project = await newProject(request, title('p-merge'));
  const a = await addTask(request, project, { title: title('合并A') });
  const b = await addTask(request, project, { title: title('合并B') });
  const { task: merged } = await apiPost(request, '/api/tasks/merge', {
    targetIds: [a.id, b.id], title: title('合并结果')
  });

  await page.goto('/#board');
  const card = cardOf(page, merged.id);
  await expect(card).toBeVisible();
  await expect(card.locator('.tag.rel.merge')).toHaveCount(1);
  const linksA = await apiGet(request, `/api/tasks/${a.id}/links`);
  expect(linksA.asTo.some((l) => l.kind === 'merge_parent' && l.from_id === merged.id && l.to_id === a.id)).toBeTruthy();

  await card.click();
  await openMoreAction(page, '关系与管理');
  const relations = page.locator('.sect[data-k="rel"]');
  await relations.locator('.sect-toggle').click();
  await relations.locator(`[data-goto="${a.id}"]`).click();
  await expect(page.locator('#drOverview')).toContainText('已合并 · 只读');
  await expect(page.locator('#drLock')).toContainText('只读');
  const fields = page.locator('#drMeta #drFields');
  for (const name of [/优先级/, /所属项目/, /任务状态/]) {
    await expect(fields.getByRole('button', { name })).toBeDisabled();
  }
  await openMoreAction(page, '关系与管理');
  await expect(page.locator('#drDelete')).toBeHidden();
});

test('拆分：原卡带【拆】，子卡进入看板', async ({ page, request }) => {
  const project = await newProject(request, title('p-split'));
  const source = await addTask(request, project, { title: title('待拆') });
  await apiPost(request, `/api/tasks/${source.id}/split`, { parts: [{ title: title('子一') }, { title: title('子二') }] });

  await page.goto('/#board');
  const card = cardOf(page, source.id);
  await expect(card).toBeVisible();
  await expect(card.locator('.tag.rel.split')).toHaveCount(1);
  await expect(page.locator('.card', { hasText: title('子一') })).toBeVisible();
  await expect(page.locator('.card', { hasText: title('子二') })).toBeVisible();
});

test('层级：父卡显示子项进度', async ({ page, request }) => {
  const project = await newProject(request, title('p-parent'));
  const parent = await addTask(request, project, { title: title('父卡') });
  const child = await addTask(request, project, { title: title('子卡') });
  await apiPost(request, `/api/tasks/${child.id}/parent`, { parentId: parent.id });

  await page.goto('/#board');
  const card = cardOf(page, parent.id);
  await expect(card).toBeVisible();
  await expect(card).toContainText(/子项 0\/1|子项 1\/1/);
  expect((await allTasks(request)).find((x) => x.id === child.id).parent_id).toBe(parent.id);
});

test('依赖：没做完前置时拖不进进行中', async ({ page, request }) => {
  const project = await newProject(request, title('p-dep'));
  const first = await addTask(request, project, { title: title('前置') });
  const waiting = await addTask(request, project, { title: title('等前置') });
  await apiPost(request, `/api/tasks/${waiting.id}/depends`, { onTaskId: first.id });

  await page.goto('/#board');
  const card = cardOf(page, waiting.id);
  await expect(card).toBeVisible();
  await expect(card.locator('.tag.rel.dep')).toHaveCount(1);
  await dragCardTo(page, waiting.id, 'doing');
  await page.waitForTimeout(400);
  expect((await allTasks(request)).find((x) => x.id === waiting.id).status).toBe('todo');
  await expect(page.locator('#toast')).toContainText(first.title);
});

test('关系弹窗可筛选第 20 条之后的候选，并保留勾选', async ({ page, request }) => {
  const project = await newProject(request, title('p-rel-search'));
  const otherProject = await newProject(request, title('p-rel-target'));
  const source = await addTask(request, project, { title: title('关系来源'), priority: 'p1' });
  const first = await addTask(request, project, { title: title('目标甲'), priority: 'p4' });
  const second = await addTask(request, otherProject, { title: title('目标乙'), priority: 'p4' });
  for (let i = 0; i < 21; i++) await addTask(request, project, { title: title('其他候选 ' + i), priority: 'p1' });

  await page.goto('/#board');
  await cardOf(page, source.id).click();
  await openMoreAction(page, '关系与管理');
  const relations = page.locator('.sect[data-k="rel"]');
  await relations.locator('.sect-toggle').click();

  for (const action of ['data-merge', 'data-set-parent', 'data-add-dep']) {
    const opener = relations.locator(`[${action}]`);
    await opener.click();
    const dlg = page.locator('.rel-dlg');
    const filter = dlg.getByLabel('按标题或项目名筛选');
    const firstRow = dlg.locator('.rel-pick', { hasText: first.title });
    const secondRow = dlg.locator('.rel-pick', { hasText: second.title });

    await filter.fill(first.title.toUpperCase());
    await expect(dlg.locator('.rel-pick:not([hidden])')).toHaveCount(1);
    await firstRow.click();
    await filter.fill(otherProject);
    await expect(firstRow).toBeHidden();
    await expect(firstRow.locator('input')).toBeChecked();
    await expect(secondRow).toBeVisible();
    await filter.press('Enter');
    await expect(dlg).toBeVisible();

    if (action === 'data-add-dep') {
      await secondRow.click();
      await dlg.getByRole('button', { name: '加上' }).click();
      await expect(dlg).toBeHidden();
      const { asFrom } = await apiGet(request, `/api/tasks/${source.id}/links`);
      expect(asFrom.filter((l) => l.kind === 'depends_on').map((l) => l.to_id).sort()).toEqual([first.id, second.id].sort());
    } else {
      await filter.fill('没有此候选');
      await expect(dlg.getByRole('status')).toHaveText('没有匹配的任务');
      await filter.clear();
      await expect(firstRow).toBeVisible();
      await expect(firstRow.locator('input')).toBeChecked();
      await filter.press('Escape');
      await expect(dlg).toBeHidden();
      await expect(opener).toBeFocused();
    }
  }
});
