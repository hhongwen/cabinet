import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { modelStats, recommendCollaborationScale } from './model-stats.mjs';
import { createOpenCodeAdapter } from './opencode-agent.mjs';
import { summarizeCodex } from './codex-agent.mjs';
import { openCore, writeFiles } from './test-helpers.mjs';

// 1. 协作规模推荐四档测试
for (const [input, expected] of [
  [{ priority: 'p0', title: '普通标题' }, { tier: 'high_risk', strong_review: true, blind_plan: true }],
  [{ priority: 'p2', title: '调整返利核心口径计算' }, { tier: 'high_risk' }],
  [{ priority: 'p1', title: '新增多维汇总报表' }, { tier: 'dual_plan', blind_plan: true, strong_review: false }],
  [{ priority: 'p3', title: '微调按钮文案' }, { tier: 'light', slots: ['dev'] }],
  [{ priority: 'p2', title: '新增待校验结果筛选' }, { tier: 'standard', slots: ['dev', 'impl_review'] }]
]) {
  const got = recommendCollaborationScale(input);
  for (const [k, v] of Object.entries(expected)) assert.deepEqual(got[k], v);
}

// 未知、部分采集和明确的 0 独立计数
{
  const rows = [
    { model: 'cost-only', usage: { total_tokens: null, input_tokens: null, output_tokens: null, cost: 0.012 } },
    { model: 'partial', usage: { total_tokens: null, input_tokens: 20, output_tokens: null, cost: null } },
    { model: 'zero', usage: { total_tokens: 0, input_tokens: 0, output_tokens: 0, cost: 0 } },
    { model: 'invalid', usage: { total_tokens: '', input_tokens: false, output_tokens: '0', cost: null } },
    { model: 'full', usage: { total_tokens: 3, input_tokens: 1, output_tokens: 2, cost: 0.001 } },
    { model: 'legacy', usage: { total_tokens: 0, input_tokens: 0, output_tokens: 0, cost: 0 } }
  ].map(({ model, usage }) => ({
    model, agent: 'opencode', slot: 'dev', status: 'completed',
    metrics: JSON.stringify({ usage, ...(model === 'legacy' ? {} : { usage_format: 2 }) })
  }));
  const s = modelStats({ all(sql) { return sql.includes('FROM session_turns') ? rows : []; } });
  const row = (name) => s.by_model.find(r => r.model === name);
  for (const [name, checks] of [
    ['cost-only', { measured_count: 0, total_tokens: null, cost: 0.012 }],
    ['partial', { measured_count: 1, total_tokens: null, token_partial_count: 1, input_tokens: 20, output_tokens: null, cost: null }],
    ['zero', { total_tokens: 0, total_tokens_measured_count: 1, cost: 0, cost_measured_count: 1 }],
    ['invalid', { measured_count: 0, total_tokens: null }],
    ['legacy', { cost: null, measured_count: 0 }]
  ]) {
    for (const [k, v] of Object.entries(checks)) assert.equal(row(name)[k], v);
  }
  assert.deepEqual(
    [s.summary.measured_count, s.summary.total_tokens_measured_count, s.summary.total_tokens,
      s.summary.input_tokens, s.summary.input_tokens_measured_count, s.summary.output_tokens_measured_count,
      s.summary.token_partial_count, s.summary.cost_measured_count, s.summary.cost, s.by_slot[0].total_tokens_measured_count],
    [3, 2, 3, 21, 3, 2, 1, 3, 0.013, 2]
  );
}

// Codex 事件只上报输入：输出/合计/费用应该是未知，而不是零
{
  const partial = summarizeCodex([{ type: 'turn.completed', usage: { input_tokens: 12 } }], 0).usage;
  assert.deepEqual([partial.input_tokens, partial.output_tokens, partial.total_tokens, partial.cost], [12, null, null, null]);
  const zero = summarizeCodex([{ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 } }], 0).usage;
  assert.deepEqual([zero.total_tokens, zero.cost], [0, null]);
}

// 2. 模型效能、返工率与审阅发现率统计测试
const { tmp, core, cleanup } = openCore('cabinet-model-stats-');
try {
  const [p1, p2] = [core.addProject('proj-a'), core.addProject('proj-b')];
  const t1 = core.add({ title: '任务A', project: p1.name, project_id: p1.id, text: 'A' });
  const t2 = core.add({ title: '任务B', project: p2.name, project_id: p2.id, text: 'B' });
  const sDev = core.createSession({ taskId: t1.id, role: 'dev', agent: 'opencode', workingDirectory: tmp, model: 'model-dev-x' });
  const sRev = core.createSession({ taskId: t1.id, role: 'review', slot: 'impl_review', agent: 'codex', workingDirectory: tmp, model: 'model-rev-y' });
  const sOther = core.createSession({ taskId: t2.id, role: 'dev', agent: 'opencode', workingDirectory: tmp, model: 'model-other-z' });

  const now = Date.now();
  const iso = (ms) => new Date(now + ms).toISOString();
  const db = core.conn();
  const insertTurn = (id, sid, text, status, a, b, metrics) => db.run(
    'INSERT INTO session_turns (id, session_id, user_text, status, started_at, ended_at, created_at, updated_at, metrics) VALUES (?,?,?,?,?,?,?,?,?)',
    [id, sid, text, status, iso(a), iso(b), iso(a), iso(b), JSON.stringify(metrics)]
  );
  insertTurn('turn_1', sDev.id, '开发', 'completed', -10_000, -4_000, { agent: 'opencode', model: 'model-dev-x', role: 'dev', usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500, cost: 0.02 } });
  insertTurn('turn_2', sDev.id, '修复', 'completed', -3_000, -1_000, { agent: 'opencode', model: 'model-dev-x', role: 'dev', rework_reason: '审阅退回', usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000, cost: 0.01 } });
  insertTurn('turn_3', sRev.id, '审阅', 'completed', -2_000, -1_000, { agent: 'codex', model: 'model-rev-y', role: 'review', usage: { input_tokens: 2000, output_tokens: 300, total_tokens: 2300 } });
  insertTurn('turn_4', sOther.id, '开发B', 'failed', -5_000, -4_000, { agent: 'opencode', model: 'model-other-z', role: 'dev' });

  writeFiles(core.dataDir, { 'artifacts/d1.json': '{}' });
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
  assert.deepEqual(
    [all.summary.turn_count, all.summary.completed_count, all.summary.failed_count, all.summary.rework_count,
      all.summary.review_count, all.summary.review_with_findings, all.summary.finding_rate],
    [4, 3, 1, 1, 2, 1, 0.5]
  );
  const devRow = all.by_model.find(r => r.model === 'model-dev-x' && r.slot === 'dev');
  assert.deepEqual([devRow.turn_count, devRow.rework_rate, devRow.avg_duration_ms, devRow.total_tokens, devRow.cost], [2, 0.5, 4000, 2500, 0.03]);
  const revRow = all.by_model.find(r => r.model === 'model-rev-y' && r.slot === 'impl_review');
  assert.deepEqual([revRow.review_count, revRow.must_fix_total, revRow.finding_rate], [2, 2, 0.5]);

  const onlyP1 = modelStats(db, { days: 30, projectId: p1.id });
  assert.equal(onlyP1.summary.turn_count, 3);
  assert.ok(!onlyP1.by_model.some(r => r.model === 'model-other-z'));

  const fixture = fileURLToPath(new URL('./test-fixtures/fake-metering-opencode.mjs', import.meta.url));
  const collect = async (mode) => (await createOpenCodeAdapter({
    command: process.execPath, args: [fixture], env: { ...process.env, CABINET_METERING_FIXTURE: mode }
  }).runTurn({ session: { working_directory: tmp, external_session_id: 'ses_fixture' }, text: 'test' })).usage;
  for (const [mode, checks] of [
    ['cost-only', { cost: 0.012, total_tokens: null }],
    ['zero', { total_tokens: 0, cost: 0 }],
    ['partial', { input_tokens: 15, output_tokens: null, total_tokens: null, cost: null }]
  ]) {
    const u = await collect(mode);
    for (const [k, v] of Object.entries(checks)) assert.equal(u[k], v);
  }
  assert.equal(await collect('unknown'), null);

  const measured = core.startTurn(sOther.id, '只上报费用');
  core.finishTurn(measured.id, { status: 'completed', usage: { cost: 0 } });
  const saved = modelStats(db, { projectId: p2.id }).summary;
  assert.deepEqual([saved.measured_count, saved.total_tokens, saved.cost_measured_count, saved.cost], [0, null, 1, 0]);

  console.log('✓ CAB-EXP-009 模型效能统计、审阅发现率与协作规模推荐验证通过');
} finally {
  cleanup();
}
