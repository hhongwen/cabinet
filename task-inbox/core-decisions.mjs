// core-decisions.mjs — 交接（Handoff）、人工决策卡与受控审理授权/案例
import crypto from 'node:crypto';
import { CUSTOM_DECISION_OPTION_ID, buildDecisionMaterial } from './collaboration.mjs';
import { mergeRules, ruleKey, renderRules } from './plan-rules.mjs';
import { redactSecrets } from './redact.mjs';

export const OPEN_DECISION_STATES = ['pending', 'needs_evidence', 'deferred'];
export const OPEN_DECISION_SQL = '(' + OPEN_DECISION_STATES.map((s) => "'" + s + "'").join(',') + ')';

const ACTIVE_REVIEW_STATES = "'waiting_decision','blocked','paused','running'";
const DECISION_TRANSITIONS = {
  needs_evidence: { from: ['pending'], to: 'needs_evidence' },
  defer: { from: ['pending', 'needs_evidence'], to: 'deferred' },
  reopen: { from: ['needs_evidence', 'deferred'], to: 'pending' },
  cancel: { from: ['pending', 'needs_evidence', 'deferred'], to: 'cancelled' },
  supersede: { from: ['pending', 'needs_evidence', 'deferred'], to: 'superseded' }
};

function normalizeOptions(options) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(options) ? options : [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    const o = typeof raw === 'string' ? { label: raw } : (raw || {});
    let id = String(o.id || ('o' + (i + 1))).trim();
    if (seen.has(id)) id = 'o' + (i + 1);
    seen.add(id);
    const label = String(o.label || o.text || '').trim();
    if (label) out.push({ id, label, impact: String(o.impact || '').trim() });
  }
  return out;
}

function resolveDecisionOption(cur, rawOptionId, rawNote) {
  const optionId = String(rawOptionId || '');
  const note = String(rawNote || '');
  const trimmed = note.trim();
  if (trimmed.length > 4000) throw new Error('补充说明不能超过 4000 字');
  if (optionId === CUSTOM_DECISION_OPTION_ID) {
    if (!trimmed) throw new Error('选择「其他」时请填写补充说明');
    return { id: CUSTOM_DECISION_OPTION_ID, label: '其他（自行说明）', custom: true, note: trimmed };
  }
  const option = (cur.options || []).find((x) => x.id === optionId);
  if (!option) throw new Error('选项不存在: ' + rawOptionId);
  return { id: option.id, label: option.label, custom: false, note: note.slice(0, 4000) };
}

export function createDecisionStore({
  conn, nowIso, shortId, parseJson, seqLabel,
  getTask, requireTask, patch, openTurnsForTask, emitTaskActivity,
  getSession, getTurn, listArtifacts, getTaskContext, saveTaskContext
}) {
  const clampLimit = (limit, def, max) => Math.max(1, Math.min(max, Number(limit) || def));

  function updateByMap(table, id, specs, fields) {
    const sets = ['updated_at = ?'], args = [nowIso()];
    for (const [key, col, fmt] of specs) {
      if (fields[key] !== undefined) { sets.push(col + ' = ?'); args.push(fmt(fields[key])); }
    }
    args.push(id);
    conn().run(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`, args);
  }

  // ---------- 1C-1：固定材料交接 ----------

  const rowToHandoff = (r) => (r ? {
    id: r.id, task_id: r.task_id, role: r.role, target_session_id: r.target_session_id,
    target_agent: r.target_agent || '', material_hash: r.material_hash, body: r.body || '',
    refs: parseJson(r.refs, {}) || {}, idempotency_key: r.idempotency_key,
    status: r.status || 'created', turn_id: r.turn_id ?? null, external_ref: r.external_ref ?? null,
    receipt: r.receipt || '', error: r.error || '',
    created_at: r.created_at, updated_at: r.updated_at, delivered_at: r.delivered_at ?? null
  } : null);

  const getHandoff = (id) => (id ? rowToHandoff(conn().get('SELECT * FROM handoffs WHERE id = ?', [id])) : null);
  const getHandoffByKey = (key) => (key ? rowToHandoff(conn().get('SELECT * FROM handoffs WHERE idempotency_key = ?', [key])) : null);

  function listHandoffs(taskId, limit = 50) {
    if (!taskId) return [];
    return conn().all('SELECT * FROM handoffs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, clampLimit(limit, 50, 200)]).map(rowToHandoff);
  }

  function createHandoff(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const key = String(input.idempotencyKey || '').trim();
    if (!key) throw new Error('交接缺少幂等键');
    const existing = getHandoffByKey(key);
    if (existing) {
      if (existing.status === 'failed' && !existing.turn_id) {
        conn().run(
          `UPDATE handoffs SET role = ?, target_session_id = ?, target_agent = ?,
            material_hash = ?, body = ?, refs = ?, status = 'created', turn_id = NULL,
            external_ref = NULL, receipt = '', error = '', updated_at = ?, delivered_at = NULL
            WHERE id = ?`,
          [String(input.role || ''), String(input.targetSessionId || ''), String(input.targetAgent || ''),
            String(input.materialHash || ''), redactSecrets(String(input.body || '')),
            JSON.stringify(input.refs || {}), nowIso(), existing.id]
        );
        return getHandoff(existing.id);
      }
      return existing;
    }
    const id = shortId('ho_');
    const now = nowIso();
    conn().run(
      `INSERT INTO handoffs
         (id, task_id, role, target_session_id, target_agent, material_hash, body, refs,
          idempotency_key, status, turn_id, external_ref, receipt, error, created_at, updated_at, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, String(input.role || ''), String(input.targetSessionId || ''),
        String(input.targetAgent || ''), String(input.materialHash || ''), redactSecrets(String(input.body || '')),
        JSON.stringify(input.refs || {}), key, String(input.status || 'created'),
        input.turnId || null, input.externalRef || null, String(input.receipt || ''),
        redactSecrets(String(input.error || '')), now, now, null]
    );
    return getHandoff(id);
  }

  function claimHandoff(id) {
    return Number(conn().run(
      `UPDATE handoffs SET status = 'sending', updated_at = ? WHERE id = ?
         AND (status = 'created' OR (status = 'failed' AND turn_id IS NULL))
         AND NOT EXISTS (SELECT 1 FROM decisions d JOIN tasks t ON t.id = d.task_id
           WHERE d.handoff_id = handoffs.id AND (t.status = 'done' OR d.status <> 'resolved'))`,
      [nowIso(), id]
    ).changes || 0) > 0;
  }

  function releaseHandoff(id) {
    conn().run(
      "UPDATE handoffs SET status = 'created', updated_at = ? WHERE id = ? AND status = 'sending' AND turn_id IS NULL",
      [nowIso(), id]
    );
    return getHandoff(id);
  }

  const HANDOFF_UPDATE_SPECS = [
    ['status', 'status', (v) => String(v)],
    ['turnId', 'turn_id', (v) => v || null],
    ['externalRef', 'external_ref', (v) => v || null],
    ['receipt', 'receipt', (v) => String(v || '').slice(0, 4000)],
    ['error', 'error', (v) => String(v || '').slice(0, 2000)],
    ['deliveredAt', 'delivered_at', (v) => v || null]
  ];

  function updateHandoff(id, fields = {}) {
    if (!getHandoff(id)) throw new Error('交接不存在: ' + id);
    updateByMap('handoffs', id, HANDOFF_UPDATE_SPECS, fields);
    return getHandoff(id);
  }

  function recoverHandoffs() {
    const d = conn();
    const rows = d.all("SELECT * FROM handoffs WHERE status = 'sending' OR (status = 'failed' AND turn_id IS NOT NULL)");
    const now = nowIso();
    for (const r of rows) {
      const turn = r.turn_id ? getTurn(r.turn_id) : null;
      if (turn?.status === 'completed') {
        d.run("UPDATE handoffs SET status = 'delivered', receipt = ?, delivered_at = ?, updated_at = ? WHERE id = ?",
          [JSON.stringify({ turn_id: turn.id, status: turn.status }), now, now, r.id]);
      } else {
        d.run("UPDATE handoffs SET status = 'unknown', error = ?, updated_at = ? WHERE id = ?",
          ['Cabinet 重启，投递回执/执行状态待核对；不自动重发', now, r.id]);
      }
    }
    return rows.length;
  }

  // ---------- 1C-2：人工决策卡 ----------

  function assertTaskNotDoneForDecision(taskId, action) {
    const row = conn().get('SELECT status FROM tasks WHERE id = ?', [String(taskId || '')]);
    if (!row) throw new Error('任务不存在: ' + taskId);
    if (row.status !== 'done') return row;
    const verb = action === 'create' ? '新建决策' : action === 'transition' ? '重开或续办旧决策' : '确认或续办旧决策';
    throw Object.assign(new Error('任务已完成，不能' + verb + '；如需继续，请先重新打开任务'), { code: 'ETASKDONE' });
  }

  function cancelOpenDecisions(taskId, reason) {
    const now = nowIso();
    conn().run(
      `UPDATE decisions SET status = 'cancelled', updated_at = ?,
         decision_note = COALESCE(decision_note, '') || CASE WHEN decision_note <> '' THEN char(10) ELSE '' END || ?
       WHERE task_id = ? AND status IN ${OPEN_DECISION_SQL}`,
      [now, '[自动取消 ' + now + '] ' + reason, taskId]
    );
  }

  const rowToDecision = (r) => (r ? {
    id: r.id, task_id: r.task_id, question: r.question,
    options: parseJson(r.options, []) || [], evidence: parseJson(r.evidence, {}) || {},
    recommendation: r.recommendation || '', context_version: Number(r.context_version || 0),
    requirement_hash: r.requirement_hash || '', target_session_id: r.target_session_id ?? null,
    status: r.status || 'pending', selected_option_id: r.selected_option_id ?? null,
    decision_note: r.decision_note || '', handoff_id: r.handoff_id ?? null,
    created_at: r.created_at, updated_at: r.updated_at,
    decided_at: r.decided_at ?? null, superseded_at: r.superseded_at ?? null
  } : null);

  const getDecision = (id) => (id ? rowToDecision(conn().get('SELECT * FROM decisions WHERE id = ?', [id])) : null);

  function listDecisions(taskId, limit = 50) {
    if (!taskId) return [];
    return conn().all('SELECT * FROM decisions WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, clampLimit(limit, 50, 200)]).map(rowToDecision);
  }

  function createDecision(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const question = String(input.question || '').trim();
    if (!question) throw new Error('决策问题不能为空');
    const options = normalizeOptions(input.options);
    if (options.length < 2) throw new Error('决策至少需要两个选项');
    const ctx = getTaskContext(taskId);
    const id = shortId('dec_');
    const now = nowIso();
    const d = conn();
    d.tx(() => {
      assertTaskNotDoneForDecision(taskId, 'create');
      d.run(
        `INSERT INTO decisions
           (id, task_id, question, options, evidence, recommendation, context_version,
            requirement_hash, target_session_id, status, selected_option_id, decision_note,
            handoff_id, created_at, updated_at, decided_at, superseded_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, taskId, question, JSON.stringify(options), JSON.stringify(input.evidence || {}),
          String(input.recommendation || '').slice(0, 8000), ctx ? ctx.version : 0,
          String(input.requirementHash || ''), input.targetSessionId || null,
          'pending', null, '', null, now, now, null, null]
      );
    });
    const decision = getDecision(id);
    emitTaskActivity({ type: 'decisionCreated', taskId, decision });
    return decision;
  }

  function transitionDecision(id, action, note = '') {
    const d = conn();
    return d.tx(() => {
      const cur = getDecision(id);
      if (!cur) throw new Error('决策不存在: ' + id);
      if (['resolved', 'superseded', 'cancelled'].includes(cur.status)) {
        throw new Error('决策已结束，不能继续变更: ' + cur.status);
      }
      const rule = DECISION_TRANSITIONS[action];
      if (!rule) throw new Error('未知决策动作: ' + action);
      if (action !== 'cancel') assertTaskNotDoneForDecision(cur.task_id, 'transition');
      if (!rule.from.includes(cur.status)) throw new Error('当前状态不能执行 ' + action);
      const now = nowIso();
      const sets = ['status = ?', 'decision_note = ?', 'updated_at = ?'];
      const args = [rule.to, String(note || cur.decision_note || '').slice(0, 4000), now];
      if (rule.to === 'superseded') { sets.push('superseded_at = ?'); args.push(now); }
      args.push(id);
      d.run('UPDATE decisions SET ' + sets.join(', ') + ' WHERE id = ?', args);
      return getDecision(id);
    });
  }

  function resolveDecision(id, input = {}) {
    const cur = getDecision(id);
    if (!cur) throw new Error('决策不存在: ' + id);
    assertTaskNotDoneForDecision(cur.task_id, 'confirm');
    if (cur.status === 'resolved') return cur;
    if (cur.status === 'superseded') throw Object.assign(new Error('决策依据已变化，请重新创建决策'), { code: 'ECONFLICT' });
    if (!OPEN_DECISION_STATES.includes(cur.status)) throw new Error('当前状态不能确认: ' + cur.status);
    const option = resolveDecisionOption(cur, input.optionId, input.note);
    const now = nowIso();
    const result = conn().run(
      `UPDATE decisions SET status = 'resolved', selected_option_id = ?, decision_note = ?,
        handoff_id = ?, target_session_id = COALESCE(target_session_id, ?),
        decided_at = ?, updated_at = ? WHERE id = ? AND status IN ${OPEN_DECISION_SQL}`,
      [option.id, option.note, input.handoffId || null, input.targetSessionId || null, now, now, id]
    );
    if (!result.changes) throw new Error('决策已结束，请刷新后核对');
    return getDecision(id);
  }

  function confirmPlanChoices(taskId, reviewId, answers) {
    return conn().tx(() => {
      const task = requireTask(taskId);
      assertTaskNotDoneForDecision(taskId, 'confirm');
      const review = listArtifacts(taskId, { kind: 'plan_review', limit: 1 })[0];
      const ctx = getTaskContext(taskId);
      const version = ctx?.version || 0;
      if (!reviewId || review?.id !== reviewId || review.meta.state !== 'needs_decision'
        || version !== review.meta.context_version || task.archived_at || task.merged_into
        || task.runtime_state !== 'active' || openTurnsForTask(taskId).length) {
        throw new Error('审阅或任务已变化，请刷新后核对');
      }
      const cards = listDecisions(taskId, 200).filter((d) => OPEN_DECISION_STATES.includes(d.status));
      if (!cards.length || cards.length !== task.open_decision_count || cards.some((d) =>
        d.evidence.plan_review_artifact_id !== reviewId || d.context_version !== version
        || d.requirement_hash !== review.meta.requirement_hash || d.status !== 'pending')) {
        throw new Error('只可一起确认同轮、待处理的方案决定');
      }
      if (!Array.isArray(answers) || answers.length !== cards.length) throw new Error('请答完全部问题');
      const additions = [];
      for (const card of cards) {
        const answer = answers.find((a) => a?.id === card.id);
        if (!answer?.optionId) throw new Error('请核对选项：' + card.question);
        if (answer.optionId === CUSTOM_DECISION_OPTION_ID && !String(answer.note || '').trim()) {
          throw new Error('请填写自定义说明：' + card.question);
        }
        const choice = resolveDecisionOption(card, answer.optionId, String(answer.note || '').trim());
        const label = choice.custom ? choice.note
          : choice.label + (choice.note.trim() ? '（补充：' + choice.note.trim() + '）' : '');
        const key = card.evidence.rule_key || ruleKey(card.question) || card.id;
        if (additions.some((item) => item.key === key)) throw new Error('同一口径有不同问题，请先核对');
        additions.push({
          id: card.id, key, question: card.question, answer: label, version: version + 1, reviewId,
          ...(card.evidence?.verification_question_id ? { verification_question_id: card.evidence.verification_question_id } : {})
        });
        resolveDecision(card.id, { optionId: choice.id, note: choice.note });
      }
      const previous = ctx?.structured || {};
      const rules = mergeRules(previous.plan_rules || [], additions);
      const base = previous.plan_base ?? (ctx?.body || task.brief || task.payload?.text || task.title);
      const text = renderRules(base, rules);
      if (text.length > 200000) throw new Error('共识过长，请先整理后重审');
      return saveTaskContext(taskId, {
        body: text, structured: { ...previous, plan_base: base, plan_rules: rules },
        source: 'plan-review:' + reviewId, expectedVersion: version, requirementHash: review.meta.requirement_hash
      });
    });
  }

  function confirmDecision(id, input = {}) {
    const cur = getDecision(id);
    if (!cur) throw new Error('决策不存在: ' + id);
    assertTaskNotDoneForDecision(cur.task_id, 'confirm');
    const boundId = cur.target_session_id || null;
    if (boundId && input.targetSessionId && String(input.targetSessionId) !== String(boundId)) {
      throw new Error('决策已绑定原目标 Session，不能改用其他 Session');
    }
    if (cur.status === 'resolved') {
      return {
        decision: cur,
        handoff: cur.handoff_id ? getHandoff(cur.handoff_id) : null,
        context: getTaskContext(cur.task_id),
        created: false
      };
    }
    if (cur.status === 'superseded') throw Object.assign(new Error('决策依据已变化，请重新创建决策'), { code: 'ECONFLICT' });
    if (!OPEN_DECISION_STATES.includes(cur.status)) throw new Error('当前状态不能确认: ' + cur.status);
    const option = resolveDecisionOption(cur, input.optionId, input.note);
    const task = getTask(cur.task_id);
    if (!task) throw new Error('任务不存在');

    const targetId = boundId || (input.targetSessionId ? String(input.targetSessionId) : null);
    const target = targetId ? getSession(targetId) : null;
    if (targetId && !target) throw new Error('目标 Session 已不存在，可改为仅写入需求共识，或重新选择会话');
    if (target && target.task_id !== cur.task_id) throw new Error('目标 Session 不属于这个任务');

    const ctx = getTaskContext(cur.task_id);
    if ((ctx ? ctx.version : 0) !== cur.context_version) {
      throw Object.assign(new Error('决策依据已变化，请重新创建决策'), { code: 'ECONFLICT' });
    }
    const reqHash = String(input.requirementHash || '');
    if (reqHash && cur.requirement_hash && reqHash !== cur.requirement_hash) {
      throw Object.assign(new Error('需求已变化，请重新创建决策'), { code: 'ECONFLICT' });
    }
    const reviewId = cur.evidence?.plan_review_artifact_id;
    if (reviewId && task.open_decision_count > 1) {
      const siblings = conn().all(
        `SELECT status FROM decisions WHERE task_id = ? AND status IN ${OPEN_DECISION_SQL}
          AND json_extract(evidence, '$.plan_review_artifact_id') = ?`, [task.id, reviewId]
      );
      if (siblings.length > 1) {
        throw new Error(siblings.some((d) => d.status !== 'pending')
          ? '同轮有暂缓或待补证的事项，请先重新打开，再一起确认'
          : '同轮有多项方案决定，请在 Cabinet 一起确认');
      }
    }

    const material = buildDecisionMaterial({ task, decision: { ...cur, selected_option_id: option.id, decision_note: option.note } });
    const key = crypto.createHash('sha256').update([
      'decision', cur.id, option.id, String(cur.context_version), String(targetId || 'context-only'), material.hash
    ].join('|')).digest('hex');
    const existing = target ? getHandoffByKey(key) : null;
    if (existing && ['sending', 'unknown'].includes(existing.status)) {
      throw Object.assign(new Error('续办投递状态不确定，不能重复发送；请人工核对目标 Session'), { code: 'EUNCERTAIN', handoff: existing });
    }
    if (existing && existing.status === 'delivered' && existing.role === target.role) {
      resolveDecision(id, { optionId: option.id, note: option.note, handoffId: existing.id, targetSessionId: targetId });
      return { decision: getDecision(id), handoff: existing, context: ctx, created: false };
    }

    return conn().tx(() => {
      assertTaskNotDoneForDecision(cur.task_id, 'confirm');
      let handoff = existing;
      if (target && (!handoff || handoff.status === 'failed')) {
        handoff = createHandoff({
          taskId: cur.task_id, role: target.role, targetSessionId: target.id, targetAgent: target.agent,
          materialHash: material.hash, body: material.body, refs: material.refs, idempotencyKey: key, status: 'created'
        });
      }
      const nextBody = [
        ctx?.body || '', '', '## 决策 ' + cur.id, '- 问题：' + cur.question,
        '- 选择：' + (option.custom ? option.note : option.label),
        !option.custom && option.note.trim() ? '- 依据：' + option.note.trim() : ''
      ].filter(Boolean).join('\n');
      const prevStructured = ctx?.structured && typeof ctx.structured === 'object' ? { ...ctx.structured } : {};
      if (cur.evidence?.verification_question_id || prevStructured.plan_rules?.length) {
        const answerLabel = option.custom ? option.note
          : option.label + (option.note.trim() ? '（补充：' + option.note.trim() + '）' : '');
        prevStructured.plan_rules = mergeRules(prevStructured.plan_rules || [], [{
          id: cur.id, key: cur.evidence?.rule_key || ruleKey(cur.question) || cur.id,
          question: cur.question, answer: answerLabel, version: (ctx ? ctx.version : 0) + 1,
          ...(cur.evidence?.verification_question_id ? { verification_question_id: cur.evidence.verification_question_id } : {})
        }]);
      }
      const context = saveTaskContext(cur.task_id, {
        body: nextBody, structured: prevStructured, expectedVersion: cur.context_version,
        source: 'decision:' + cur.id, skipDecisionSupersede: true, requirementHash: cur.requirement_hash
      });
      const vid = cur.evidence?.verification_id;
      const otherOpen = vid
        ? listDecisions(cur.task_id, 200).some((x) =>
          x.id !== id && OPEN_DECISION_STATES.includes(x.status) && x.evidence?.verification_id === vid)
        : true;
      supersedeOpenDecisions(cur.task_id, context ? context.version : 0, id);
      if (vid && !otherOpen) conn().run('UPDATE tasks SET verify_blocked = 0, updated_at = ? WHERE id = ?', [nowIso(), cur.task_id]);
      resolveDecision(id, {
        optionId: option.id, note: option.note, handoffId: handoff ? handoff.id : null, targetSessionId: targetId
      });
      return {
        decision: getDecision(id), handoff: handoff ? getHandoff(handoff.id) : null, context, created: true
      };
    });
  }

  function supersedeOpenDecisions(taskId, version, exceptId = null) {
    const d = conn();
    const now = nowIso();
    const args = [now, now, taskId, Number(version || 0)];
    let sql = `UPDATE decisions SET status = 'superseded', superseded_at = ?, updated_at = ?
      WHERE task_id = ? AND status IN ${OPEN_DECISION_SQL} AND context_version < ?`;
    if (exceptId) { sql += ' AND id <> ?'; args.push(exceptId); }
    d.run(sql, args);
    return d.get('SELECT COUNT(*) AS c FROM decisions WHERE task_id = ? AND status = ?', [taskId, 'superseded'])?.c || 0;
  }

  // ---------- 2A：受控审理授权与案例 ----------

  const rowToReviewPolicy = (r) => (r ? {
    id: r.id, task_id: r.task_id, version: Number(r.version || 1),
    auto_close: Number(r.auto_close || 0) === 1,
    max_rounds: Number(r.max_rounds || 1),
    max_minutes: Number(r.max_minutes || 120),
    max_cost: r.max_cost == null ? null : Number(r.max_cost),
    require_diff: Number(r.require_diff || 0) === 1,
    require_test: Number(r.require_test || 0) === 1,
    require_cabinet_test: Number(r.require_cabinet_test || 0) === 1,
    acceptance: r.acceptance || '',
    acceptance_items: parseJson(r.acceptance_items, []),
    allowed_actions: parseJson(r.allowed_actions, []) || [],
    revoked_at: r.revoked_at ?? null,
    created_at: r.created_at
  } : null);

  const latestReviewPolicy = (taskId) => (taskId
    ? rowToReviewPolicy(conn().get('SELECT * FROM review_policies WHERE task_id = ? ORDER BY version DESC, created_at DESC LIMIT 1', [taskId]))
    : null);

  const listReviewPolicies = (taskId) => (taskId
    ? conn().all('SELECT * FROM review_policies WHERE task_id = ? ORDER BY version DESC', [taskId]).map(rowToReviewPolicy)
    : []);

  function createReviewPolicy(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const version = (latestReviewPolicy(taskId)?.version || 0) + 1;
    const entered = Array.isArray(input.acceptanceItems)
      ? input.acceptanceItems : String(input.acceptance || '').split(/\r?\n/);
    const items = entered.map((text) => String(text || '').trim()).filter(Boolean);
    if (items.length > 30 || items.some((text) => text.length > 500)) {
      throw new Error('每项验收标准最多 500 字，最多 30 项');
    }
    conn().run(
      `INSERT INTO review_policies
         (id, task_id, version, auto_close, max_rounds, max_minutes, max_cost,
          require_diff, require_test, require_cabinet_test, acceptance, acceptance_items, allowed_actions, revoked_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [shortId('rpol_'), taskId, version, input.autoClose ? 1 : 0,
        Math.max(1, Number(input.maxRounds || 1)), Math.max(1, Number(input.maxMinutes || 120)),
        input.maxCost == null ? null : Number(input.maxCost),
        input.requireDiff === false ? 0 : 1, input.requireTest === false ? 0 : 1,
        input.requireCabinetTest === true ? 1 : 0,
        (items.length ? items.join('\n') : String(input.acceptance || '')).slice(0, 8000),
        JSON.stringify(items.map((text, i) => ({ id: 'a' + (i + 1), text }))),
        JSON.stringify(Array.isArray(input.allowedActions) ? input.allowedActions : ['read', 'test']),
        null, nowIso()]
    );
    return latestReviewPolicy(taskId);
  }

  function revokeReviewPolicy(id) {
    const row = conn().get('SELECT * FROM review_policies WHERE id = ?', [id]);
    if (!row) throw new Error('审理授权不存在: ' + id);
    conn().run('UPDATE review_policies SET revoked_at = ? WHERE id = ?', [nowIso(), id]);
    return latestReviewPolicy(row.task_id);
  }

  const rowToReviewCase = (r) => (r ? {
    id: r.id, task_id: r.task_id, policy_id: r.policy_id ?? null,
    policy_version: Number(r.policy_version || 0), requirement_hash: r.requirement_hash || '',
    context_version: Number(r.context_version || 0), status: r.status || 'waiting_decision',
    checks: parseJson(r.checks, {}) || {}, evidence_ids: parseJson(r.evidence_ids, []) || [],
    acceptance: r.acceptance || '', acceptance_checks: parseJson(r.acceptance_checks, {}),
    decision: r.decision || '', reason: r.reason || '',
    usage: parseJson(r.usage, {}) || {}, reported: Number(r.reported || 0) === 1,
    report_note: r.report_note || '', rounds: Number(r.rounds || 0),
    started_at: r.started_at ?? null, closed_at: r.closed_at ?? null,
    created_at: r.created_at, updated_at: r.updated_at
  } : null);

  const getReviewCase = (id) => (id ? rowToReviewCase(conn().get('SELECT * FROM review_cases WHERE id = ?', [id])) : null);
  const latestReviewCase = (taskId) => (taskId
    ? rowToReviewCase(conn().get('SELECT * FROM review_cases WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', [taskId]))
    : null);

  function listReviewCases(taskId, limit = 20) {
    if (!taskId) return [];
    return conn().all('SELECT * FROM review_cases WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, clampLimit(limit, 20, 100)]).map(rowToReviewCase);
  }

  function createReviewCase(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const id = shortId('rcase_');
    const now = nowIso();
    const status = String(input.status || 'waiting_decision');
    const contextVersion = Number(input.contextVersion || 0);
    conn().run(
      `INSERT INTO review_cases
         (id, task_id, policy_id, policy_version, requirement_hash, context_version,
          status, checks, evidence_ids, acceptance, decision, reason, rounds,
          started_at, closed_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, input.policyId || null, Number(input.policyVersion || 0),
        String(input.requirementHash || ''), contextVersion, status,
        JSON.stringify(input.checks || {}), JSON.stringify(input.evidenceIds || []),
        String(input.acceptance || ''), String(input.decision || ''), String(input.reason || ''),
        Number(input.rounds || 0), input.startedAt || (status === 'running' ? now : null),
        input.closedAt || null, now, now]
    );
    if (!['cancelled', 'superseded'].includes(status) && contextVersion > 0) {
      conn().run(
        `UPDATE review_cases SET status = 'superseded', decision = 'superseded', reason = ?, closed_at = ?, updated_at = ?
          WHERE task_id = ? AND id <> ? AND context_version < ? AND status IN (${ACTIVE_REVIEW_STATES})`,
        ['共识已更新，由新审理 ' + id + ' 替代', now, now, taskId, id, contextVersion]
      );
    }
    conn().run('UPDATE tasks SET updated_at = ? WHERE id = ?', [now, taskId]);
    return getReviewCase(id);
  }

  function reviewBlocksCompletion(taskId) {
    const active = conn().get(
      `SELECT 1 AS pending FROM review_cases WHERE task_id = ? AND status IN (${ACTIVE_REVIEW_STATES}) LIMIT 1`, [taskId]
    );
    const policy = latestReviewPolicy(taskId);
    return !!active || !!(policy && !policy.revoked_at);
  }

  function waiveReviewForCompletion(taskId, note) {
    const now = nowIso();
    const result = conn().run(
      `UPDATE review_cases SET status = 'cancelled', decision = 'waived', reason = ?, closed_at = ?, updated_at = ?
        WHERE task_id = ? AND status IN (${ACTIVE_REVIEW_STATES})`, [note, now, now, taskId]
    );
    if (result.changes) return;
    const policy = latestReviewPolicy(taskId);
    createReviewCase({
      taskId, policyId: policy?.id, policyVersion: policy?.version, contextVersion: getTaskContext(taskId)?.version,
      acceptance: policy?.acceptance, status: 'cancelled', decision: 'waived', reason: note, closedAt: now
    });
  }

  function completeFromReview(reviewId) {
    const review = getReviewCase(reviewId);
    if (!review || review.status !== 'closed' || review.decision !== 'approved') {
      throw new Error('任务需要一条已通过的审理');
    }
    const task = patch(review.task_id, { status: 'done' }, { approvedReviewId: review.id });
    const now = nowIso();
    conn().run(
      `UPDATE review_cases SET status = 'superseded', decision = 'superseded', reason = ?, closed_at = ?, updated_at = ?
        WHERE task_id = ? AND id <> ? AND status IN (${ACTIVE_REVIEW_STATES})`,
      ['任务已通过另一条审理 ' + review.id, now, now, review.task_id, review.id]
    );
    return task;
  }

  function listOpenReviewCases(limit = 200, { all = false } = {}) {
    return conn().all(
      `SELECT r.*, t.title AS task_title, t.seq_no AS task_seq_no, t.project, t.priority, t.runtime_state
         FROM review_cases r JOIN tasks t ON t.id = r.task_id
        WHERE r.status IN ('waiting_decision','blocked','paused')
          AND t.archived_at IS NULL AND t.merged_into IS NULL AND t.status <> 'done'
        ORDER BY r.updated_at DESC, r.created_at DESC, r.id DESC${all ? '' : ' LIMIT ?'}`,
      all ? [] : [clampLimit(limit, 200, 500)]
    ).map((r) => ({
      ...rowToReviewCase(r),
      task_title: r.task_title || '', task_no: seqLabel(r.task_seq_no),
      project: r.project || '', priority: r.priority || '', runtime_state: r.runtime_state || 'active'
    }));
  }

  const REVIEW_UPDATE_SPECS = [
    ['status', 'status', (v) => String(v)],
    ['checks', 'checks', (v) => JSON.stringify(v || {})],
    ['evidenceIds', 'evidence_ids', (v) => JSON.stringify(v || [])],
    ['acceptance', 'acceptance', (v) => String(v || '')],
    ['acceptanceChecks', 'acceptance_checks', (v) => JSON.stringify(v)],
    ['decision', 'decision', (v) => String(v || '')],
    ['reason', 'reason', (v) => String(v || '').slice(0, 4000)],
    ['rounds', 'rounds', (v) => Number(v || 0)],
    ['usage', 'usage', (v) => JSON.stringify(v || {})],
    ['reported', 'reported', (v) => (v ? 1 : 0)],
    ['reportNote', 'report_note', (v) => String(v || '').slice(0, 4000)],
    ['startedAt', 'started_at', (v) => v || null],
    ['closedAt', 'closed_at', (v) => v || null]
  ];

  function updateReviewCase(id, fields = {}) {
    if (!getReviewCase(id)) throw new Error('审理案例不存在: ' + id);
    updateByMap('review_cases', id, REVIEW_UPDATE_SPECS, fields);
    return getReviewCase(id);
  }

  function setTaskRuntimeState(taskId, state, note = '') {
    const t = requireTask(taskId);
    if (!['active', 'paused', 'taken_over'].includes(state)) throw new Error('非法任务运行状态: ' + state);
    const now = nowIso();
    conn().run(
      'UPDATE tasks SET runtime_state = ?, runtime_note = ?, runtime_updated_at = ?, updated_at = ? WHERE id = ?',
      [state, String(note || '').slice(0, 2000), now, now, taskId]
    );
    return getTask(t.id);
  }

  function listOpenDecisions(limit = 200, { all = false } = {}) {
    return conn().all(
      `SELECT d.*, t.title AS task_title, t.seq_no AS task_seq_no, t.project, t.project_id, t.priority, t.status AS task_status,
              t.runtime_state, t.archived_at, t.merged_into
         FROM decisions d JOIN tasks t ON t.id = d.task_id
        WHERE d.status IN ${OPEN_DECISION_SQL}
          AND t.status <> 'done' AND t.archived_at IS NULL AND t.merged_into IS NULL
        ORDER BY t.priority, d.created_at DESC, d.id DESC${all ? '' : ' LIMIT ?'}`,
      all ? [] : [clampLimit(limit, 200, 500)]
    ).map((r) => ({
      ...rowToDecision(r),
      task_title: r.task_title, task_no: seqLabel(r.task_seq_no), project: r.project, project_id: r.project_id,
      priority: r.priority, task_status: r.task_status, runtime_state: r.runtime_state
    }));
  }

  function reportReviewCase(id, { reported = true, note = '', usage = null } = {}) {
    return updateReviewCase(id, { reported, reportNote: note, ...(usage ? { usage } : {}) });
  }

  return {
    createHandoff, getHandoff, claimHandoff, releaseHandoff, getHandoffByKey, listHandoffs, updateHandoff, recoverHandoffs,
    rowToDecision, cancelOpenDecisions,
    createDecision, getDecision, listDecisions, transitionDecision, resolveDecision,
    confirmDecision, confirmPlanChoices, supersedeOpenDecisions,
    latestReviewPolicy, listReviewPolicies, createReviewPolicy, revokeReviewPolicy,
    createReviewCase, getReviewCase, latestReviewCase, listReviewCases, listOpenReviewCases, updateReviewCase,
    reviewBlocksCompletion, waiveReviewForCompletion, completeFromReview,
    setTaskRuntimeState, listOpenDecisions, reportReviewCase
  };
}
