// 1B 需求查证：抽屉里三组结果必须分开显示，事实带出处。
// 查证结果直接写隔离库，不让 E2E 依赖真实模型或只读分析。
import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;
const DB = path.join(os.tmpdir(), 'cabinet-e2e', 'tasks.db');

function insertVerification(taskId, findings, state = 'done') {
  const db = new DatabaseSync(DB);
  try {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO verifications
      (id, task_id, requirement_hash, state, findings, raw_text, error, model,
       session_id, events_file, snapshot_meta, created_at, started_at, finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'ver_e2e_' + RUN + '_' + Math.random().toString(36).slice(2, 6),
      taskId, 'hash-' + taskId, state,
      JSON.stringify(findings), '{"raw":true}', '', 'fake/model',
      'ses_e2e_verify', 'verifications/x/events.jsonl',
      JSON.stringify({ repos: [{ name: '.', head_short: 'abc1234' }] }),
      now, now, now
    );
  } finally {
    db.close();
  }
}

test('查证结果：三组分开显示且事实带出处', async ({ page, request }) => {
  const name = title('p-verify');
  await request.post('/api/projects', { data: { name } });
  const res = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('查证展示'), category: '开发' }
  });
  expect(res.ok()).toBeTruthy();
  const task = await res.json();

  insertVerification(task.id, {
    facts: [{
      claim: '巡检由计划任务每 10 分钟触发',
      path: 'scripts/install-prod-monitor.ps1',
      line: 17,
      quote: 'RepetitionInterval 10'
    }],
    suggestions: [{ text: '在投递层加静默窗口', basis: 'monitor.py:499' }],
    questions: [{
      question: '0–9 点是减少扫描还是延迟投递？',
      options: ['减少扫描', '延迟投递'],
      impact: '前者影响发现时效'
    }],
    unverified: ['生产 monitor.json 未核实']
  });

  await page.goto('/');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const sect = page.locator('.sect[data-k="verify"]');
  await expect(sect).toBeVisible();
  await sect.locator('.sect-h').click();

  await expect(sect).toContainText('仓库已回答');
  await expect(sect).toContainText('巡检由计划任务每 10 分钟触发');
  await expect(sect).toContainText('scripts/install-prod-monitor.ps1:17');
  await expect(sect).toContainText('建议方案（未确认）');
  await expect(sect).toContainText('仍需确认');
  await expect(sect).toContainText('延迟投递');
  await expect(sect).toContainText('运行环境未核实');
  await expect(sect).toContainText('ses_e2e_verify');
  await expect(sect.locator('[data-verify]')).toBeVisible();
});

test('查证中：只显示进行态，不杜撰结果', async ({ page, request }) => {
  const name = title('p-verify-running');
  await request.post('/api/projects', { data: { name } });
  const res = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('查证进行中'), category: '开发' }
  });
  const task = await res.json();
  insertVerification(task.id, {
    facts: [], suggestions: [], questions: [], unverified: []
  }, 'running');

  await page.goto('/');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  const sect = page.locator('.sect[data-k="verify"]');
  await expect(sect).toContainText('查证中…');
  await expect(sect).not.toContainText('仓库已回答');
});
