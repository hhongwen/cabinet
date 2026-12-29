import { test, expect } from '@playwright/test';
import path from 'node:path';
import process from 'node:process';
import { requirementHash, authorizationSnapshot } from '../../task-inbox/verification.mjs';
import { sourceVersionHash } from '../../task-inbox/readonly-workspace.mjs';
import {
  apiGet, apiPatch, E2E_DATA, expectTexts, getTask, openCard, RUN, seedTask, title, withE2EDb
} from './helpers.mjs';

function insertVerification(taskId, findings, state = 'done') {
  const id = `ver_e2e_${RUN}_${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  withE2EDb((db) => {
    db.prepare(`INSERT INTO verifications
      (id, task_id, requirement_hash, state, findings, raw_text, error, model,
       session_id, events_file, snapshot_meta, created_at, started_at, finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, taskId, 'hash-' + taskId, state, JSON.stringify(findings), '{"raw":true}', '', 'fake/model',
      'ses_e2e_verify', 'verifications/x/events.jsonl',
      JSON.stringify({ repos: [{ name: '.', head_short: 'abc1234' }] }), now, now, now
    );
  });
  return id;
}

async function seedVerifiedProject(request, name, taskTitle, authorize = true) {
  const { project, task } = await seedTask(
    request, name, { title: title(taskTitle), category: '开发' },
    { dirs: [{ path: process.cwd(), primary: true }] }
  );
  if (authorize) {
    await apiPatch(request, `/api/projects/${project.id}`, {
      verify_enabled: true, verify_dirs: [process.cwd()], verify_model: 'fake/model'
    });
  }
  return { project, task };
}

test('查证结果：三组分开显示且事实带出处', async ({ page, request }) => {
  const { task } = await seedVerifiedProject(request, 'p-verify', '查证展示');
  insertVerification(task.id, {
    facts: [{ claim: '巡检由计划任务每 10 分钟触发', path: 'scripts/install-prod-monitor.ps1', line: 17, quote: 'RepetitionInterval 10' }],
    suggestions: [{ text: '在投递层加静默窗口', basis: 'monitor.py:499' }],
    questions: [{ question: '0–9 点是减少扫描还是延迟投递？', options: ['减少扫描', '延迟投递'], impact: '前者影响发现时效' }],
    unverified: ['生产 monitor.json 未核实']
  });

  const sect = await openCard(page, task.id, { tab: 'materials', sect: 'verify', toggleSect: true });
  await expect(sect).toBeVisible();
  await expectTexts(sect, [
    '仓库已回答', '巡检由计划任务每 10 分钟触发', 'scripts/install-prod-monitor.ps1:17',
    '建议方案（未确认）', '仍需确认', '延迟投递', '运行环境未核实', 'ses_e2e_verify'
  ]);
  await expect(sect.locator('[data-verify]')).toBeVisible();
});

test('未决取舍：用户决定才改开工状态', async ({ page, request }) => {
  const { project, task } = await seedVerifiedProject(request, 'p-verify-decision', '待决策');
  const vid = insertVerification(task.id, {
    facts: [], suggestions: [],
    questions: [{ question: 'A 还是 B？', options: ['A', 'B'], impact: '时效不同' }],
    unverified: []
  });
  const projectNow = ((await apiGet(request, '/api/projects')).projects || []).find((p) => p.id === project.id);
  const taskNow = (await getTask(request, task.id)).task;
  const auth = authorizationSnapshot(projectNow);
  withE2EDb((db) => {
    db.prepare('UPDATE verifications SET requirement_hash=?, authorization_hash=?, source_hash=? WHERE id=?').run(
      requirementHash(taskNow, projectNow, { filesDir: path.join(E2E_DATA, 'files'), imagesDir: path.join(E2E_DATA, 'images') }),
      auth.hash, sourceVersionHash(auth.dirs), vid
    );
    db.prepare('UPDATE tasks SET verify_blocked = 1 WHERE id = ?').run(task.id);
  });

  const sect = await openCard(page, task.id, { tab: 'materials', sect: 'verify', toggleSect: true });
  await expect(sect).toContainText('这些业务取舍未决');
  await sect.locator('[data-verify-decision="blocked"]').click();
  await expect.poll(async () => (await getTask(request, task.id)).task.dev_ready).toBe(false);
  const v = await getTask(request, task.id);
  expect(v.task.dev_ready_source).toBe('user');
  expect(v.verification.user_decision).toBe('blocked');
});

test('查证中：只显示进行态，不杜撰结果', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-verify-running', { title: title('查证进行中'), category: '开发' });
  insertVerification(task.id, { facts: [], suggestions: [], questions: [], unverified: [] }, 'running');
  const sect = await openCard(page, task.id, { tab: 'materials', sect: 'verify' });
  await expect(sect).toContainText('查证中…');
  await expect(sect).not.toContainText('仓库已回答');
});

test('项目未授权：不显示查仓库按钮，提示去项目设置', async ({ page, request }) => {
  const { task } = await seedVerifiedProject(request, 'p-verify-off', '未授权查证', false);
  const sect = await openCard(page, task.id, { tab: 'materials', sect: 'verify' });
  await expect(sect).toContainText('项目还没有开启查证授权');
  await expect(sect.locator('[data-verify]')).toHaveCount(0);
});
