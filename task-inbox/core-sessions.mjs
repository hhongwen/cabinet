// core-sessions.mjs — Agent 会话/Turn、需求查证、证据 Artifact、版本化共识、协作意图与角色 Prompt。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROLES, ROLE_PROMPTS } from './collaboration.mjs';
import { redactSecrets } from './redact.mjs';
import { projectLegacy, renderRules, verificationQuestionId } from './plan-rules.mjs';

export function createSessionStore({
  dataDir, conn, nowIso, shortId, parseJson, cleanEffort, cleanSkill,
  rowToSession, rowToTurn, getTask, requireTask,
  removeEventFiles, removeDataFile, emitTurnFinished,
  AGENT_ROLES, AGENT_TYPES, SESSION_STATUSES, TURN_STATUSES, VERIFICATION_STATES,
  rowToDecision, supersedeOpenDecisions
}) {
  const newSessionId = () => shortId('ags_');
  const newTurnId = () => shortId('turn_');
  const newVerificationId = () => shortId('ver_');

  // ---------- Agent Session / Turn（阶段 1A） ----------
  //
  // 这一层只管数据：不 spawn 进程、不解析 CLI、不判断「这一轮算不算成功」。
  // 那些在 agent.mjs / opencode-agent.mjs。这样测试可以只验状态机，
  // 不用真的拉起一个 Agent。

  const SESSION_SELECT = `
    SELECT s.*,
           lt.id            AS last_turn_id,
           lt.status        AS last_turn_status,
           lt.user_text     AS last_turn_user_text,
           lt.result_text   AS last_turn_result_text,
           lt.error         AS last_turn_error,
           lt.summary       AS last_turn_summary,
           lt.summary_state AS last_turn_summary_state,
           lt.summary_error AS last_turn_summary_error,
           lt.summary_at    AS last_turn_summary_at,
           lt.started_at    AS last_turn_started_at,
           lt.ended_at      AS last_turn_ended_at,
           (SELECT COUNT(*) FROM session_turns t WHERE t.session_id = s.id) AS turn_count
      FROM agent_sessions s
      LEFT JOIN session_turns lt ON lt.id = (
        SELECT t.id FROM session_turns t
         WHERE t.session_id = s.id
         ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1
      )`;

  function requireSession(id) {
    const s = getSession(id);
    if (!s) throw new Error('会话不存在: ' + id);
    return s;
  }

  function requireTurn(id) {
    const t = getTurn(id);
    if (!t) throw new Error('Turn 不存在: ' + id);
    return t;
  }

  function getSession(id) {
    if (!id) return null;
    return rowToSession(conn().get(SESSION_SELECT + ' WHERE s.id = ?', [id]));
  }

  function listSessions(taskId) {
    if (!taskId) return [];
    return conn().all(
      SESSION_SELECT + ' WHERE s.task_id = ? ORDER BY s.created_at, s.rowid',
      [taskId]
    ).map(rowToSession);
  }

  /**
   * 建一个会话。外部 Session ID 先留空 —— 它要等第一次发消息时由 Adapter
   * 生成。这样「建会话」和「真的能跑」是两件事：CLI 没装好也能先把卡挂上，
   * 失败信息在第一次发送时给，而不是在建会话时假装成功。
   */
  const MIN_TIMEOUT_MS = 60 * 1000;
  const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

  function normalizeExternalSessionId(agent, raw) {
    let s = String(raw == null ? '' : raw).trim();
    if (!s) return null;
    if (agent === 'codex') {
      s = s.replace(/^codex:\/\/threads\//i, '').replace(/\/+$/, '');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
        throw new Error('Codex 外部会话 ID 格式不正确（应为 UUID 或 codex://threads/... 链接）');
      }
      return s;
    }
    if (agent === 'opencode') {
      if (!/^ses_[A-Za-z0-9_-]{4,120}$/.test(s)) {
        throw new Error('OpenCode 外部会话 ID 格式不正确（应以 ses_ 开头）');
      }
      return s;
    }
    if (!/^[A-Za-z0-9_.:-]{4,200}$/.test(s)) {
      throw new Error('外部会话 ID 格式不正确');
    }
    return s;
  }

  function normalizeTimeoutMs(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    if (!Number.isInteger(n)) throw new Error('超时须为整数毫秒（0 表示不限时）');
    if (n === 0) return 0;
    if (n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
      throw new Error('超时须为 0（不限时）或 1 分钟至 24 小时');
    }
    return n;
  }

  function createSession(input = {}) {
    const d = conn();
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);

    const role = String(input.role || 'dev').trim();
    if (!AGENT_ROLES.includes(role)) throw new Error('非法角色: ' + role);
    const agent = String(input.agent || 'opencode').trim();
    if (!AGENT_TYPES.includes(agent)) throw new Error('非法 Agent: ' + agent);

    const workingDirectory = String(input.workingDirectory || '').trim();
    if (!workingDirectory) throw new Error('工作目录不能为空');
    // 必须是绝对路径：相对路径会相对「服务器进程当前目录」解析，换个地方
    // 启动服务，同一个 Session 就跑到另一个目录去了。
    if (!path.isAbsolute(workingDirectory)) {
      throw new Error('工作目录必须是绝对路径: ' + workingDirectory);
    }
    try {
      if (!fs.statSync(workingDirectory).isDirectory()) throw new Error('不是目录');
    } catch {
      throw new Error('工作目录不存在: ' + workingDirectory);
    }

    const now = nowIso();
    const slot = String(input.slot || '').trim();
    if (slot && !/^[a-z0-9_-]{1,80}$/.test(slot)) throw new Error('非法派工槽位: ' + slot);
    const externalSessionId = normalizeExternalSessionId(
      agent, input.externalSessionId !== undefined ? input.externalSessionId : input.external_session_id
    );
    if (externalSessionId) {
      const dup = d.get(
        'SELECT id, task_id FROM agent_sessions WHERE agent = ? AND external_session_id = ? LIMIT 1',
        [agent, externalSessionId]
      );
      if (dup) throw new Error('这个外部会话已挂载（任务 ' + dup.task_id + '），不能重复绑定');
    }
    const timeoutMs = normalizeTimeoutMs(
      input.timeoutMs !== undefined ? input.timeoutMs : input.timeout_ms
    );
    // 挂载已有外部会话时，它本身已有上下文：默认标记已注入当前版本，避免把任务卡模板重复塞进去。
    const seedAttached = Boolean(externalSessionId) && input.skipInitialContext !== false;
    const contextSeededAt = seedAttached ? now : null;
    const contextVersion = seedAttached ? Number(getTaskContext(taskId)?.version || 0) : 0;
    const s = {
      id: newSessionId(),
      task_id: taskId,
      role,
      agent,
      external_session_id: externalSessionId,
      working_directory: workingDirectory,
      model: input.model ? String(input.model).trim() : null,
      effort: cleanEffort(input.effort),
      slot: slot || null,
      timeout_ms: timeoutMs,
      status: 'idle',
      created_at: now,
      updated_at: now
    };
    d.run(
      `INSERT INTO agent_sessions
         (id, task_id, role, agent, external_session_id, working_directory, model, effort, slot, read_only, timeout_ms, status, context_seeded_at, context_version, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [s.id, s.task_id, s.role, s.agent, s.external_session_id, s.working_directory,
        s.model, s.effort || null, s.slot,
        ['review', 'plan'].includes(role) && input.readOnly === true ? 1 : 0,
        s.timeout_ms, s.status, contextSeededAt, contextVersion, s.created_at, s.updated_at]
    );
    return getSession(s.id);
  }

  /**
   * 只允许改模型和工作目录。工作目录一旦跑过至少一轮就不能改 ——
   * 外部 Session 是按工作目录归属的，换了目录之后同一个 ID 可能根本打不开。
   */
  function updateSession(id, fields = {}) {
    const d = conn();
    const cur = requireSession(id);
    const sets = [];
    const args = [];

    if (fields.model !== undefined) {
      sets.push('model = ?');
      args.push(fields.model ? String(fields.model).trim() : null);
    }
    if (fields.timeout_ms !== undefined || fields.timeoutMs !== undefined) {
      const nextTimeout = normalizeTimeoutMs(
        fields.timeoutMs !== undefined ? fields.timeoutMs : fields.timeout_ms
      );
      if (nextTimeout !== (cur.timeout_ms ?? null)) {
        sets.push('timeout_ms = ?');
        args.push(nextTimeout);
      }
    }
    if (fields.working_directory !== undefined) {
      const dir = String(fields.working_directory || '').trim();
      if (!dir) throw new Error('工作目录不能为空');
      if (!path.isAbsolute(dir)) throw new Error('工作目录必须是绝对路径: ' + dir);
      try {
        if (!fs.statSync(dir).isDirectory()) throw new Error('不是目录');
      } catch {
        throw new Error('工作目录不存在: ' + dir);
      }
      const n = Number(d.get('SELECT COUNT(*) AS c FROM session_turns WHERE session_id = ?', [id])?.c || 0);
      if (n > 0 && dir !== cur.working_directory) {
        throw new Error('工作目录在首次发送后不能改');
      }
      if (dir !== cur.working_directory) {
        sets.push('working_directory = ?');
        args.push(dir);
      }
    }

    if (!sets.length) return cur;
    sets.push('updated_at = ?');
    args.push(nowIso(), id);
    d.run('UPDATE agent_sessions SET ' + sets.join(', ') + ' WHERE id = ?', args);
    return getSession(id);
  }

  /**
   * 绑定外部 Session ID。幂等：同一个 ID 重复写不报错，换一个 ID 拒绝。
   * 这条约束防的是「同一个角色实例悄悄换了一个会话」—— 那会让历史 Turn
   * 指向一个再也打不开的旧 ID。
   */
  function bindExternalSession(sessionId, externalSessionId) {
    const d = conn();
    const cur = requireSession(sessionId);
    const ext = String(externalSessionId || '').trim();
    if (!ext) throw new Error('外部 Session ID 不能为空');
    if (cur.external_session_id && cur.external_session_id !== ext) {
      throw new Error('这个会话已经绑定了外部 Session，不能更换');
    }
    if (!cur.external_session_id) {
      d.run('UPDATE agent_sessions SET external_session_id = ?, updated_at = ? WHERE id = ?',
        [ext, nowIso(), sessionId]);
    }
    return getSession(sessionId);
  }

  /**
   * 标记任务上下文已经随某一轮发出。只用时间戳，不存正文 ——
   * 正文可以从当前任务卡重建；这里只回答「下一条消息还要不要补上下文」。
   */
  function markContextSeeded(sessionId, version = 0) {
    const d = conn();
    requireSession(sessionId);
    const now = nowIso();
    const v = Number.isInteger(Number(version)) && Number(version) >= 0 ? Number(version) : 0;
    d.run('UPDATE agent_sessions SET context_seeded_at = ?, context_version = ?, updated_at = ? WHERE id = ?',
      [now, v, now, sessionId]);
    return getSession(sessionId);
  }

  function setTurnSummary(turnId, fields = {}) {
    const d = conn();
    requireTurn(turnId);
    const allowed = ['off', 'pending', 'running', 'done', 'failed'];
    const state = allowed.includes(fields.state) ? fields.state : 'off';
    const sets = ['summary_state = ?'];
    const args = [state];
    if (fields.summary !== undefined) { sets.push('summary = ?'); args.push(String(fields.summary || '').slice(0, 20000)); }
    if (fields.error !== undefined) { sets.push('summary_error = ?'); args.push(String(fields.error || '').slice(0, 2000)); }
    if (fields.model !== undefined) { sets.push('summary_model = ?'); args.push(String(fields.model || '')); }
    sets.push('summary_at = ?'); args.push(nowIso());
    args.push(turnId);
    d.run('UPDATE session_turns SET ' + sets.join(', ') + ' WHERE id = ?', args);
    return getTurn(turnId);
  }

  /**
   * 删一个会话。运行中的先拒绝；历史 Turn 和事件文件跟着清掉。
   * 删除后可以重新挂一个（同一角色/Agent 的旧会话已经没了，不会再被复用）。
   */
  function deleteSession(id) {
    const d = conn();
    const s = requireSession(id);
    if (openTurn(id)) throw new Error('这个会话还有一轮没执行完，先停止');
    const files = d.all(
      'SELECT events_file FROM session_turns WHERE session_id = ? AND events_file IS NOT NULL',
      [id]
    ).map((r) => r.events_file).filter(Boolean);
    const turnIds = d.all('SELECT id FROM session_turns WHERE session_id = ?', [id]).map((r) => r.id);
    const artifactPaths = turnIds.length
      ? d.all('SELECT path FROM artifacts WHERE source_kind = ? AND source_id IN ('
        + turnIds.map(() => '?').join(',') + ')', ['turn', ...turnIds]).map((r) => r.path)
      : [];
    d.tx(() => {
      if (turnIds.length) {
        d.run('DELETE FROM artifacts WHERE source_kind = ? AND source_id IN ('
          + turnIds.map(() => '?').join(',') + ')', ['turn', ...turnIds]);
      }
      d.run('DELETE FROM agent_sessions WHERE id = ?', [id]);   // turns 走 CASCADE
    });
    const removedTurnFiles = removeEventFiles(files);
    const removedArtifacts = artifactPaths.map((p) => removeDataFile(p)).reduce((a, b) => a + b, 0);
    return { removed: s, removedTurnFiles, removedArtifacts };
  }

  const USAGE_KEYS = ['input_tokens', 'output_tokens', 'reasoning_tokens',
    'cache_read_tokens', 'cache_write_tokens', 'total_tokens', 'cost'];
  const REWORK_REASONS = [
    [/方案/, '方案退回'],
    [/自动测试|测试/, '自动测试退回'],
    [/审阅|评审/, '审阅退回'],
    [/人工/, '人工退回']
  ];
  function normalizeReworkReason(value) {
    const text = value == null ? '' : String(value).trim();
    if (!text) return null;
    const hit = REWORK_REASONS.find(([pattern]) => pattern.test(text));
    return hit ? hit[1] : null;
  }
  function safeUsage(value, agent) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const source = agent == null ? '' : String(agent).trim().toLowerCase();
    const isCodex = source === 'codex';
    const usage = {};
    let reported = false;
    for (const key of USAGE_KEYS) {
      const n = value[key];
      const ok = typeof n === 'number' && Number.isFinite(n)
        && (key === 'cost' ? n > 0 : n >= 0);
      let normalized = ok ? n : null;
      // Codex 适配器用 0 表示未知，不能用它冒充真实值。
      if (isCodex && (key === 'reasoning_tokens'
        || key === 'cache_write_tokens' || key === 'cost')) {
        normalized = null;
      }
      // 没有 metrics 就不知道轮次由谁产生，费用不可信。
      if (!source && key === 'cost') normalized = null;
      usage[key] = normalized;
      if (normalized !== null) reported = true;
    }
    return reported ? usage : null;
  }

  function startTurn(sessionId, userText, { reworkReason = null } = {}) {
    const d = conn();
    const session = requireSession(sessionId);
    const text = String(userText || '').trim();
    if (!text) throw new Error('说点什么再发送');

    const now = nowIso();
    const id = newTurnId();
    const metrics = JSON.stringify({
      agent: session.agent || null,
      model: session.model || null,
      role: session.role || null,
      effort: session.effort || null,
      rework_reason: normalizeReworkReason(reworkReason),
      usage: null
    });
    try {
      d.run(
        `INSERT INTO session_turns
           (id, session_id, status, user_text, result_text, error, events_file, external_ref,
            exit_code, started_at, ended_at, created_at, updated_at, metrics)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, sessionId, 'queued', text, '', '', null, null, null, null, null, now, now, metrics]
      );
    } catch (e) {
      // 部分唯一索引负责并发拦截。把数据库错误翻成人话，别让前端看到
      // "UNIQUE constraint failed: session_turns.session_id"。
      if (/UNIQUE|constraint/i.test(String(e.message || ''))) {
        throw new Error('这个会话还有一轮没结束');
      }
      throw e;
    }
    d.run('UPDATE agent_sessions SET updated_at = ? WHERE id = ?', [now, sessionId]);
    return getTurn(id);
  }

  function markTurnRunning(turnId, opts = {}) {
    const d = conn();
    const cur = requireTurn(turnId);
    if (cur.status !== 'queued' && cur.status !== 'running') {
      throw new Error('这一轮已经结束，不能再标记为运行中');
    }
    const now = nowIso();
    d.tx(() => {
      d.run(
        `UPDATE session_turns
            SET status = 'running', started_at = COALESCE(started_at, ?),
                external_ref = COALESCE(?, external_ref),
                events_file = COALESCE(?, events_file), updated_at = ?
          WHERE id = ?`,
        [now, opts.externalRef ?? null, opts.eventsFile ?? null, now, turnId]
      );
      d.run("UPDATE agent_sessions SET status = 'busy', updated_at = ? WHERE id = ?",
        [now, cur.session_id]);
    });
    return getTurn(turnId);
  }

  function finishTurn(turnId, result = {}) {
    const d = conn();
    const cur = requireTurn(turnId);
    const status = String(result.status || '');
    if (!['completed', 'failed', 'interrupted', 'unknown'].includes(status)) {
      throw new Error('非法 Turn 终态: ' + status);
    }

    // 事件文件保留完整流；这里只截展示用正文。200 KB 已经远大于一屏，
    // 再大只会拖慢 /api/sessions 的响应。
    let text = redactSecrets(String(result.resultText || ''));
    const MAX = 200 * 1024;
    if (text.length > MAX) {
      text = text.slice(0, MAX) + '\n[结果超过 200 KB，已截断；完整事件见 events_file]';
    }

    const now = nowIso();
    const row = d.get('SELECT metrics FROM session_turns WHERE id = ?', [turnId]);
    let metrics = {};
    try {
      metrics = row && row.metrics ? JSON.parse(row.metrics) : {};
    } catch (e) {
      metrics = {};
    }
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) metrics = {};

    const usage = safeUsage(result && result.usage, metrics.agent);
    let usageSet = '';
    let usageValues = [];
    if (usage) {
      usageSet = ', metrics = ?';
      usageValues = [JSON.stringify({
        agent: metrics.agent == null ? null : metrics.agent,
        model: metrics.model == null ? null : metrics.model,
        role: metrics.role == null ? null : metrics.role,
        effort: metrics.effort == null ? null : metrics.effort,
        rework_reason: metrics.rework_reason == null ? null : metrics.rework_reason,
        usage
      })];
    }
    d.tx(() => {
      d.run(
        `UPDATE session_turns
            SET status = ?, result_text = ?, error = ?, exit_code = ?,
                ended_at = ?, updated_at = ?${usageSet}
          WHERE id = ?`,
        [status, text, redactSecrets(String(result.error || '')).slice(0, 4000),
          result.exitCode === undefined || result.exitCode === null ? null : Number(result.exitCode),
          now, now, ...usageValues, turnId]
      );
      // 一轮结束后会话本身是可用的；只有「不知道这一轮到底跑完没有」才留 unknown。
      d.run('UPDATE agent_sessions SET status = ?, updated_at = ? WHERE id = ?',
        [status === 'unknown' ? 'unknown' : 'idle', now, cur.session_id]);
      d.run('UPDATE tasks SET updated_at = ? WHERE id = (SELECT task_id FROM agent_sessions WHERE id = ?)',
        [now, cur.session_id]);
    });
    const finished = getTurn(turnId);
    try {
      const session = getSession(cur.session_id);
      const task = session ? getTask(session.task_id) : null;
      // 原始事件是这一轮的第一份证据；文件已由 Runner 落盘后再登记。
      const turnEventsAbs = cur.events_file ? path.resolve(dataDir, cur.events_file) : '';
      if (session && cur.events_file && fs.existsSync(turnEventsAbs)) {
        addArtifact({
          taskId: session.task_id, sourceKind: 'turn', sourceId: turnId,
          kind: 'events', path: cur.events_file, mediaType: 'application/x-ndjson'
        });
      }
      emitTurnFinished({ turn: finished, session, task });
    } catch (e) {
      console.warn('[task-inbox] Turn 事件组装失败：' + e.message);
    }
    return finished;
  }

  function getTurn(id) {
    if (!id) return null;
    return rowToTurn(conn().get('SELECT * FROM session_turns WHERE id = ?', [id]));
  }

  function listTurns(sessionId, limit = 20) {
    if (!sessionId) return [];
    const n = Math.max(1, Math.min(200, Number(limit) || 20));
    return conn().all(
      'SELECT * FROM session_turns WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [sessionId, n]
    ).map(rowToTurn).reverse();
  }

  function openTurn(sessionId) {
    if (!sessionId) return null;
    return rowToTurn(conn().get(
      "SELECT * FROM session_turns WHERE session_id = ? AND status IN ('queued','running') ORDER BY created_at LIMIT 1",
      [sessionId]
    ));
  }

  /**
   * 显式设置会话状态。只有 Adapter 的导出核对会用到它 —— 那个状态来自
   * 外部 CLI，不是从本地 Turn 推导出来的，refreshSessionStatus 算不出来。
   */
  function setSessionStatus(sessionId, status) {
    if (!SESSION_STATUSES.includes(status)) throw new Error('非法会话状态: ' + status);
    const d = conn();
    requireSession(sessionId);
    d.run('UPDATE agent_sessions SET status = ?, updated_at = ? WHERE id = ?',
      [status, nowIso(), sessionId]);
    return getSession(sessionId);
  }

  function refreshSessionStatus(sessionId) {
    const d = conn();
    const cur = requireSession(sessionId);
    const open = openTurn(sessionId);
    const last = d.get(
      'SELECT status FROM session_turns WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      [sessionId]
    );
    let next = 'idle';
    if (open) next = 'busy';
    else if (last && last.status === 'unknown') next = 'unknown';
    else if (cur.status === 'unavailable' && !last) next = 'unavailable';
    if (next !== cur.status) {
      d.run('UPDATE agent_sessions SET status = ?, updated_at = ? WHERE id = ?', [next, nowIso(), sessionId]);
      return getSession(sessionId);
    }
    return cur;
  }

  /**
   * 服务启动时把所有没结束的 Turn 收成 unknown。不能收成 failed ——
   * 进程退出不等于执行失败，可能 CLI 已经跑完了只是 Cabinet 没来得及写回。
   * 收成 completed 更不行，那是把「不知道」说成「成功」。
   */
  function recoverOpenTurns() {
    const d = conn();
    // 摘要也可能死在半途；重启后标 failed，保留原始结果并允许重试。
    d.run(
      `UPDATE session_turns SET summary_state = 'failed', summary_error = ?
        WHERE summary_state IN ('pending','running')`,
      ['Cabinet 重启，摘要待重试']
    );
    const rows = d.all("SELECT id, session_id FROM session_turns WHERE status IN ('queued','running')");
    if (!rows.length) return 0;
    const now = nowIso();
    d.tx(() => {
      for (const r of rows) {
        d.run(
          `UPDATE session_turns
              SET status = 'unknown', error = ?, ended_at = ?, updated_at = ?
            WHERE id = ?`,
          ['Cabinet 重启，执行状态待核对', now, now, r.id]
        );
        d.run("UPDATE agent_sessions SET status = 'unknown', updated_at = ? WHERE id = ?",
          [now, r.session_id]);
      }
    });
    return rows.length;
  }

  // ---------- 需求查证（1B） ----------

  function emptyFindings() {
    return { facts: [], suggestions: [], questions: [], unverified: [] };
  }

  function normalizeVerificationQuestions(items) {
    if (!Array.isArray(items)) return [];
    return items.map((q) => {
      if (!q || typeof q !== 'object') return q;
      const id = verificationQuestionId(q);
      return id && q.id !== id ? { ...q, id } : q;
    });
  }

  function rowToVerification(r) {
    if (!r) return null;
    const f = parseJson(r.findings, null);
    const findings = (f && typeof f === 'object') ? {
      facts: Array.isArray(f.facts) ? f.facts : [],
      suggestions: Array.isArray(f.suggestions) ? f.suggestions : [],
      questions: normalizeVerificationQuestions(f.questions),
      unverified: Array.isArray(f.unverified) ? f.unverified : []
    } : emptyFindings();
    return {
      id: r.id,
      task_id: r.task_id,
      requirement_hash: r.requirement_hash,
      snapshot_hash: r.snapshot_hash || '',
      source_hash: r.source_hash || '',
      authorization_hash: r.authorization_hash || '',
      authorization: parseJson(r.authorization, {}) || {},
      requested_by: r.requested_by || 'auto',
      state: r.state,
      findings,
      execution: parseJson(r.execution, {}) || {},
      checks: parseJson(r.checks, {}) || {},
      raw_text: r.raw_text || '',
      error: r.error || '',
      model: r.model || '',
      session_id: r.session_id ?? null,
      events_file: r.events_file ?? null,
      snapshot_meta: parseJson(r.snapshot_meta, {}) || {},
      user_decision: r.user_decision || '',
      decision_note: r.decision_note || '',
      decided_at: r.decided_at ?? null,
      superseded_at: r.superseded_at ?? null,
      created_at: r.created_at,
      started_at: r.started_at ?? null,
      finished_at: r.finished_at ?? null
    };
  }

  function getVerification(id) {
    if (!id) return null;
    return rowToVerification(conn().get('SELECT * FROM verifications WHERE id = ?', [id]));
  }

  function latestVerification(taskId, hash = null) {
    if (!taskId) return null;
    const d = conn();
    const row = hash
      ? d.get(
        'SELECT * FROM verifications WHERE task_id = ? AND requirement_hash = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        [taskId, hash])
      : d.get(
        'SELECT * FROM verifications WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        [taskId]);
    return rowToVerification(row);
  }

  /**
   * 只有「需求 + 快照来源 + 授权」都对得上、且未被 superseded 的结果才算当前有效。
   * 用于 Brief、任务详情和开工判断；历史结果仍可通过 listVerifications 回查。
   */
  function latestValidVerification(taskId, match = {}) {
    if (!taskId) return null;
    const d = conn();
    const where = ["task_id = ?", "state IN ('done','partial')", 'superseded_at IS NULL'];
    const args = [taskId];
    if (match.requirementHash) { where.push('requirement_hash = ?'); args.push(String(match.requirementHash)); }
    if (match.sourceHash) { where.push('source_hash = ?'); args.push(String(match.sourceHash)); }
    if (match.authorizationHash) { where.push('authorization_hash = ?'); args.push(String(match.authorizationHash)); }
    if (match.snapshotHash) { where.push('snapshot_hash = ?'); args.push(String(match.snapshotHash)); }
    const row = d.get('SELECT * FROM verifications WHERE ' + where.join(' AND ')
      + ' ORDER BY created_at DESC, rowid DESC LIMIT 1', args);
    return rowToVerification(row);
  }

  function latestAnyVerification(taskId, match = {}) {
    if (!taskId) return null;
    const d = conn();
    const where = ['task_id = ?'];
    const args = [taskId];
    if (match.requirementHash) { where.push('requirement_hash = ?'); args.push(String(match.requirementHash)); }
    if (match.sourceHash) { where.push('source_hash = ?'); args.push(String(match.sourceHash)); }
    if (match.authorizationHash) { where.push('authorization_hash = ?'); args.push(String(match.authorizationHash)); }
    if (match.snapshotHash) { where.push('snapshot_hash = ?'); args.push(String(match.snapshotHash)); }
    return rowToVerification(d.get(
      'SELECT * FROM verifications WHERE ' + where.join(' AND ')
      + ' ORDER BY created_at DESC, rowid DESC LIMIT 1', args));
  }

  function listVerifications(taskId, limit = 20) {
    if (!taskId) return [];
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    return conn().all(
      'SELECT * FROM verifications WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, n]
    ).map(rowToVerification);
  }

  /**
   * 同一任务、同一需求版本只跑一次。
   * force=true 时明确再跑一次，旧结果保留（不覆盖），列表按时间倒序。
   */
  function ensureVerification(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const hash = String(input.requirementHash || '').trim();
    if (!hash) throw new Error('缺少需求版本 hash');
    const snapshotHash = String(input.snapshotHash || '').trim();
    const sourceHash = String(input.sourceHash || '').trim();
    const authorizationHash = String(input.authorizationHash || '').trim();
    const d = conn();

    if (input.force !== true) {
      const existing = latestAnyVerification(taskId, {
        requirementHash: hash, snapshotHash, sourceHash, authorizationHash
      });
      if (existing && ['pending', 'running', 'done', 'partial'].includes(existing.state)) {
        return existing;
      }
    }

    const id = newVerificationId();
    const now = nowIso();
    d.run(
      `INSERT INTO verifications
         (id, task_id, requirement_hash, snapshot_hash, source_hash, authorization_hash,
          authorization, requested_by, state, findings, execution, checks, raw_text, error,
          model, session_id, events_file, snapshot_meta, user_decision, decision_note,
          decided_at, superseded_at, created_at, started_at, finished_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, hash, snapshotHash, sourceHash, authorizationHash,
        JSON.stringify(input.authorization || {}), String(input.requestedBy || 'auto'),
        'pending', JSON.stringify(emptyFindings()), '{}', '{}', '', '',
        '', null, null, '{}', '', '', null, null, now, null, null]
    );
    return getVerification(id);
  }

  function markVerificationRunning(id, fields = {}) {
    requireVerification(id);
    const sets = ["state = 'running'", 'started_at = ?'];
    const args = [nowIso()];
    if (fields.model !== undefined) { sets.push('model = ?'); args.push(String(fields.model || '')); }
    if (fields.sessionId !== undefined) { sets.push('session_id = ?'); args.push(fields.sessionId || null); }
    if (fields.eventsFile !== undefined) { sets.push('events_file = ?'); args.push(fields.eventsFile || null); }
    args.push(id);
    conn().run('UPDATE verifications SET ' + sets.join(', ') + ' WHERE id = ?', args);
    return getVerification(id);
  }

  function finishVerification(id, fields = {}) {
    requireVerification(id);
    const state = VERIFICATION_STATES.includes(fields.state) ? fields.state : 'done';
    const findings = fields.findings && typeof fields.findings === 'object'
      ? fields.findings : emptyFindings();
    const sets = ['state = ?', 'findings = ?', 'raw_text = ?', 'error = ?', 'finished_at = ?'];
    const args = [
      state,
      JSON.stringify({
        facts: Array.isArray(findings.facts) ? findings.facts : [],
        suggestions: Array.isArray(findings.suggestions) ? findings.suggestions : [],
        questions: normalizeVerificationQuestions(findings.questions),
        unverified: Array.isArray(findings.unverified) ? findings.unverified : []
      }),
      String(fields.rawText || '').slice(0, 60000),
      String(fields.error || '').slice(0, 4000),
      nowIso()
    ];
    if (state === 'superseded') { sets.push('superseded_at = ?'); args.push(nowIso()); }
    if (fields.model !== undefined) { sets.push('model = ?'); args.push(String(fields.model || '')); }
    if (fields.sessionId !== undefined) { sets.push('session_id = ?'); args.push(fields.sessionId || null); }
    if (fields.eventsFile !== undefined) { sets.push('events_file = ?'); args.push(fields.eventsFile || null); }
    if (fields.snapshotMeta !== undefined) {
      sets.push('snapshot_meta = ?');
      args.push(JSON.stringify(fields.snapshotMeta || {}));
    }
    if (fields.execution !== undefined) {
      sets.push('execution = ?');
      args.push(JSON.stringify(fields.execution || {}));
    }
    if (fields.checks !== undefined) {
      sets.push('checks = ?');
      args.push(JSON.stringify(fields.checks || {}));
    }
    if (fields.snapshotHash !== undefined) {
      sets.push('snapshot_hash = ?');
      args.push(String(fields.snapshotHash || ''));
    }
    if (fields.sourceHash !== undefined) {
      sets.push('source_hash = ?');
      args.push(String(fields.sourceHash || ''));
    }
    if (fields.authorizationHash !== undefined) {
      sets.push('authorization_hash = ?');
      args.push(String(fields.authorizationHash || ''));
    }
    args.push(id);
    conn().run('UPDATE verifications SET ' + sets.join(', ') + ' WHERE id = ?', args);
    if (state === 'done' || state === 'partial') {
      const blocked = Array.isArray(fields.findings?.questions) && fields.findings.questions.length
        && !fields.findings.questions.every((q) => q && q.resolved);
      conn().run(
        'UPDATE tasks SET verify_blocked = ?, updated_at = ? WHERE id = ?',
        [blocked ? 1 : 0, nowIso(), requireVerification(id).task_id]
      );
    }
    try {
      const v = requireVerification(id);
      const evAbs = v.events_file ? path.resolve(dataDir, v.events_file) : '';
      if (evAbs && fs.existsSync(evAbs)) {
        addArtifact({
          taskId: v.task_id, sourceKind: 'verification', sourceId: id,
          kind: 'events', path: v.events_file, mediaType: 'application/x-ndjson'
        });
      }
    } catch (e) {
      console.warn('[task-inbox] 查证证据登记失败：' + e.message);
    }
    return getVerification(id);
  }

  function setVerificationDecision(id, decision, note = '') {
    const v = requireVerification(id);
    if (!['proceed', 'blocked', 'skip'].includes(decision)) throw new Error('非法查证决定: ' + decision);
    // 只有当前有效的完成/部分完成结果才能改开工状态；撤权、过期、
    // 失败或仍在跑的旧回包不允许在这里生效。
    if (!['done', 'partial'].includes(v.state)) {
      throw new Error('查证结果不是当前有效版本（state=' + v.state + '），不能改动开工状态');
    }
    const d = conn();
    const now = nowIso();
    const ready = decision === 'blocked' ? 0 : 1;
    d.tx(() => {
      d.run(
        `UPDATE verifications SET user_decision = ?, decision_note = ?, decided_at = ?
          WHERE id = ?`,
        [decision, String(note || '').slice(0, 2000), now, id]
      );
      d.run(
        `UPDATE tasks SET dev_ready = ?, dev_ready_source = 'user', dev_ready_at = ?,
          verify_blocked = ?, updated_at = ? WHERE id = ?`,
        [ready, now, decision === 'blocked' ? 1 : 0, now, v.task_id]
      );
    });
    return { verification: getVerification(id), task: getTask(v.task_id) };
  }

  function supersedeVerification(id, reason = '') {
    const v = requireVerification(id);
    if (['done', 'partial', 'failed', 'superseded', 'cancelled'].includes(v.state)) {
      // 只把「仍然当作当前」的状态标成过期；已经终态的保留原状态，
      // 但 superseded_at 仍记录，便于界面区分。
    }
    const now = nowIso();
    conn().run(
      `UPDATE verifications SET state = 'superseded', superseded_at = ?, error = ?,
        finished_at = COALESCE(finished_at, ?) WHERE id = ?`,
      [now, String(reason || '依据已变化').slice(0, 2000), now, id]
    );
    return getVerification(id);
  }

  function requireVerification(id) {
    const v = getVerification(id);
    if (!v) throw new Error('查证记录不存在: ' + id);
    return v;
  }

  /**
   * 进程退出时还在 pending / running 的查证，不能当作完成。
   * 收成 failed，保留原始记录；下次触发会自动新建一条（同版本 failed 不挡）。
   */
  function recoverOpenVerifications() {
    const d = conn();
    const rows = d.all("SELECT id FROM verifications WHERE state IN ('pending','running')");
    if (!rows.length) return 0;
    const now = nowIso();
    d.tx(() => {
      for (const r of rows) {
        d.run(
          `UPDATE verifications
              SET state = 'failed', error = ?, finished_at = ?
            WHERE id = ? AND state IN ('pending','running')`,
          ['Cabinet 重启，查证状态待核对', now, r.id]
        );
      }
    });
    return rows.length;
  }

  // ---------- 1B-1：证据与版本化共识 ----------

  function artifactAbs(rel) {
    const abs = path.resolve(dataDir, String(rel || ''));
    const root = path.resolve(dataDir) + path.sep;
    if (!abs.startsWith(root)) throw new Error('证据路径越界');
    return abs;
  }

  function rowToArtifact(r) {
    if (!r) return null;
    return {
      id: r.id,
      task_id: r.task_id,
      source_kind: r.source_kind,
      source_id: r.source_id ?? null,
      kind: r.kind,
      path: r.path,
      sha256: r.sha256,
      bytes: Number(r.bytes || 0),
      media_type: r.media_type,
      check_state: r.check_state || 'unchecked',
      check_note: r.check_note || '',
      meta: parseJson(r.meta, {}) || {},
      created_at: r.created_at
    };
  }

  function addArtifact(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const rel = String(input.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel) throw new Error('证据缺少路径');
    const abs = artifactAbs(rel);
    let buf;
    try { buf = fs.readFileSync(abs); } catch { throw new Error('证据文件不存在: ' + rel); }
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const id = shortId('art_');
    const now = nowIso();
    conn().run(
      `INSERT OR IGNORE INTO artifacts
         (id, task_id, source_kind, source_id, kind, path, sha256, bytes, media_type,
          check_state, check_note, meta, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, String(input.sourceKind || 'task'), input.sourceId || null,
        String(input.kind || 'file'), rel, sha256, buf.length,
        String(input.mediaType || 'application/octet-stream'),
        String(input.checkState || 'unchecked'), String(input.checkNote || '').slice(0, 2000),
        JSON.stringify(input.meta || {}), now]
    );
    const row = conn().get(
      `SELECT * FROM artifacts WHERE task_id = ? AND source_kind = ? AND source_id IS ?
        AND kind = ? AND path = ?`,
      [taskId, String(input.sourceKind || 'task'), input.sourceId || null,
        String(input.kind || 'file'), rel]
    );
    return rowToArtifact(row);
  }

  function recordTurnDiff({ taskId, turnId, patch, checkState, checkNote, meta }) {
    const rel = 'artifacts/' + turnId + '.diff';
    const abs = path.join(dataDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, patch);
    try {
      return addArtifact({
        taskId, sourceKind: 'turn', sourceId: turnId, kind: 'diff',
        path: rel, mediaType: 'text/x-diff', checkState, checkNote, meta
      });
    } catch (e) {
      fs.rmSync(abs, { force: true });
      throw e;
    }
  }

  /**
  * 登记一次真实测试执行：命令、退出码和日志与被测 Diff 绑定。
  * 不是模型的“我测过了”，而是调用方实际执行后提交的结果。
  */
  function recordTestEvidence(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const command = redactSecrets(String(input.command || '').trim());
    if (!command) throw new Error('测试证据缺少命令');
    const exitCode = typeof input.exitCode === 'string' && input.exitCode.trim()
      ? Number(input.exitCode) : input.exitCode;
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
      throw new Error('测试证据缺少有效退出码');
    }
    let diff = null;
    if (input.diffArtifactId) {
      diff = getArtifact(String(input.diffArtifactId));
      if (!diff) throw new Error('指定的 Diff 证据不存在');
    } else {
      diff = listArtifacts(taskId, 200).find((a) => a.kind === 'diff' && a.check_state === 'checked') || null;
    }
    if (!diff || diff.task_id !== taskId || diff.kind !== 'diff' || diff.check_state !== 'checked') {
      throw new Error('测试证据必须绑定当前已核验的 Diff');
    }
    const content = redactSecrets(String(input.log || input.content || ''));
    const execution = input.execution;
    const rel = 'artifacts/test-evidence-' + Date.now().toString(36) + '-'
      + crypto.randomBytes(4).toString('hex') + '.log';
    const abs = path.join(dataDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content.slice(0, 100000), 'utf8');
    return addArtifact({
      taskId, sourceKind: 'test', sourceId: diff.id, kind: 'test', path: rel,
      mediaType: 'text/plain', checkState: 'checked', checkNote: String(input.note || ''),
      meta: {
        command, exitCode,
        test_origin: execution ? 'cabinet' : 'manual',
        ...(execution ? { execution } : {}),
        diff_id: diff.id, diff_sha256: diff.sha256,
        requirement_hash: String(input.requirementHash || ''),
        recorded_at: nowIso()
      }
    });
  }

  function getArtifact(id) {
    if (!id) return null;
    return rowToArtifact(conn().get('SELECT * FROM artifacts WHERE id = ?', [id]));
  }

  function artifactPath(id) {
    const a = getArtifact(id);
    if (!a) throw new Error('证据不存在: ' + id);
    return artifactAbs(a.path);
  }

  function listArtifacts(taskId, opts = {}) {
    if (!taskId) return [];
    const where = ['task_id = ?'];
    const args = [taskId];
    if (opts.kind) { where.push('kind = ?'); args.push(String(opts.kind)); }
    if (opts.sourceKind) { where.push('source_kind = ?'); args.push(String(opts.sourceKind)); }
    if (opts.sourceId) { where.push('source_id = ?'); args.push(String(opts.sourceId)); }
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 100));
    args.push(limit);
    return conn().all(
      'SELECT * FROM artifacts WHERE ' + where.join(' AND ')
      + ' ORDER BY created_at DESC, rowid DESC LIMIT ?', args
    ).map(rowToArtifact);
  }

  function deleteArtifact(id) {
    const a = getArtifact(id);
    if (!a) return { removed: null };
    const d = conn();
    d.run('DELETE FROM artifacts WHERE id = ?', [id]);
    const still = d.get('SELECT COUNT(*) AS c FROM artifacts WHERE path = ?', [a.path]);
    const removedFile = Number(still?.c || 0) === 0 ? removeDataFile(a.path) : 0;
    return { removed: a, removedFile };
  }

  function rowToContext(r) {
    if (!r) return null;
    return {
      task_id: r.task_id,
      version: Number(r.version),
      requirement_hash: r.requirement_hash || '',
      body: r.body || '',
      structured: parseJson(r.structured, {}) || {},
      source: r.source || 'manual',
      created_at: r.created_at
    };
  }

  function getTaskContext(taskId) {
    if (!taskId) return null;
    const context = rowToContext(conn().get(
      'SELECT * FROM task_context WHERE task_id = ? ORDER BY version DESC LIMIT 1', [taskId]));
    if (!context || context.structured?.plan_rules || !/^(decision:|plan-review:|consensus$)/.test(context.source)) return context;
    const cards = conn().all("SELECT * FROM decisions WHERE task_id=? AND status='resolved' AND context_version < ? ORDER BY context_version, rowid",
      [taskId,context.version]).map(rowToDecision);
    return cards.length ? projectLegacy(context,cards,listTaskContext(taskId,200)) : context;
  }

  function listTaskContext(taskId, limit = 50) {
    if (!taskId) return [];
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    return conn().all(
      'SELECT * FROM task_context WHERE task_id = ? ORDER BY version DESC LIMIT ?', [taskId, n]
    ).map(rowToContext);
  }

  /**
   * 追加一个新版本，不改写旧版本。expectedVersion 是调用方看到的当前版本；
   * 对不上就抛 ECONFLICT，避免两个窗口/两个流程互相覆盖。
   */
  function saveTaskContext(taskId, input = {}) {
    requireTask(taskId);
    const d = conn();
    const current = getTaskContext(taskId);
    const currentVersion = current ? current.version : 0;
    const expected = input.expectedVersion === undefined ? null : Number(input.expectedVersion);
    if (expected !== null && (!Number.isInteger(expected) || expected !== currentVersion)) {
      const err = new Error('共识已被更新（当前 v' + currentVersion + '，你基于 v' + expected + '）');
      err.code = 'ECONFLICT';
      throw err;
    }
    const version = currentVersion + 1;
    let body = String(input.body || '');
    let structured = input.structured && typeof input.structured === 'object'
      ? input.structured : {};
    if (['consensus','brief'].includes(input.source) && input.requirementHash && current?.requirement_hash === input.requirementHash
        && current.structured?.plan_rules?.length) {
      structured = {...structured, plan_base:body, plan_rules:current.structured.plan_rules};
      body = renderRules(body,structured.plan_rules);
    }
    if (body.length > 200000) throw new Error('共识超过 20 万字符，未保存，请精简后重试');
    const now = nowIso();
    d.run(
      `INSERT INTO task_context
         (task_id, version, requirement_hash, body, structured, source, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      [taskId, version, String(input.requirementHash || ''), body,
        JSON.stringify(structured), String(input.source || 'manual'), now]
    );
    d.run('UPDATE tasks SET updated_at = ? WHERE id = ?', [now, taskId]);
    if (!input.skipDecisionSupersede) {
      supersedeOpenDecisions(taskId, version);
    }
    return getTaskContext(taskId);
  }

  // ---------- 1B-2：协作意图与材料预览 ----------

  function rowToIntent(r) {
    if (!r) return null;
    return {
      id: r.id,
      task_id: r.task_id,
      session_id: r.session_id ?? null,
      turn_id: r.turn_id ?? null,
      protocol_version: r.protocol_version === null || r.protocol_version === undefined
        ? null : Number(r.protocol_version),
      outcome: r.outcome || '',
      summary: r.summary || '',
      artifact_refs: parseJson(r.artifact_refs, []) || [],
      unresolved: parseJson(r.unresolved, []) || [],
      next_action: parseJson(r.next_action, {}) || {},
      raw_text: r.raw_text || '',
      state: r.state || 'invalid',
      errors: parseJson(r.errors, []) || [],
      created_at: r.created_at
    };
  }

  function addCollaborationIntent(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const id = shortId('ci_');
    const now = nowIso();
    conn().run(
      `INSERT INTO collaboration_intents
         (id, task_id, session_id, turn_id, protocol_version, outcome, summary,
          artifact_refs, unresolved, next_action, raw_text, state, errors, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, input.sessionId || null, input.turnId || null,
        input.protocolVersion === undefined ? null : Number(input.protocolVersion),
        String(input.outcome || ''), String(input.summary || '').slice(0, 8000),
        JSON.stringify(Array.isArray(input.artifactRefs) ? input.artifactRefs : []),
        JSON.stringify(Array.isArray(input.unresolved) ? input.unresolved : []),
        JSON.stringify(input.nextAction && typeof input.nextAction === 'object' ? input.nextAction : {}),
        String(input.rawText || '').slice(0, 60000),
        String(input.state || 'invalid'),
        JSON.stringify(Array.isArray(input.errors) ? input.errors : []), now]
    );
    return rowToIntent(conn().get('SELECT * FROM collaboration_intents WHERE id = ?', [id]));
  }

  function listCollaborationIntents(taskId, limit = 50) {
    if (!taskId) return [];
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    return conn().all(
      'SELECT * FROM collaboration_intents WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, n]
    ).map(rowToIntent);
  }

  function rowToMaterial(r) {
    if (!r) return null;
    return {
      id: r.id,
      task_id: r.task_id,
      role: r.role,
      body: r.body || '',
      refs: parseJson(r.refs, {}) || {},
      hash: r.hash,
      created_at: r.created_at
    };
  }

  function saveMaterialPreview(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const id = shortId('mp_');
    const now = nowIso();
    conn().run(
      `INSERT INTO material_previews (id, task_id, role, body, refs, hash, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      [id, taskId, String(input.role || ''), String(input.body || '').slice(0, 60000),
        JSON.stringify(input.refs || {}), String(input.hash || ''), now]
    );
    return rowToMaterial(conn().get('SELECT * FROM material_previews WHERE id = ?', [id]));
  }

  function getMaterialPreview(id) {
    if (!id) return null;
    return rowToMaterial(conn().get('SELECT * FROM material_previews WHERE id = ?', [id]));
  }

  function latestMaterialPreview(taskId, role = null) {
    if (!taskId) return null;
    const row = role
      ? conn().get('SELECT * FROM material_previews WHERE task_id = ? AND role = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', [taskId, role])
      : conn().get('SELECT * FROM material_previews WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', [taskId]);
    return rowToMaterial(row);
  }

  function listMaterialPreviews(taskId, limit = 20) {
    if (!taskId) return [];
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    return conn().all(
      'SELECT * FROM material_previews WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [taskId, n]
    ).map(rowToMaterial);
  }

  // ---------- 1B-2 C1：能力登记与角色 Prompt ----------

  function rowToCapability(r) {
    if (!r) return null;
    return {
      id: r.id,
      adapter: r.adapter,
      version: r.version || '',
      available: Number(r.available || 0) === 1,
      capabilities: parseJson(r.capabilities, {}) || {},
      source: r.source || 'probe',
      checked_at: r.checked_at,
      created_at: r.created_at
    };
  }

  function saveAgentCapability(input = {}) {
    const adapter = String(input.adapter || '').trim();
    if (!adapter) throw new Error('能力登记缺少 adapter');
    const id = shortId('cap_');
    const now = nowIso();
    conn().run(
      `INSERT INTO agent_capabilities
         (id, adapter, version, available, capabilities, source, checked_at, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      [id, adapter, String(input.version || ''), input.available ? 1 : 0,
        JSON.stringify(input.capabilities || {}), String(input.source || 'probe'), now, now]
    );
    return rowToCapability(conn().get('SELECT * FROM agent_capabilities WHERE id = ?', [id]));
  }

  function latestAgentCapabilities() {
    const rows = conn().all('SELECT * FROM agent_capabilities ORDER BY created_at DESC, rowid DESC');
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      if (seen.has(r.adapter)) continue;
      seen.add(r.adapter);
      out.push(rowToCapability(r));
    }
    return out;
  }

  function rowToRolePrompt(r) {
    if (!r) return null;
    return {
      role: r.role,
      version: Number(r.version),
      prompt: r.prompt,
      source: r.source || 'default',
      created_at: r.created_at
    };
  }

  function latestRolePrompt(role) {
    if (!role) return null;
    return rowToRolePrompt(conn().get(
      'SELECT * FROM role_prompts WHERE role = ? ORDER BY version DESC LIMIT 1', [String(role)]));
  }

  function listRolePrompts(role = null, limit = 20) {
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    return conn().all(
      role
        ? 'SELECT * FROM role_prompts WHERE role = ? ORDER BY version DESC LIMIT ?'
        : 'SELECT * FROM role_prompts ORDER BY role, version DESC LIMIT ?',
      role ? [String(role), n] : [n]
    ).map(rowToRolePrompt);
  }

  function saveRolePrompt(role, prompt, opts = {}) {
    const r = String(role || '').trim();
    if (!ROLES.includes(r)) throw new Error('未知角色: ' + r);
    const text = String(prompt || '').trim();
    if (!text) throw new Error('角色 Prompt 不能为空');
    const cur = latestRolePrompt(r);
    const version = (cur ? cur.version : 0) + 1;
    conn().run(
      `INSERT INTO role_prompts (role, version, prompt, source, created_at)
       VALUES (?,?,?,?,?)`,
      [r, version, text.slice(0, 20000), String(opts.source || 'user'), nowIso()]
    );
    return latestRolePrompt(r);
  }

  function ensureRolePrompts() {
    const d = conn();
    for (const role of ROLES) {
      const row = d.get('SELECT role FROM role_prompts WHERE role = ? LIMIT 1', [role]);
      if (!row) {
        d.run(
          `INSERT INTO role_prompts (role, version, prompt, source, created_at)
           VALUES (?,?,?,?,?)`,
          [role, 1, ROLE_PROMPTS[role], 'default', nowIso()]
        );
      }
    }
  }


  return {
    createSession, listSessions, getSession, updateSession, bindExternalSession, deleteSession,
    markContextSeeded, setTurnSummary,
    startTurn, markTurnRunning, finishTurn, getTurn, listTurns, openTurn,
    recoverOpenTurns, refreshSessionStatus, setSessionStatus,
    getVerification, latestVerification, latestValidVerification, latestAnyVerification,
    listVerifications, ensureVerification, markVerificationRunning, finishVerification,
    supersedeVerification, setVerificationDecision, recoverOpenVerifications,
    addArtifact, recordTurnDiff, recordTestEvidence, getArtifact, artifactPath, artifactAbs, listArtifacts, deleteArtifact,
    getTaskContext, listTaskContext, saveTaskContext,
    addCollaborationIntent, listCollaborationIntents,
    saveMaterialPreview, getMaterialPreview, latestMaterialPreview, listMaterialPreviews,
    saveAgentCapability, latestAgentCapabilities,
    latestRolePrompt, listRolePrompts, saveRolePrompt, ensureRolePrompts
  };
}
