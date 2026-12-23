import { storedUsageNumber } from './usage-metrics.mjs';
// CAB-EXP-009：角色槽位化模型效能统计（耗时、Token/费用、返工率、审阅发现率）与协作规模推荐。
// 不硬编码具体模型名称；所有统计 strictly 来自已落库的 session_turns 与 artifacts。

const REWORK_REASONS = new Set(['方案退回', '自动测试退回', '审阅退回', '人工退回', '人工意见修订']);

function asObj(v) {
  if (!v) return null;
  if (typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
    } catch { return null; }
  }
  return null;
}

function roundRatio(numerator, denominator) {
  if (!denominator) return null;
  return Math.round((numerator / denominator) * 1000) / 1000;
}

function emptyBucket(key) {
  return {
    ...key,
    turn_count: 0,
    completed_count: 0,
    failed_count: 0,
    rework_count: 0,
    timed_count: 0,
    total_duration_ms: 0,
    measured_count: 0,
    total_tokens_measured_count: 0,
    input_tokens_measured_count: 0,
    output_tokens_measured_count: 0,
    total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cost_measured_count: 0,
    cost_total: 0,
    review_count: 0,
    review_with_findings: 0,
    must_fix_total: 0,
    need_decision_total: 0
  };
}

function finalizeBucket(b) {
  return {
    agent: b.agent,
    model: b.model,
    slot: b.slot,
    turn_count: b.turn_count,
    completed_count: b.completed_count,
    failed_count: b.failed_count,
    success_rate: roundRatio(b.completed_count, b.turn_count),
    rework_count: b.rework_count,
    rework_rate: roundRatio(b.rework_count, b.turn_count),
    timed_count: b.timed_count,
    avg_duration_ms: b.timed_count ? Math.round(b.total_duration_ms / b.timed_count) : null,
    total_duration_ms: b.timed_count ? b.total_duration_ms : null,
    measured_count: b.measured_count,
    total_tokens_measured_count: b.total_tokens_measured_count,
    input_tokens_measured_count: b.input_tokens_measured_count,
    output_tokens_measured_count: b.output_tokens_measured_count,
    token_partial_count: b.measured_count - b.total_tokens_measured_count,
    total_tokens: b.total_tokens_measured_count ? b.total_tokens : null,
    input_tokens: b.input_tokens_measured_count ? b.input_tokens : null,
    output_tokens: b.output_tokens_measured_count ? b.output_tokens : null,
    cost_measured_count: b.cost_measured_count,
    cost: b.cost_measured_count ? Math.round(b.cost_total * 1e6) / 1e6 : null,
    review_count: b.review_count,
    review_with_findings: b.review_with_findings,
    must_fix_total: b.must_fix_total,
    need_decision_total: b.need_decision_total,
    finding_rate: roundRatio(b.review_with_findings, b.review_count)
  };
}

export function modelStats(db, { days = 30, projectId = '' } = {}) {
  const safeDays = Math.max(1, Math.min(365, Math.round(Number(days) || 30)));
  const sinceIso = new Date(Date.now() - safeDays * 86400_000).toISOString();
  const pid = String(projectId || '').trim();

  const where = ['t.created_at >= ?'];
  const params = [sinceIso];
  if (pid) {
    where.push('tk.project_id = ?');
    params.push(pid);
  }

  let turnRows = [];
  try {
    turnRows = db.all(`
      SELECT t.id, t.status, t.started_at, t.ended_at, t.created_at, t.metrics,
             s.agent, s.role, s.slot, s.model
        FROM session_turns t
        JOIN agent_sessions s ON s.id = t.session_id
        JOIN tasks tk ON tk.id = s.task_id
       WHERE ${where.join(' AND ')}
    `, params) || [];
  } catch {
    turnRows = [];
  }

  const byModelMap = new Map();
  const bySlotMap = new Map();
  const summary = emptyBucket({ agent: 'all', model: 'all', slot: 'all' });

  const getBucket = (map, k, init) => {
    let b = map.get(k);
    if (!b) {
      b = emptyBucket(init);
      map.set(k, b);
    }
    return b;
  };

  for (const row of turnRows) {
    const metrics = asObj(row.metrics) || {};
    const agent = String(metrics.agent || row.agent || 'unknown').trim();
    const model = String(metrics.model || row.model || '默认模型').trim() || '默认模型';
    const slot = String(row.slot || metrics.role || row.role || 'unknown').trim() || 'unknown';
    const status = String(row.status || '').trim();
    const startMs = Date.parse(row.started_at || '');
    const endMs = Date.parse(row.ended_at || '');
    const dur = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;
    const isRework = REWORK_REASONS.has(String(metrics.rework_reason || '').trim());
    const usage = asObj(metrics.usage);
    const metric = key => storedUsageNumber(usage?.[key], metrics.usage_format);
    const totalTok = metric('total_tokens');
    const inTok = metric('input_tokens');
    const outTok = metric('output_tokens');
    // Adapter-normalized totals are authoritative; do not invent a total from incomplete
    // input/output counts (providers can use different reasoning/cache accounting).
    const hasTokens = [totalTok, inTok, outTok, metric('reasoning_tokens'),
      metric('cache_read_tokens'), metric('cache_write_tokens')].some(v => v !== null);
    const rawCost = agent.toLowerCase() === 'codex' ? null : metric('cost');

    const buckets = [
      summary,
      getBucket(byModelMap, `${agent}|${model}|${slot}`, { agent, model, slot }),
      getBucket(bySlotMap, slot, { agent: 'all', model: 'all', slot })
    ];
    for (const b of buckets) {
      b.turn_count++;
      if (status === 'completed') b.completed_count++;
      else if (status === 'failed' || status === 'interrupted') b.failed_count++;
      if (isRework) b.rework_count++;
      if (dur !== null) {
        b.timed_count++;
        b.total_duration_ms += dur;
      }
      if (hasTokens) b.measured_count++;
      if (totalTok !== null) {
        b.total_tokens_measured_count++;
        b.total_tokens += totalTok;
      }
      if (inTok !== null) {
        b.input_tokens_measured_count++;
        b.input_tokens += inTok;
      }
      if (outTok !== null) {
        b.output_tokens_measured_count++;
        b.output_tokens += outTok;
      }
      if (rawCost !== null) {
        b.cost_measured_count++;
        b.cost_total += rawCost;
      }
    }
  }

  // 从 plan_review / delivery 制品中聚合审阅发现率
  const artWhere = ["a.kind IN ('plan_review', 'delivery')", 'a.created_at >= ?'];
  const artParams = [sinceIso];
  if (pid) {
    artWhere.push('tk.project_id = ?');
    artParams.push(pid);
  }
  let artRows = [];
  try {
    artRows = db.all(`
      SELECT a.kind, a.meta
        FROM artifacts a
        JOIN tasks tk ON tk.id = a.task_id
       WHERE ${artWhere.join(' AND ')}
    `, artParams) || [];
  } catch {
    artRows = [];
  }

  for (const row of artRows) {
    const meta = asObj(row.meta);
    if (!meta) continue;
    const history = Array.isArray(meta.history) ? meta.history : [];
    const fallbackAgent = String(meta.reviewer_agent || 'review').trim() || 'review';
    for (const item of history) {
      if (!item || !['plan_review', 'impl_review'].includes(item.stage)) continue;
      if (item.parse_failed) continue;
      const model = String(item.reviewer_model || meta.reviewer_model || '默认模型').trim() || '默认模型';
      const slot = String(item.slot || (item.stage === 'plan_review' ? 'design_review' : 'impl_review')).trim();
      const mustFix = Math.max(0, Number(item.must_fix) || 0);
      const needDec = Math.max(0, Number(item.need_decision) || 0);
      const caught = mustFix > 0 || needDec > 0 ? 1 : 0;

      // 优先归入已存在的同 model+slot 桶，避免仅因 agent 字段缺失拆成两行
      let modelBucket = null;
      for (const b of byModelMap.values()) {
        if (b.model === model && b.slot === slot) { modelBucket = b; break; }
      }
      if (!modelBucket) {
        modelBucket = getBucket(byModelMap, `${fallbackAgent}|${model}|${slot}`, { agent: fallbackAgent, model, slot });
      }
      const slotBucket = getBucket(bySlotMap, slot, { agent: 'all', model: 'all', slot });
      for (const b of [summary, modelBucket, slotBucket]) {
        b.review_count++;
        b.review_with_findings += caught;
        b.must_fix_total += mustFix;
        b.need_decision_total += needDec;
      }
    }
  }

  const byModel = [...byModelMap.values()]
    .map(finalizeBucket)
    .sort((a, b) => (b.turn_count + b.review_count) - (a.turn_count + a.review_count));
  const bySlot = [...bySlotMap.values()]
    .map(finalizeBucket)
    .sort((a, b) => (b.turn_count + b.review_count) - (a.turn_count + a.review_count));

  return {
    days: safeDays,
    project_id: pid || null,
    generated_at: new Date().toISOString(),
    summary: finalizeBucket(summary),
    by_model: byModel,
    by_slot: bySlot
  };
}

const HIGH_RISK_RE = /架构|重构|迁移|权限|安全|审批|资金|返利|计费|账务|核心口径|数据库|schema|migration/i;

export function recommendCollaborationScale(task = {}, { acceptanceCount = 0 } = {}) {
  const priority = String(task.priority || 'p2').toLowerCase();
  const text = [task.title, task.brief, task.payload?.text].filter(Boolean).join('\n').trim();
  const decisions = Number(task.open_decision_count) || 0;
  const ac = Math.max(0, Number(acceptanceCount) || 0);

  if (priority === 'p0' || HIGH_RISK_RE.test(text)) {
    return {
      tier: 'high_risk',
      label: '高风险复核',
      reason: priority === 'p0' ? 'P0 高优先级任务，建议双方案盲写并启用强模型复核' : '涉及核心架构/权限/资金或口径变更，建议强模型复核',
      slots: ['plan', 'plan_peer', 'design_review', 'design_review_strong', 'dev', 'impl_review'],
      blind_plan: true,
      strong_review: true
    };
  }
  if (priority === 'p1' || ac >= 3 || decisions > 0 || text.length >= 220) {
    return {
      tier: 'dual_plan',
      label: '双方案 + 交叉审阅',
      reason: '业务复杂度或验收项较多，建议先双方案对照并做异构审阅',
      slots: ['plan', 'plan_peer', 'design_review', 'dev', 'impl_review'],
      blind_plan: true,
      strong_review: false
    };
  }
  if (['p3', 'p4'].includes(priority) && text.length < 120 && ac <= 1) {
    return {
      tier: 'light',
      label: '轻量单兵',
      reason: '低优先级小改动，建议直接开发，按需审阅，避免过度编排',
      slots: ['dev'],
      blind_plan: false,
      strong_review: false
    };
  }
  return {
    tier: 'standard',
    label: '标准交付（1 开发 + 1 审阅）',
    reason: '常规功能开发，推荐单开发会话配合异构实现审阅',
    slots: ['dev', 'impl_review'],
    blind_plan: false,
    strong_review: false
  };
}
