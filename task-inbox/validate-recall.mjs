#!/usr/bin/env node
// validate-recall.mjs —— C4：用一个未参与的只读 Session 复述当前材料
//
// 用法：
//   node task-inbox/validate-recall.mjs --task t_xxx [--role review] [--model ...]
//
// 只读：构建材料、起临时空快照、跑只读 Agent；不修改任务、不落材料预览。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { createCore } from './core.mjs';
import { buildMaterialPreview } from './collaboration.mjs';
import { buildRecallPrompt, parseRecall, scoreRecall } from './recall.mjs';
import { runReadOnlyAnalysis } from './readonly-analysis.mjs';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const dataDir = process.env.TASK_INBOX_DATA || path.join(os.homedir(), '.config', 'cabinet');
const taskId = arg('--task');
const role = arg('--role', 'review');
const model = arg('--model', process.env.CABINET_READONLY_MODEL || 'magpie/auto/deepseek-v4.1-flash');
if (!taskId) {
  console.error('用法: node task-inbox/validate-recall.mjs --task <id> [--role review] [--model ...]');
  process.exit(2);
}

const core = createCore(dataDir);
core.init();
const task = core.getTask(taskId);
if (!task) { console.error('任务不存在: ' + taskId); process.exit(1); }
const project = task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
const rp = core.latestRolePrompt(role);
const material = buildMaterialPreview({
  task,
  role,
  rolePrompt: rp ? rp.prompt : undefined,
  rolePromptVersion: rp ? rp.version : 0,
  context: core.getTaskContext(taskId),
  verification: core.latestVerification(taskId),
  artifacts: core.listArtifacts(taskId, 200),
  lastTurn: null,
  intents: core.listCollaborationIntents(taskId, 10)
});

const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-recall-'));
try {
  const run = await runReadOnlyAnalysis({
    dirs: [empty],
    prompt: buildRecallPrompt(material.body),
    model,
    timeoutMs: 240000,
    keep: false
  });
  const parsed = parseRecall(run.text);
  const expected = {
    goal: task.brief || task.payload?.text || task.title,
    status: task.status,
    evidence: core.listArtifacts(taskId, 200).map((a) => a.id),
    unresolved: (core.latestVerification(taskId)?.findings?.questions || []).map((q) => q.question)
  };
  const score = parsed.ok ? scoreRecall(parsed.recall, expected) : { ok: false, checks: {}, failed: ['parse'] };
  console.log(JSON.stringify({
    task: taskId,
    role,
    material_hash: material.hash,
    parse: { ok: parsed.ok, errors: parsed.errors },
    recall: parsed.recall,
    score,
    score_note: '覆盖检查只是自动提示；C4 需要人工对照 ground truth，不能把精确串匹配当语义通过。',
    events_file: run.eventsFile
  }, null, 2));
  core.close();
  // 复述能解析即视为完成一次独立验证；覆盖项供人工核对，不伪造自动语义通过。
  process.exit(parsed.ok ? 0 : 1);
} catch (e) {
  console.error('复述验证失败: ' + String(e.message || e));
  core.close();
  process.exit(1);
} finally {
  try { fs.rmSync(empty, { recursive: true, force: true }); } catch { /* ignore */ }
}
