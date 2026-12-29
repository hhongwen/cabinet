import { test, expect } from '@playwright/test';
import {
  apiGet, expectTexts, insertArtifact, openCard, openMoreAction, RUN, seedTask, title
} from './helpers.mjs';

test('证据与当前共识：可回查且版本追加', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-evidence', { title: title('证据展示') });
  insertArtifact(task.id, {
    id: `art_e2e_${RUN}`, rel: `sessions/e2e-evidence-${RUN}.jsonl`,
    content: '{"type":"text","text":"ok"}\n', kind: 'events', sourceKind: 'turn',
    sourceId: 'turn_e2e', mediaType: 'application/x-ndjson', checkState: 'unchecked'
  });

  await openCard(page, task.id);
  const materialsTab = page.locator('[data-dr-tab="materials"]');
  await expect(materialsTab).toHaveText('资料与验收');
  await materialsTab.click();
  const headings = page.locator('#drSections').getByRole('heading');
  await expect(headings).toHaveText(['需求与资料', '查证与产出', '决策与审理', '运行、设置与关系']);
  const art = page.locator('.sect[data-k="artifacts"]');
  await expect(art).toBeVisible();
  await expect(art).toContainText(`evidence-${RUN}`);

  const ctx = page.locator('.sect[data-k="context"]');
  await ctx.locator('.sect-h').click();
  await ctx.locator('.ctx-body').fill('目标：验证共识保存');
  await ctx.locator('[data-context-save]').click();
  await expect(ctx).toContainText('v1');
  expect((await apiGet(request, `/api/tasks/${task.id}/context`)).context).toMatchObject({ version: 1, body: '目标：验证共识保存' });

  const mat = page.locator('.sect[data-k="materials"]');
  await expect(mat).toBeVisible();
  await expect(mat.locator('xpath=following-sibling::*[1]')).toHaveText('决策与审理');
  await expect(mat.locator('.sect-toggle')).toHaveAttribute('aria-expanded', 'false');
  await openMoreAction(page, '角色材料预览');
  await expect(page.locator('#drTabBody')).toHaveAttribute('data-tab', 'materials');
  await expect(page.locator('#drBack')).toBeHidden();
  await expect(headings).toHaveCount(4);
  await expect(mat.locator('.sect-toggle')).toBeFocused();
  await expect(mat.locator('.sect-b')).toBeVisible();
  await expect(mat.locator('.ver-status')).toHaveText('按角色汇总目标、共识、查证与证据材料；仅生成预览，不会发送给 Agent。');
  await mat.locator('[data-material-preview]').click();
  await expectTexts(mat, ['hash', '开发职责']);
});

test('交付证据区分隔离快照、真实提交与未知测试状态，阶段不推断完成', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(() => ({
    snapshot: drDeliveryRealityBar({ recovered: { testsOk: false, repos: [{ snapshot_artifact: true }] } }, [], 0, 0),
    commit: drDeliveryRealityBar({ recovered: { testsOk: true, repos: [{ workspace: 'a' }] } }, [{ file: 'a' }], 1, 0),
    stale: drDeliveryRealityBar({ recovered: { testsOk: true, repos: [{}] }, version_stale: true }, [], 0, 0),
    steps: drFlowChecklist({ stage: 'reviewing' })
  }));
  expect(result.snapshot).toContain('隔离快照（原仓未提交）');
  expect(result.snapshot).toContain('尚未核实');
  expect(result.snapshot).not.toContain('已核对实际提交');
  expect(result.commit).toContain('已核对实际提交');
  expect(result.stale).toContain('待重新核对');
  expect(result.steps).not.toContain('is-done');
  expect(result.steps).toContain('待核对');
});
