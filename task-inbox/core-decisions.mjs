// core-decisions.mjs — 交接（Handoff）、人工决策卡与受控审理授权/案例。
import crypto from 'node:crypto';
import { ROLES, CUSTOM_DECISION_OPTION_ID, buildDecisionMaterial } from './collaboration.mjs';
import { mergeRules, ruleKey, renderRules } from './plan-rules.mjs';
import { redactSecrets } from './redact.mjs';

// 开放决策只有这三种状态。任务一旦结案，它们必须一起关闭；已 resolved /
// superseded / cancelled 的记录保留原状态，作为历史。
export const OPEN_DECISION_STATES = ['pending', 'needs_evidence', 'deferred'];
export const OPEN_DECISION_SQL = '(' + OPEN_DECISION_STATES.map((s) => "'" + s + "'").join(',') + ')';

export function createDecisionStore({
  conn, nowIso, shortId, parseJson, seqLabel,
  getTask, requireTask, patch, openTurnsForTask, emitTaskActivity,
  getSession, getTurn, listArtifacts, getTaskContext, saveTaskContext,
  DECISION_STATUSES
}) {
  // ---------- 1C-1：固定材料交接 ----------

  function rowToHandoff(r) {
    if (!r) return null;
    return {
      id: r.id,
      task_id: r.task_id,
      role: r.role,
      target_session_id: r.target_session_id,
      target_agent: r.target_agent || '',
      material_hash: r.material_hash,
      body: r.body || '',
      refs: parseJson(r.refs, {}) || {},
      idempotency_key: r.idempotency_key,
      status: r.status || 'created',
      turn_id: r.turn_id ?? null,
      external_ref: r.external_ref ?? null,
      receipt: r.receipt || '',
      error: r.error || '',
      created_at: r.created_at,
      updated_at: r.updated_at,
      delivered_at: r.delivered_at ?? null
    };
  }

  function getHandoff(id) {
    if (!id) return null;
    return rowToHandoff(conn().get('SELECT * FROM handoffs WHERE id = ?', [id]));
  }

  function getHandoffByKey(key) {
    if (!key) return null;
    return rowToHandoff(conn().get('SELECT * FROM handoffs WHERE idempotency_key = ?', [key]));
  }

  function listHandoffs(taskId, limit = 50) {
    if (!taskId) return [];
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    return conn().all(
      'SELECT * FROM handoffs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, n]
    ).map(rowToHandoff);
  }

  function createHandoff(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const key = String(input.idempotencyKey || '').trim();
    if (!key) throw new Error('交接缺少幂等键');
    const existing = getHandoffByKey(key);
    if (existing && existing.status !== 'failed') return existing;
    // failed 只有在确认没有 Turn 时才是「未发送」；带 turn_id 的失败可能
    // 已经把材料送出去了，不能借 createHandoff 重置后重发。
    if (existing && existing.status === 'failed' && !existing.turn_id) {
      conn().run(
        `UPDATE handoffs SET role = ?, target_session_id = ?, target_agent = ?,
          material_hash = ?, body = ?, refs = ?, status = 'created', turn_id = NULL,
          external_ref = NULL, receipt = '', error = '', updated_at = ?, delivered_at = NULL
          WHERE id = ?`,
        [String(input.role || ''), String(input.targetSessionId || ''), String(input.targetAgent || ''),
          String(input.materialHash || ''), redactSecrets(String(input.body || '')), JSON.stringify(input.refs || {}),
          nowIso(), existing.id]
      );
      return getHandoff(existing.id);
    }
    if (existing && existing.status === 'failed') return existing;
    const id = shortId('ho_');
    const now = nowIso();
    conn().run(
      `INSERT INTO handoffs
         (id, task_id, role, target_session_id, target_agent, material_hash, body, refs,
          idempotency_key, status, turn_id, external_ref, receipt, error,
          created_at, updated_at, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, String(input.role || ''), String(input.targetSessionId || ''),
        String(input.targetAgent || ''), String(input.materialHash || ''), redactSecrets(String(input.body || '')),
        JSON.stringify(input.refs || {}), key, String(input.status || 'created'),
        input.turnId || null, input.externalRef || null, String(input.receipt || ''),
        redactSecrets(String(input.error || '')), now, now, null]
    );
    return getHandoff(id);
  }

  /** 发送前抢占：只有 created 的交接能被本次请求发出去，避免并发重复投递。 */
  function claimHandoff(id) {
    const r = conn().run(
      "UPDATE handoffs SET status = 'sending', updated_at = ? WHERE id = ? "
      + "AND (status = 'created' OR (status = 'failed' AND turn_id IS NULL)) "
      + "AND NOT EXISTS (SELECT 1 FROM decisions d JOIN tasks t ON t.id = d.task_id "
      + "WHERE d.handoff_id = handoffs.id AND (t.status = 'done' OR d.status <> 'resolved'))",
      [nowIso(), id]
    );
    return Number(r.changes || 0) > 0;
  }

  /** 启动目标 Session 前失败（尚未创建 Turn）时释放抢占，允许同一决策重试。 */
  function releaseHandoff(id) {
    conn().run(
      "UPDATE handoffs SET status = 'created', updated_at = ? WHERE id = ? AND status = 'sending' AND turn_id IS NULL",
      [nowIso(), id]
    );
    return getHandoff(id);
  }

  function updateHandoff(id, fields = {}) {
    const cur = getHandoff(id);
    if (!cur) throw new Error('交接不存在: ' + id);
    const sets = ['updated_at = ?'];
    const args = [nowIso()];
    if (fields.status !== undefined) { sets.push('status = ?'); args.push(String(fields.status)); }
    if (fields.turnId !== undefined) { sets.push('turn_id = ?'); args.push(fields.turnId || null); }
    if (fields.externalRef !== undefined) { sets.push('external_ref = ?'); args.push(fields.externalRef || null); }
    if (fields.receipt !== undefined) { sets.push('receipt = ?'); args.push(String(fields.receipt || '').slice(0, 4000)); }
    if (fields.error !== undefined) { sets.push('error = ?'); args.push(String(fields.error || '').slice(0, 2000)); }
    if (fields.deliveredAt !== undefined) { sets.push('delivered_at = ?'); args.push(fields.deliveredAt || null); }
    args.push(id);
    conn().run('UPDATE handoffs SET ' + sets.join(', ') + ' WHERE id = ?', args);
    return getHandoff(id);
  }

  /**
  * H4：重启后核对投递状态。sending 或 failed+turn_id 说明材料可能已经
  * 发出；只有 turn completed 才能收成 delivered，其余保持 unknown，禁止自动重发。
  */
  function recoverHandoffs() {
    const d = conn();
    const rows = d.all(
      "SELECT * FROM handoffs WHERE status = 'sending' OR (status = 'failed' AND turn_id IS NOT NULL)"
    );
    let changed = 0;
    for (const r of rows) {
      const turn = r.turn_id ? getTurn(r.turn_id) : null;
      if (turn && turn.status === 'completed') {
        d.run(
          `UPDATE handoffs SET status = 'delivered', receipt = ?, delivered_at = ?, updated_at = ?
            WHERE id = ?`,
          [JSON.stringify({ turn_id: turn.id, status: turn.status }), nowIso(), nowIso(), r.id]
        );
      } else {
        d.run(
          `UPDATE handoffs SET status = 'unknown', error = ?, updated_at = ? WHERE id = ?`,
          ['Cabinet 重启，投递回执/执行状态待核对；不自动重发', nowIso(), r.id]
        );
      }
      changed++;
    }
    return changed;
  }

  // ---------- 1C-2：人工决策卡 ----------

  /**
  * done 任务不能再产生决策动作。显式把任务退回 todo/doing 后，status 不再是
  * done，才会重新放行 —— 旧决策也不会复活，只能新建。
  *
  * 放在写事务内调用，避免「队列/并发请求先读到 todo、随后任务被结案」的窗口。
  */
  function assertTaskNotDoneForDecision(taskId, action) {
    const row = conn().get('SELECT status FROM tasks WHERE id = ?', [String(taskId || '')]);
    if (!row) throw new Error('任务不存在: ' + taskId);
    if (row.status !== 'done') return row;
    const verb = action === 'create' ? '新建决策'
      : action === 'transition' ? '重开或续办旧决策'
        : '确认或续办旧决策';
    const err = new Error('任务已完成，不能' + verb + '；如需继续，请先重新打开任务');
    err.code = 'ETASKDONE';
    throw err;
  }

  // 调用方在完成或重开任务的事务里执行。旧库仅在任务重开时清理遗留项。
  function cancelOpenDecisions(taskId, reason) {
    const now = nowIso();
    conn().run(
      `UPDATE decisions SET status = 'cancelled', updated_at = ?,
         decision_note = COALESCE(decision_note, '') || CASE WHEN decision_note <> '' THEN char(10) ELSE '' END || ?
       WHERE task_id = ? AND status IN ${OPEN_DECISION_SQL}`,
      [now, '[自动取消 ' + now + '] ' + reason, taskId]
    );
  }

  function rowToDecision(r) {
    if (!r) return null;
    return {
      id: r.id,
      task_id: r.task_id,
      question: r.question,
      options: parseJson(r.options, []) || [],
      evidence: parseJson(r.evidence, {}) || {},
      recommendation: r.recommendation || '',
      context_version: Number(r.context_version || 0),
      requirement_hash: r.requirement_hash || '',
      target_session_id: r.target_session_id ?? null,
      status: r.status || 'pending',
      selected_option_id: r.selected_option_id ?? null,
      decision_note: r.decision_note || '',
      handoff_id: r.handoff_id ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at,
      decided_at: r.decided_at ?? null,
      superseded_at: r.superseded_at ?? null
    };
  }

  function normalizeOptions(options) {
    const list = Array.isArray(options) ? options : [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      const o = typeof raw === 'string' ? { label: raw } : (raw || {});
      let id = String(o.id || ('o' + (i + 1))).trim();
      if (seen.has(id)) id = 'o' + (i + 1);
      seen.add(id);
      const label = String(o.label || o.text || '').trim();
      if (!label) continue;
      out.push({ id, label, impact: String(o.impact || '').trim() });
    }
    return out;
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
      // 与写入同一事务：避免队列/并发在任务刚结案时又插进一张待决策。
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

  function getDecision(id) {
    if (!id) return null;
    return rowToDecision(conn().get('SELECT * FROM decisions WHERE id = ?', [id]));
  }

  function listDecisions(taskId, limit = 50) {
    if (!taskId) return [];
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    return conn().all(
      'SELECT * FROM decisions WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, n]
    ).map(rowToDecision);
  }

  function transitionDecision(id, action, note = '') {
    const d = conn();
    return d.tx(() => {
      const cur = getDecision(id);
      if (!cur) throw new Error('决策不存在: ' + id);
      if (['resolved', 'superseded', 'cancelled'].includes(cur.status)) {
        throw new Error('决策已结束，不能继续变更: ' + cur.status);
      }
      const map = {
        needs_evidence: { from: ['pending'], to: 'needs_evidence' },
        defer: { from: ['pending', 'needs_evidence'], to: 'deferred' },
        reopen: { from: ['needs_evidence', 'deferred'], to: 'pending' },
        cancel: { from: ['pending', 'needs_evidence', 'deferred'], to: 'cancelled' },
        supersede: { from: ['pending', 'needs_evidence', 'deferred'], to: 'superseded' }
      };
      const rule = map[action];
      if (!rule) throw new Error('未知决策动作: ' + action);
      // 任务已结案时只允许显式 cancel 收尾；reopen 等「续办」必须先重开任务。
      // 检查与 UPDATE 同事务，避免并发结案后把 cancelled 的旧决策又改回 open。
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

  function resolveDecision(id, input = {}) {
    const cur = getDecision(id);
    if (!cur) throw new Error('决策不存在: ' + id);
    assertTaskNotDoneForDecision(cur.task_id, 'confirm');
    if (cur.status === 'resolved') return cur;
    if (cur.status === 'superseded') {
      const err = new Error('决策依据已变化，请重新创建决策');
      err.code = 'ECONFLICT';
      throw err;
    }
    if (!OPEN_DECISION_STATES.includes(cur.status)) {
      throw new Error('当前状态不能确认: ' + cur.status);
    }
    const option = resolveDecisionOption(cur, input.optionId, input.note);
    const now = nowIso();
    const result = conn().run(
      `UPDATE decisions SET status = 'resolved', selected_option_id = ?, decision_note = ?,
        handoff_id = ?, target_session_id = COALESCE(target_session_id, ?),
        decided_at = ?, updated_at = ? WHERE id = ? AND status IN ${OPEN_DECISION_SQL}`,
      [option.id, option.note, input.handoffId || null,
        input.targetSessionId || null, now, now, id]
    );
    if (!result.changes) throw new Error('决策已结束，请刷新后核对');
    return getDecision(id);
  }

  // 同一份审阅的取舍只推进一次共识，不逐题投递规划会话。
  function confirmPlanChoices(taskId, reviewId, answers) {
    const db = conn();
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = requireTask(taskId);
      assertTaskNotDoneForDecision(taskId, 'confirm');
      const review = listArtifacts(taskId, {kind:'plan_review', limit:1})[0];
      const ctx = getTaskContext(taskId);
      const version = ctx?.version || 0;
      if (!reviewId || review?.id !== reviewId || review.meta.state !== 'needs_decision'
          || version !== review.meta.context_version || task.archived_at || task.merged_into
          || task.runtime_state !== 'active' || openTurnsForTask(taskId).length) {
        throw new Error('审阅或任务已变化，请刷新后核对');
      }
      const cards = listDecisions(taskId, 200).filter(d => OPEN_DECISION_STATES.includes(d.status));
      if (!cards.length || cards.length !== task.open_decision_count || cards.some(d =>
          d.evidence.plan_review_artifact_id !== reviewId || d.context_version !== version
          || d.requirement_hash !== review.meta.requirement_hash || d.status !== 'pending')) {
        throw new Error('只可一起确认同轮、待处理的方案决定');
      }
      if (!Array.isArray(answers) || answers.length !== cards.length) throw new Error('请答完全部问题');
      const additions = [];
      for (const card of cards) {
        const answer = answers.find(a => a?.id === card.id);
        if (!answer || !answer.optionId) throw new Error('请核对选项：' + card.question);
        if (answer.optionId === CUSTOM_DECISION_OPTION_ID && !String(answer.note || '').trim()) {
          throw new Error('请填写自定义说明：' + card.question);
        }
        const choice = resolveDecisionOption(card, answer.optionId, String(answer.note || '').trim());
        const label = choice.custom ? choice.note
          : choice.label + (choice.note.trim() ? '（补充：' + choice.note.trim() + '）' : '');
        const key = card.evidence.rule_key || ruleKey(card.question) || card.id;
        if (additions.some(item => item.key === key)) throw new Error('同一口径有不同问题，请先核对');
        additions.push({
          id: card.id, key, question: card.question, answer: label, version: version + 1, reviewId,
          ...(card.evidence?.verification_question_id ? { verification_question_id: card.evidence.verification_question_id } : {})
        });
        resolveDecision(card.id, {optionId:choice.id, note:choice.note});
      }
      // 只替换本模块生成的口径段。历史共识按版本保留，手工改写的正文不裁剪。
      const previous = ctx?.structured || {};
      const rules = mergeRules(previous.plan_rules || [], additions);
      const base = previous.plan_base ?? (ctx?.body || task.brief || task.payload?.text || task.title);
      const text = renderRules(base, rules);
      if (text.length > 200000) throw new Error('共识过长，请先整理后重审');
      const context = saveTaskContext(taskId, {body:text,
        structured:{...previous, plan_base:base, plan_rules:rules},
        source:'plan-review:' + reviewId, expectedVersion:version, requirementHash:review.meta.requirement_hash});
      db.exec('COMMIT');
      return context;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
  * 确认决策：决策状态、共识推进和（有目标时）待发送 Handoff 在同一事务里落盘。
  *
  * 三种去向：
  *   1. 没有目标 Session：只推进共识、记录决定；不生成 Handoff。
  *      后续任何新会话首轮都会带上这份共识。
  *   2. 已有目标（plan / dev）：Handoff 的 role 跟随目标会话角色。
  *   3. 调用方先按角色默认模型建好会话再传 targetSessionId。
  *
  * 创建时若已绑定目标，仍不允许改派到别的 Session（旧约束不变）。
  * 重复确认返回已有结果。
  */
  function confirmDecision(id, input = {}) {
    const cur = getDecision(id);
    if (!cur) throw new Error('决策不存在: ' + id);
    // 已结案不允许确认，包括「确认过但续办未发出去」的幂等重试 —— 那会绕过
    // 结案继续把旧决策投递给目标 Session。必须先显式重开任务。
    assertTaskNotDoneForDecision(cur.task_id, 'confirm');
    const boundId = cur.target_session_id || null;
    if (boundId && input.targetSessionId && String(input.targetSessionId) !== String(boundId)) {
      throw new Error('决策已绑定原目标 Session，不能改用其他 Session');
    }
    if (cur.status === 'resolved') {
      const handoff = cur.handoff_id ? getHandoff(cur.handoff_id) : null;
      return { decision: cur, handoff, context: getTaskContext(cur.task_id), created: false };
    }
    if (cur.status === 'superseded') {
      const err = new Error('决策依据已变化，请重新创建决策');
      err.code = 'ECONFLICT';
      throw err;
    }
    if (!OPEN_DECISION_STATES.includes(cur.status)) {
      throw new Error('当前状态不能确认: ' + cur.status);
    }
    const option = resolveDecisionOption(cur, input.optionId, input.note);
    const task = getTask(cur.task_id);
    if (!task) throw new Error('任务不存在');

    const targetId = boundId || (input.targetSessionId ? String(input.targetSessionId) : null);
    const target = targetId ? getSession(targetId) : null;
    if (targetId && !target) {
      throw new Error('目标 Session 已不存在，可改为仅写入需求共识，或重新选择会话');
    }
    if (target && target.task_id !== cur.task_id) throw new Error('目标 Session 不属于这个任务');

    const ctx = getTaskContext(cur.task_id);
    if ((ctx ? ctx.version : 0) !== cur.context_version) {
      const err = new Error('决策依据已变化，请重新创建决策');
      err.code = 'ECONFLICT';
      throw err;
    }
    const reqHash = String(input.requirementHash || '');
    if (reqHash && cur.requirement_hash && reqHash !== cur.requirement_hash) {
      const err = new Error('需求已变化，请重新创建决策');
      err.code = 'ECONFLICT';
      throw err;
    }
    // 外部单卡入口也不能让同轮的其余问题因版本前进而失效。
    const reviewId = cur.evidence?.plan_review_artifact_id;
    if (reviewId && task.open_decision_count > 1) {
      const siblings = conn().all(
        `SELECT status FROM decisions WHERE task_id = ? AND status IN ${OPEN_DECISION_SQL}
          AND json_extract(evidence, '$.plan_review_artifact_id') = ?`, [task.id, reviewId]);
      if (siblings.length > 1) {
        if (siblings.some(d => d.status !== 'pending')) {
          throw new Error('同轮有暂缓或待补证的事项，请先重新打开，再一起确认');
        }
        throw new Error('同轮有多项方案决定，请在 Cabinet 一起确认');
      }
    }

    const chosen = { ...cur, selected_option_id: option.id, decision_note: option.note };
    const material = buildDecisionMaterial({ task, decision: chosen });
    const key = crypto.createHash('sha256').update([
      'decision', cur.id, option.id, String(cur.context_version),
      String(targetId || 'context-only'), material.hash
    ].join('|')).digest('hex');
    const existing = target ? getHandoffByKey(key) : null;
    if (existing && ['sending', 'unknown'].includes(existing.status)) {
      const err = new Error('续办投递状态不确定，不能重复发送；请人工核对目标 Session');
      err.code = 'EUNCERTAIN';
      err.handoff = existing;
      throw err;
    }
    if (existing && existing.status === 'delivered' && existing.role === target.role) {
      resolveDecision(id, { optionId: option.id, note: option.note, handoffId: existing.id, targetSessionId: targetId });
      return { decision: getDecision(id), handoff: existing, context: ctx, created: false };
    }
    const d = conn();
    d.exec('BEGIN IMMEDIATE');
    try {
      // 拿到写锁后再核对一次：另一个进程可能在材料准备期间把任务结案。
      assertTaskNotDoneForDecision(cur.task_id, 'confirm');
      let handoff = existing;
      if (target && (!handoff || handoff.status === 'failed')) {
        handoff = createHandoff({
          taskId: cur.task_id, role: target.role, targetSessionId: target.id,
          targetAgent: target.agent, materialHash: material.hash,
          body: material.body, refs: material.refs,
          idempotencyKey: key, status: 'created'
        });
      }
      const nextBody = [ctx?.body || '', '', '## 决策 ' + cur.id, '- 问题：' + cur.question,
        '- 选择：' + (option.custom ? option.note : option.label),
        !option.custom && option.note.trim() ? '- 依据：' + option.note.trim() : '']
        .filter(Boolean).join('\n');
      const prevStructured = ctx?.structured && typeof ctx.structured === 'object' ? { ...ctx.structured } : {};
      if (cur.evidence?.verification_question_id || prevStructured.plan_rules?.length) {
        const answerLabel = option.custom ? option.note
          : option.label + (option.note.trim() ? '（补充：' + option.note.trim() + '）' : '');
        prevStructured.plan_rules = mergeRules(prevStructured.plan_rules || [], [{
          id: cur.id,
          key: cur.evidence?.rule_key || ruleKey(cur.question) || cur.id,
          question: cur.question,
          answer: answerLabel,
          version: (ctx ? ctx.version : 0) + 1,
          ...(cur.evidence?.verification_question_id ? { verification_question_id: cur.evidence.verification_question_id } : {})
        }]);
      }
      const context = saveTaskContext(cur.task_id, {
        body: nextBody, structured: prevStructured, expectedVersion: cur.context_version,
        source: 'decision:' + cur.id, skipDecisionSupersede: true,
        requirementHash: cur.requirement_hash
      });
      const vid = cur.evidence && cur.evidence.verification_id;
      const otherOpen = vid
        ? listDecisions(cur.task_id, 200).some((x) =>
          x.id !== id && OPEN_DECISION_STATES.includes(x.status)
          && x.evidence && x.evidence.verification_id === vid)
        : true;
      supersedeOpenDecisions(cur.task_id, context ? context.version : 0, id);
      // 这份查证提出的业务取舍都定完了：不再阻塞开工。
      if (vid && !otherOpen) {
        d.run('UPDATE tasks SET verify_blocked = 0, updated_at = ? WHERE id = ?',
          [nowIso(), cur.task_id]);
      }
      resolveDecision(id, {
        optionId: option.id, note: option.note, handoffId: handoff ? handoff.id : null, targetSessionId: targetId
      });
      d.exec('COMMIT');
      return {
        decision: getDecision(id), handoff: handoff ? getHandoff(handoff.id) : null,
        context, created: true
      };
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw e;
    }
  }

  function supersedeOpenDecisions(taskId, version, exceptId = null) {
    const d = conn();
    const open = ['pending', 'needs_evidence', 'deferred'];
    const args = [nowIso(), nowIso(), taskId, ...open];
    let sql = `UPDATE decisions SET status = 'superseded', superseded_at = ?, updated_at = ?
      WHERE task_id = ? AND status IN (${open.map(() => '?').join(',')})
        AND context_version < ?`;
    args.push(Number(version || 0));
    if (exceptId) { sql += ' AND id <> ?'; args.push(exceptId); }
    d.run(sql, args);
    return d.get('SELECT COUNT(*) AS c FROM decisions WHERE task_id = ? AND status = ?', [taskId, 'superseded'])?.c || 0;
  }

  // ---------- 2A：受控审理授权与案例 ----------

  function rowToReviewPolicy(r) {
    if (!r) return null;
    return {
      id: r.id, task_id: r.task_id, version: Number(r.version || 1),
      auto_close: Number(r.auto_close || 0) === 1,
      max_rounds: Number(r.max_rounds || 1),
      max_minutes: Number(r.max_minutes || 120),
      max_cost: r.max_cost === null || r.max_cost === undefined ? null : Number(r.max_cost),
      require_diff: Number(r.require_diff || 0) === 1,
      require_test: Number(r.require_test || 0) === 1,
      require_cabinet_test: Number(r.require_cabinet_test || 0) === 1,
      acceptance: r.acceptance || '',
      acceptance_items: parseJson(r.acceptance_items, []),
      allowed_actions: parseJson(r.allowed_actions, []) || [],
      revoked_at: r.revoked_at ?? null,
      created_at: r.created_at
    };
  }

  function latestReviewPolicy(taskId) {
    if (!taskId) return null;
    return rowToReviewPolicy(conn().get(
      'SELECT * FROM review_policies WHERE task_id = ? ORDER BY version DESC, created_at DESC LIMIT 1', [taskId]));
  }

  function listReviewPolicies(taskId) {
    if (!taskId) return [];
    return conn().all('SELECT * FROM review_policies WHERE task_id = ? ORDER BY version DESC', [taskId])
      .map(rowToReviewPolicy);
  }

  function createReviewPolicy(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const prev = latestReviewPolicy(taskId);
    const version = (prev ? prev.version : 0) + 1;
    const id = shortId('rpol_');
    const now = nowIso();
    const entered = Array.isArray(input.acceptanceItems)
      ? input.acceptanceItems : String(input.acceptance || '').split(/\r?\n/);
    const items = entered.map(text => String(text || '').trim()).filter(Boolean);
    if (items.length > 30 || items.some(text => text.length > 500)) {
      throw new Error('每项验收标准最多 500 字，最多 30 项');
    }
    const acceptanceItems = items.map((text, i) => ({ id: 'a' + (i + 1), text }));
    conn().run(
      `INSERT INTO review_policies
         (id, task_id, version, auto_close, max_rounds, max_minutes, max_cost,
          require_diff, require_test, require_cabinet_test, acceptance, acceptance_items, allowed_actions, revoked_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, version, input.autoClose ? 1 : 0,
        Math.max(1, Number(input.maxRounds || 1)), Math.max(1, Number(input.maxMinutes || 120)),
        input.maxCost === null || input.maxCost === undefined ? null : Number(input.maxCost),
        input.requireDiff === false ? 0 : 1, input.requireTest === false ? 0 : 1,
        input.requireCabinetTest === true ? 1 : 0,
        (items.length ? items.join('\n') : String(input.acceptance || '')).slice(0, 8000),
        JSON.stringify(acceptanceItems),
        JSON.stringify(Array.isArray(input.allowedActions) ? input.allowedActions : ['read', 'test']),
        null, now]
    );
    return latestReviewPolicy(taskId);
  }

  function revokeReviewPolicy(id) {
    const row = conn().get('SELECT * FROM review_policies WHERE id = ?', [id]);
    if (!row) throw new Error('审理授权不存在: ' + id);
    conn().run('UPDATE review_policies SET revoked_at = ? WHERE id = ?', [nowIso(), id]);
    return latestReviewPolicy(row.task_id);
  }

  function rowToReviewCase(r) {
    if (!r) return null;
    return {
      id: r.id, task_id: r.task_id, policy_id: r.policy_id ?? null,
      policy_version: Number(r.policy_version || 0),
      requirement_hash: r.requirement_hash || '',
      context_version: Number(r.context_version || 0),
      status: r.status || 'waiting_decision',
      checks: parseJson(r.checks, {}) || {},
      evidence_ids: parseJson(r.evidence_ids, []) || [],
      acceptance: r.acceptance || '',
      acceptance_checks: parseJson(r.acceptance_checks, {}),
      decision: r.decision || '',
      reason: r.reason || '',
      usage: parseJson(r.usage, {}) || {},
      reported: Number(r.reported || 0) === 1,
      report_note: r.report_note || '',
      rounds: Number(r.rounds || 0),
      started_at: r.started_at ?? null,
      closed_at: r.closed_at ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at
    };
  }

  function createReviewCase(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const id = shortId('rcase_');
    const now = nowIso();
    const status = String(input.status || 'waiting_decision');
    conn().run(
      `INSERT INTO review_cases
         (id, task_id, policy_id, policy_version, requirement_hash, context_version,
          status, checks, evidence_ids, acceptance, decision, reason, rounds,
          started_at, closed_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, input.policyId || null, Number(input.policyVersion || 0),
        String(input.requirementHash || ''), Number(input.contextVersion || 0),
        status, JSON.stringify(input.checks || {}),
        JSON.stringify(input.evidenceIds || []), String(input.acceptance || ''),
        String(input.decision || ''), String(input.reason || ''), Number(input.rounds || 0),
        input.startedAt || (status === 'running' ? now : null),
        input.closedAt || null, now, now]
    );
    const contextVersion = Number(input.contextVersion || 0);
    if (!['cancelled', 'superseded'].includes(status) && contextVersion > 0) {
      conn().run(
        `UPDATE review_cases SET status = 'superseded', decision = 'superseded', reason = ?, closed_at = ?, updated_at = ?
          WHERE task_id = ? AND id <> ? AND context_version < ? AND status IN (${activeReviewStates})`,
        ['共识已更新，由新审理 ' + id + ' 替代', now, now, taskId, id, contextVersion]
      );
    }
    conn().run('UPDATE tasks SET updated_at = ? WHERE id = ?', [now, taskId]);
    return getReviewCase(id);
  }

  function getReviewCase(id) {
    if (!id) return null;
    return rowToReviewCase(conn().get('SELECT * FROM review_cases WHERE id = ?', [id]));
  }

  const activeReviewStates = "'waiting_decision','blocked','paused','running'";

  function reviewBlocksCompletion(taskId) {
    const active = conn().get(
      `SELECT 1 AS pending FROM review_cases WHERE task_id = ? AND status IN (${activeReviewStates}) LIMIT 1`, [taskId]);
    const policy = latestReviewPolicy(taskId);
    return !!active || !!(policy && !policy.revoked_at);
  }

  function waiveReviewForCompletion(taskId, note) {
    const now = nowIso();
    const result = conn().run(
      `UPDATE review_cases SET status = 'cancelled', decision = 'waived', reason = ?, closed_at = ?, updated_at = ?
        WHERE task_id = ? AND status IN (${activeReviewStates})`, [note, now, now, taskId]);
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
        WHERE task_id = ? AND id <> ? AND status IN (${activeReviewStates})`,
      ['任务已通过另一条审理 ' + review.id, now, now, review.task_id, review.id]);
    return task;
  }

  function listOpenReviewCases(limit = 200, { all = false } = {}) {
    const n = Math.max(1, Math.min(500, Number(limit) || 200));
    return conn().all(
      `SELECT r.*, t.title AS task_title, t.seq_no AS task_seq_no, t.project, t.priority, t.runtime_state
         FROM review_cases r JOIN tasks t ON t.id = r.task_id
        WHERE r.status IN ('waiting_decision','blocked','paused')
          AND t.archived_at IS NULL AND t.merged_into IS NULL AND t.status <> 'done'
        ORDER BY r.updated_at DESC, r.created_at DESC, r.id DESC${all ? '' : ' LIMIT ?'}`,
      all ? [] : [n]
    ).map((r) => ({
      ...rowToReviewCase(r),
      task_title: r.task_title || '',
      task_no: seqLabel(r.task_seq_no),
      project: r.project || '',
      priority: r.priority || '',
      runtime_state: r.runtime_state || 'active'
    }));
  }

  function latestReviewCase(taskId) {
    if (!taskId) return null;
    return rowToReviewCase(conn().get(
      'SELECT * FROM review_cases WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', [taskId]));
  }

  function listReviewCases(taskId, limit = 20) {
    if (!taskId) return [];
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    return conn().all(
      'SELECT * FROM review_cases WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, n]
    ).map(rowToReviewCase);
  }

  function updateReviewCase(id, fields = {}) {
    const cur = getReviewCase(id);
    if (!cur) throw new Error('审理案例不存在: ' + id);
    const sets = ['updated_at = ?'];
    const args = [nowIso()];
    const add = (name, val) => { sets.push(name + ' = ?'); args.push(val); };
    if (fields.status !== undefined) add('status', String(fields.status));
    if (fields.checks !== undefined) add('checks', JSON.stringify(fields.checks || {}));
    if (fields.evidenceIds !== undefined) add('evidence_ids', JSON.stringify(fields.evidenceIds || []));
    if (fields.acceptance !== undefined) add('acceptance', String(fields.acceptance || ''));
    if (fields.acceptanceChecks !== undefined) add('acceptance_checks', JSON.stringify(fields.acceptanceChecks));
    if (fields.decision !== undefined) add('decision', String(fields.decision || ''));
    if (fields.reason !== undefined) add('reason', String(fields.reason || '').slice(0, 4000));
    if (fields.rounds !== undefined) add('rounds', Number(fields.rounds || 0));
    if (fields.usage !== undefined) add('usage', JSON.stringify(fields.usage || {}));
    if (fields.reported !== undefined) add('reported', fields.reported ? 1 : 0);
    if (fields.reportNote !== undefined) add('report_note', String(fields.reportNote || '').slice(0, 4000));
    if (fields.startedAt !== undefined) add('started_at', fields.startedAt || null);
    if (fields.closedAt !== undefined) add('closed_at', fields.closedAt || null);
    args.push(id);
    conn().run('UPDATE review_cases SET ' + sets.join(', ') + ' WHERE id = ?', args);
    return getReviewCase(id);
  }

  function setTaskRuntimeState(taskId, state, note = '') {
    const t = requireTask(taskId);
    const allowed = ['active', 'paused', 'taken_over'];
    if (!allowed.includes(state)) throw new Error('非法任务运行状态: ' + state);
    conn().run(
      'UPDATE tasks SET runtime_state = ?, runtime_note = ?, runtime_updated_at = ?, updated_at = ? WHERE id = ?',
      [state, String(note || '').slice(0, 2000), nowIso(), nowIso(), taskId]
    );
    return getTask(t.id);
  }

  function listOpenDecisions(limit = 200, { all = false } = {}) {
    const n = Math.max(1, Math.min(500, Number(limit) || 200));
    const rows = conn().all(
      `SELECT d.*, t.title AS task_title, t.seq_no AS task_seq_no, t.project, t.project_id, t.priority, t.status AS task_status,
              t.runtime_state, t.archived_at, t.merged_into
         FROM decisions d JOIN tasks t ON t.id = d.task_id
        WHERE d.status IN ${OPEN_DECISION_SQL}
          AND t.status <> 'done'
          AND t.archived_at IS NULL AND t.merged_into IS NULL
        ORDER BY t.priority, d.created_at DESC, d.id DESC${all ? '' : ' LIMIT ?'}`,
      all ? [] : [n]
    );
    return rows.map((r) => ({
      ...rowToDecision(r),
      task_title: r.task_title, task_no: seqLabel(r.task_seq_no), project: r.project, project_id: r.project_id,
      priority: r.priority, task_status: r.task_status, runtime_state: r.runtime_state
    }));
  }

  function reportReviewCase(id, { reported = true, note = '', usage = null } = {}) {
    const fields = { reported, reportNote: note };
    if (usage) fields.usage = usage;
    return updateReviewCase(id, fields);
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
