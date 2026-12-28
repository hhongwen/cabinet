// 1B-1：抽屉显示证据和版本化共识；保存共识走 CAS。
import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;
const DATA = path.join(os.tmpdir(), 'cabinet-e2e');

test('证据与当前共识：可回查且版本追加', async ({ page, request }) => {
  const name = title('p-evidence');
  await request.post('/api/projects', { data: { name } });
  const res = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('证据展示') }
  });
  const task = await res.json();

  const db = new DatabaseSync(path.join(DATA, 'tasks.db'));
  try {
    const rel = 'sessions/e2e-evidence-' + RUN + '.jsonl';
    const abs = path.join(DATA, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '{"type":"text","text":"ok"}\n', 'utf8');
    const buf = fs.readFileSync(abs);
    db.prepare(`INSERT INTO artifacts
      (id, task_id, source_kind, source_id, kind, path, sha256, bytes, media_type,
       check_state, check_note, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'art_e2e_' + RUN, task.id, 'turn', 'turn_e2e', 'events', rel,
      crypto.createHash('sha256').update(buf).digest('hex'), buf.length,
      'application/x-ndjson', 'unchecked', '', new Date().toISOString()
    );
  } finally {
    db.close();
  }

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const materialsTab = page.locator('[data-dr-tab="materials"]');
  await expect(materialsTab).toHaveText('资料与验收');
  await materialsTab.click();
  const headings = page.locator('#drSections').getByRole('heading');
  await expect(headings).toHaveText(['需求与资料', '查证与产出', '决策与审理', '运行、设置与关系']);
  const art = page.locator('.sect[data-k="artifacts"]');
  await expect(art).toBeVisible();
  await expect(art).toContainText('evidence-' + RUN);

  const ctx = page.locator('.sect[data-k="context"]');
  await ctx.locator('.sect-h').click();
  await ctx.locator('.ctx-body').fill('目标：验证共识保存');
  await ctx.locator('[data-context-save]').click();
  await expect(page.locator('.sect[data-k="context"]')).toContainText('v1');

  const got = await (await request.get('/api/tasks/' + task.id + '/context')).json();
  expect(got.context.version).toBe(1);
  expect(got.context.body).toBe('目标：验证共识保存');

  // 原页签归在「查证与产出」末尾并默认折叠，「更多操作」可直接展开。
  const mat = page.locator('.sect[data-k="materials"]');
  await expect(mat).toBeVisible();
  await expect(mat.locator('xpath=following-sibling::*[1]')).toHaveText('决策与审理');
  await expect(mat.locator('.sect-toggle')).toHaveAttribute('aria-expanded', 'false');
  await page.getByLabel('更多操作').click();
  await page.locator('#drMore').getByRole('button', { name: '角色材料预览', exact: true }).click();
  await expect(page.locator('#drTabBody')).toHaveAttribute('data-tab', 'materials');
  await expect(page.locator('#drBack')).toBeHidden();
  await expect(headings).toHaveCount(4);
  await expect(mat.locator('.sect-toggle')).toBeFocused();
  await expect(mat.locator('.sect-b')).toBeVisible();
  await expect(mat.locator('.ver-status')).toHaveText('按角色汇总目标、共识、查证与证据材料；仅生成预览，不会发送给 Agent。');
  await mat.locator('[data-material-preview]').click();
  await expect(page.locator('.sect[data-k="materials"]')).toContainText('hash');
  await expect(page.locator('.sect[data-k="materials"]')).toContainText('开发职责');
});

test('交付证据区分隔离快照、真实提交与未知测试状态，阶段不推断完成', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(() => ({
    snapshot: drDeliveryRealityBar({ recovered:{ testsOk:false, repos:[{snapshot_artifact:true}] } }, [], 0, 0),
    commit: drDeliveryRealityBar({ recovered:{ testsOk:true, repos:[{workspace:'a'}] } }, [{file:'a'}], 1, 0),
    stale: drDeliveryRealityBar({ recovered:{ testsOk:true, repos:[{}] }, version_stale:true }, [], 0, 0),
    steps: drFlowChecklist({stage:'reviewing'})
  }));
  expect(result.snapshot).toContain('隔离快照（原仓未提交）');
  expect(result.snapshot).toContain('尚未核实');
  expect(result.snapshot).not.toContain('已核对实际提交');
  expect(result.commit).toContain('已核对实际提交');
  expect(result.stale).toContain('待重新核对');
  expect(result.steps).not.toContain('is-done');
  expect(result.steps).toContain('待核对');
});
