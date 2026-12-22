import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from './core.mjs';
import { modelStats, recommendCollaborationScale } from './model-stats.mjs';
import { createOpenCodeAdapter } from './opencode-agent.mjs';
import { summarizeCodex } from './codex-agent.mjs';
import { fileURLToPath } from 'node:url';

// 1. 协作规模推荐四档测试
{
  const high = recommendCollaborationScale({ priority: 'p0', title: '普通标题' });
  assert.equal(high.tier, 'high_risk');
  assert.equal(high.strong_review, true);
  assert.equal(high.blind_plan, true);

  const highByKeyword = recommendCollaborationScale({ priority: 'p2', title: '调整返利核心口径计算' });
  assert.equal(highByKeyword.tier, 'high_risk');

  const dual = recommendCollaborationScale({ priority: 'p1', title: '新增多维汇总报表' });
  assert.equal(dual.tier, 'dual_plan');
  assert.equal(dual.blind_plan, true);
  assert.equal(dual.strong_review, false);

  const light = recommendCollaborationScale({ priority: 'p3', title: '微调按钮文案' });
  assert.equal(light.tier, 'light');
  assert.deepEqual(light.slots, ['dev']);

  const std = recommendCollaborationScale({ priority: 'p2', title: '新增待校验结果筛选' });
  assert.equal(std.tier, 'standard');
  assert.deepEqual(std.slots, ['dev', 'impl_review']);
}

// 未知、部分采集和明确的 0 独立计数；不读取用户 DB 或调用模型。
{
  const rows = [
    { model: 'cost-only', usage: { total_tokens: null, input_tokens: null, output_tokens: null, cost: 0.012 } },
    { model: 'partial', usage: { total_tokens: null, input_tokens: 20, output_tokens: null, cost: null } },
    { model: 'zero', usage: { total_tokens: 0, input_tokens: 0, output_tokens: 0, cost: 0 } },
    { model: 'invalid', usage: { total_tokens: '', input_tokens: false, output_tokens: '0', cost: null } },
    { model: 'full', usage: { total_tokens: 3, input_tokens: 1, output_tokens: 2, cost: 0.001 } },
    { model: 'legacy', usage: { total_tokens: 0, input_tokens: 0, output_tokens: 0, cost: 0 } }
  ].map(({ model, usage }) => ({ model, agent: 'opencode', slot: 'dev', status: 'completed', metrics: JSON.stringify({ usage, ...(model === 'legacy' ? {} : { usage_format: 2 }) }) }));
  const s = modelStats({ all(sql) { return sql.includes('FROM session_turns') ? rows : []; } });
  const row = name => s.by_model.find(r => r.model === name);
  assert.equal(row('cost-only').measured_count, 0);
  assert.equal(row('cost-only').total_tokens, null);
  assert.equal(row('cost-only').cost, 0.012);
  assert.equal(row('partial').measured_count, 1);
  assert.equal(row('partial').total_tokens, null);
  assert.equal(row('partial').token_partial_count, 1);
  assert.equal(row('partial').input_tokens, 20);
  assert.equal(row('partial').output_tokens, null);
  assert.equal(row('partial').cost, null);
  assert.equal(row('zero').total_tokens, 0);
  assert.equal(row('zero').total_tokens_measured_count, 1);
  assert.equal(row('zero').cost, 0);
  assert.equal(row('zero').cost_measured_count, 1);
  assert.equal(row('invalid').measured_count, 0);
  assert.equal(row('invalid').total_tokens, null);
  assert.equal(row('legacy').cost, null);
  assert.equal(row('legacy').measured_count, 0);
  assert.equal(s.summary.measured_count, 3);
  assert.equal(s.summary.total_tokens_measured_count, 2);
  assert.equal(s.summary.total_tokens, 3);
  assert.equal(s.summary.input_tokens, 21);
  assert.equal(s.summary.input_tokens_measured_count, 3);
  assert.equal(s.summary.output_tokens_measured_count, 2);
  assert.equal(s.summary.token_partial_count, 1);
  assert.equal(s.summary.cost_measured_count, 3);
  assert.equal(s.summary.cost, 0.013);
  assert.equal(s.by_slot[0].total_tokens_measured_count, 2);
}

// Codex 事件只上报输入：输出/合计/费用应该是未知，而不是零。
{
  const partial = summarizeCodex([{type:'turn.completed', usage:{input_tokens:12}}], 0).usage;
  assert.equal(partial.input_tokens, 12);
  assert.equal(partial.output_tokens, null);
  assert.equal(partial.total_tokens, null);
  assert.equal(partial.cost, null);
  const zero = summarizeCodex([{type:'turn.completed', usage:{input_tokens:0, output_tokens:0, cached_input_tokens:0}}], 0).usage;
  assert.equal(zero.total_tokens, 0);
  assert.equal(zero.cost, null);
}

// 2. 模型效能、返工率与审阅发现率统计测试
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-model-stats-'));
const core = createCore(path.join(tmp, 'data'));
core.init();
try {
  const p1 = core.addProject('proj-a');
  const p2 = core.addProject('proj-b');
  const t1 = core.add({ title: '任务A', project: p1.name, project_id: p1.id, text: 'A' });
  const t2 = core.add({ title: '任务B', project: p2.name, project_id: p2.id, text: 'B' });

  const sDev = core.createSession({ taskId: t1.id, role: 'dev', agent: 'opencode', workingDirectory: tmp, model: 'model-dev-x' });
  const sRev = core.createSession({ taskId: t1.id, role: 'review', slot: 'impl_review', agent: 'codex', workingDirectory: tmp, model: 'model-rev-y' });
  const sOther = core.createSession({ taskId: t2.id, role: 'dev', agent: 'opencode', workingDirectory: tmp, model: 'model-other-z' });

  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const db = core.conn();

  // 插入 2 轮 dev（1 轮正常成功，1 轮审阅退回返工）+ 1 轮 review + 1 轮另一项目 dev
  db.run(`INSERT INTO session_turns (id, session_id, user_text, status, started_at, ended_at, created_at, updated_at, metrics)
          VALUES (?,?,?,?,?,?,?,?,?)`,
    ['turn_1', sDev.id, '开发', 'completed', iso(-10_000), iso(-4_000), iso(-10_000), iso(-4_000),
      JSON.stringify({ agent: 'opencode', model: 'model-dev-x', role: 'dev', usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500, cost: 0.02 } })]);
  db.run(`INSERT INTO session_turns (id, session_id, user_text, status, started_at, ended_at, created_at, updated_at, metrics)
          VALUES (?,?,?,?,?,?,?,?,?)`,
    ['turn_2', sDev.id, '修复', 'completed', iso(-3_000), iso(-1_000), iso(-3_000), iso(-1_000),
      JSON.stringify({ agent: 'opencode', model: 'model-dev-x', role: 'dev', rework_reason: '审阅退回', usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000, cost: 0.01 } })]);
  db.run(`INSERT INTO session_turns (id, session_id, user_text, status, started_at, ended_at, created_at, updated_at, metrics)
          VALUES (?,?,?,?,?,?,?,?,?)`,
    ['turn_3', sRev.id, '审阅', 'completed', iso(-2_000), iso(-1_000), iso(-2_000), iso(-1_000),
      JSON.stringify({ agent: 'codex', model: 'model-rev-y', role: 'review', usage: { input_tokens: 2000, output_tokens: 300, total_tokens: 2300 } })]);
  db.run(`INSERT INTO session_turns (id, session_id, user_text, status, started_at, ended_at, created_at, updated_at, metrics)
          VALUES (?,?,?,?,?,?,?,?,?)`,
    ['turn_4', sOther.id, '开发B', 'failed', iso(-5_000), iso(-4_000), iso(-5_000), iso(-4_000),
      JSON.stringify({ agent: 'opencode', model: 'model-other-z', role: 'dev' })]);

  // 插入 delivery 制品（2 轮 impl_review，其中 1 轮发现 2 个 must_fix，1 轮通过）
  const artFile = path.join(core.dataDir, 'artifacts', 'd1.json');
  fs.mkdirSync(path.dirname(artFile), { recursive: true });
  fs.writeFileSync(artFile, '{}', 'utf8');
  core.addArtifact({
    taskId: t1.id, sourceKind: 'turn', sourceId: 'turn_2', kind: 'delivery',
    path: 'artifacts/d1.json', mediaType: 'application/json',
    meta: {
      reviewer_model: 'model-rev-y',
      history: [
        { round: 1, stage: 'impl_review', slot: 'impl_review', reviewer_model: 'model-rev-y', must_fix: 2, need_decision: 0, parse_failed: false },
        { round: 2, stage: 'impl_review', slot: 'impl_review', reviewer_model: 'model-rev-y', must_fix: 0, need_decision: 0, parse_failed: false }
      ]
    }
  });

  const all = modelStats(db, { days: 30 });
  assert.equal(all.summary.turn_count, 4);
  assert.equal(all.summary.completed_count, 3);
  assert.equal(all.summary.failed_count, 1);
  assert.equal(all.summary.rework_count, 1);
  assert.equal(all.summary.review_count, 2);
  assert.equal(all.summary.review_with_findings, 1);
  assert.equal(all.summary.finding_rate, 0.5);

  const devRow = all.by_model.find(r => r.model === 'model-dev-x' && r.slot === 'dev');
  assert.ok(devRow);
  assert.equal(devRow.turn_count, 2);
  assert.equal(devRow.rework_rate, 0.5);
  assert.equal(devRow.avg_duration_ms, 4000);
  assert.equal(devRow.total_tokens, 2500);
  assert.equal(devRow.cost, 0.03);

  const revRow = all.by_model.find(r => r.model === 'model-rev-y' && r.slot === 'impl_review');
  assert.ok(revRow);
  assert.equal(revRow.review_count, 2);
  assert.equal(revRow.must_fix_total, 2);
  assert.equal(revRow.finding_rate, 0.5);

  // 按项目过滤
  const onlyP1 = modelStats(db, { days: 30, projectId: p1.id });
  assert.equal(onlyP1.summary.turn_count, 3);
  assert.ok(!onlyP1.by_model.some(r => r.model === 'model-other-z'));

  // 真正经过 OpenCode JSONL 解析，但子进程是本地固定夹具，不调用模型。
  const fixture = fileURLToPath(new URL('./test-fixtures/fake-metering-opencode.mjs', import.meta.url));
  const collect = async mode => createOpenCodeAdapter({
    command:process.execPath, args:[fixture], env:{...process.env, CABINET_METERING_FIXTURE:mode}
  }).runTurn({session:{working_directory:tmp, external_session_id:'ses_fixture'},text:'test'});
  const costOnly = (await collect('cost-only')).usage;
  assert.equal(costOnly.cost, 0.012);
  assert.equal(costOnly.total_tokens, null);
  const explicitZero = (await collect('zero')).usage;
  assert.equal(explicitZero.total_tokens, 0);
  assert.equal(explicitZero.cost, 0);
  const mixed = (await collect('partial')).usage;
  assert.equal(mixed.input_tokens, 15);
  assert.equal(mixed.output_tokens, null);
  assert.equal(mixed.total_tokens, null);
  assert.equal(mixed.cost, null);
  assert.equal((await collect('unknown')).usage, null);

  // 持久化边界也须保留显式零，而非把任何费用缺省当成零。
  const measured = core.startTurn(sOther.id, '只上报费用');
  core.finishTurn(measured.id, {status:'completed', usage:{cost:0}});
  const saved = modelStats(db, {projectId:p2.id}).summary;
  assert.equal(saved.measured_count, 0);
  assert.equal(saved.total_tokens, null);
  assert.equal(saved.cost_measured_count, 1);
  assert.equal(saved.cost, 0);

  console.log('✓ CAB-EXP-009 模型效能统计、审阅发现率与协作规模推荐验证通过');
} finally {
  core.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
