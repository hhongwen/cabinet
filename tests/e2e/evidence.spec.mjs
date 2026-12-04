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

  await page.goto('/');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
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

  // 1B-2：角色材料预览只生成固定内容，不发送。
  const mat = page.locator('.sect[data-k="materials"]');
  await expect(mat).toBeVisible();
  await mat.locator('[data-material-preview]').click();
  await expect(page.locator('.sect[data-k="materials"]')).toContainText('hash');
  await expect(page.locator('.sect[data-k="materials"]')).toContainText('开发职责');
});
