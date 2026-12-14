// 1B 需求查证：抽屉里三组结果必须分开显示，事实带出处。
// 查证结果直接写隔离库，不让 E2E 依赖真实模型或只读分析。
import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { requirementHash, authorizationSnapshot } from '../../task-inbox/verification.mjs';
import { sourceVersionHash } from '../../task-inbox/readonly-workspace.mjs';

const RUN = Date.now().toString(36).slice(-5);
const title = (s) => `E2E-${RUN}-${s}`;
const DB = path.join(os.tmpdir(), 'cabinet-e2e', 'tasks.db');

function insertVerification(taskId, findings, state = 'done') {
  const db = new DatabaseSync(DB);
  const id = 'ver_e2e_' + RUN + '_' + Math.random().toString(36).slice(2, 6);
  try {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO verifications
      (id, task_id, requirement_hash, state, findings, raw_text, error, model,
       session_id, events_file, snapshot_meta, created_at, started_at, finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, taskId, 'hash-' + taskId, state,
      JSON.stringify(findings), '{"raw":true}', '', 'fake/model',
      'ses_e2e_verify', 'verifications/x/events.jsonl',
      JSON.stringify({ repos: [{ name: '.', head_short: 'abc1234' }] }),
      now, now, now
    );
  } finally {
    db.close();
  }
  return id;
}

function setTaskBlocked(taskId, blocked = true) {
  const db = new DatabaseSync(DB);
  try {
    db.prepare('UPDATE tasks SET verify_blocked = ? WHERE id = ?').run(blocked ? 1 : 0, taskId);
  } finally {
    db.close();
  }
}

test('查证结果：三组分开显示且事实带出处', async ({ page, request }) => {
  const name = title('p-verify');
  const projectRes = await request.post('/api/projects', {
    data: { name, dirs: [{ path: process.cwd(), primary: true }] }
  });
  expect(projectRes.ok()).toBeTruthy();
  const project = await projectRes.json();
  const authRes = await request.patch('/api/projects/' + project.id, {
    data: { verify_enabled: true, verify_dirs: [process.cwd()], verify_model: 'fake/model' }
  });
  expect(authRes.ok()).toBeTruthy();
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

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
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

test('未决取舍：用户决定才改开工状态', async ({ page, request }) => {
  const name = title('p-verify-decision');
  const projectRes = await request.post('/api/projects', {
    data: { name, dirs: [{ path: process.cwd(), primary: true }] }
  });
  const project = await projectRes.json();
  await request.patch('/api/projects/' + project.id, {
    data: { verify_enabled: true, verify_dirs: [process.cwd()], verify_model: 'fake/model' }
  });
  const res = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('待决策'), category: '开发' }
  });
  const task = await res.json();
  const vid = insertVerification(task.id, {
    facts: [], suggestions: [],
    questions: [{ question: 'A 还是 B？', options: ['A', 'B'], impact: '时效不同' }],
    unverified: []
  });
  // 决定接口要求结果仍对应当前需求/工作区/授权；E2E 直接写库时要补齐这些 hash。
  const projectsNow = await (await request.get('/api/projects')).json();
  const projectNow = (projectsNow.projects || []).find((p) => p.id === project.id);
  const taskNow = (await (await request.get('/api/tasks/' + task.id)).json()).task;
  const auth = authorizationSnapshot(projectNow);
  const db = new DatabaseSync(DB);
  try {
    db.prepare(`UPDATE verifications SET requirement_hash = ?, authorization_hash = ?,
      source_hash = ? WHERE id = ?`).run(
      requirementHash(taskNow, projectNow, {
        filesDir: path.join(os.tmpdir(), 'cabinet-e2e', 'files'),
        imagesDir: path.join(os.tmpdir(), 'cabinet-e2e', 'images')
      }),
      auth.hash, sourceVersionHash(auth.dirs), vid
    );
  } finally { db.close(); }
  setTaskBlocked(task.id, true);

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="verify"]');
  await sect.locator('.sect-h').click();
  await expect(sect).toContainText('这些业务取舍未决');
  await sect.locator('[data-verify-decision="blocked"]').click();

  await expect.poll(async () => {
    const r = await request.get('/api/tasks/' + task.id);
    return (await r.json()).task.dev_ready;
  }).toBe(false);
  const v = await (await request.get('/api/tasks/' + task.id)).json();
  expect(v.task.dev_ready_source).toBe('user');
  expect(v.verification.user_decision).toBe('blocked');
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

  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="verify"]');
  await expect(sect).toContainText('查证中…');
  await expect(sect).not.toContainText('仓库已回答');
});


test('项目未授权：不显示查仓库按钮，提示去项目设置', async ({ page, request }) => {
  const name = title('p-verify-off');
  const projectRes = await request.post('/api/projects', {
    data: { name, dirs: [{ path: process.cwd(), primary: true }] }
  });
  const project = await projectRes.json();
  const res = await request.post('/api/tasks', {
    data: { classify: false, project: name, title: title('未授权查证'), category: '开发' }
  });
  const task = await res.json();
  await page.goto('/#board');
  await page.locator(`.card[data-id="${task.id}"]`).click();
  await page.locator('[data-dr-tab="materials"]').click();
  const sect = page.locator('.sect[data-k="verify"]');
  await expect(sect).toContainText('项目还没有开启查证授权');
  await expect(sect.locator('[data-verify]')).toHaveCount(0);
});
