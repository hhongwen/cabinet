// core-sessions.mjs — Agent 会话/Turn、需求查证、证据 Artifact、版本化共识、协作意图与角色 Prompt
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROLES, ROLE_PROMPTS } from './collaboration.mjs';
import { redactSecrets } from './redact.mjs';
import { projectLegacy, renderRules, verificationQuestionId } from './plan-rules.mjs';

const MIN_TIMEOUT_MS = 60 * 1000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const USAGE_KEYS = [
  'input_tokens', 'output_tokens', 'reasoning_tokens',
  'cache_read_tokens', 'cache_write_tokens', 'total_tokens', 'cost'
];
const REWORK_REASONS = [
  [/方案/, '方案退回'],
  [/自动测试|测试/, '自动测试退回'],
  [/审阅|评审/, '审阅退回'],
  [/人工/, '人工退回']
];

function validateWorkDir(raw) {
  const dir = String(raw || '').trim();
  if (!dir) throw new Error('工作目录不能为空');
  if (!path.isAbsolute(dir)) throw new Error('工作目录必须是绝对路径: ' + dir);
  try {
    if (!fs.statSync(dir).isDirectory()) throw new Error('不是目录');
  } catch {
    throw new Error('工作目录不存在: ' + dir);
  }
  return dir;
}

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
  if (!/^[A-Za-z0-9_.:-]{4,200}$/.test(s)) throw new Error('外部会话 ID 格式不正确');
  return s;
}

function normalizeTimeoutMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error('超时须为整数毫秒（0 表示不限时）');
  if (n === 0) return 0;
  if (n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) throw new Error('超时须为 0（不限时）或 1 分钟至 24 小时');
  return n;
}

function normalizeReworkReason(value) {
  const text = value == null ? '' : String(value).trim();
  if (!text) return null;
  return REWORK_REASONS.find(([pattern]) => pattern.test(text))?.[1] || null;
}

function safeUsage(value, agent) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = agent == null ? '' : String(agent).trim().toLowerCase();
  const isCodex = source === 'codex';
  const usage = {};
  let reported = false;
  for (const key of USAGE_KEYS) {
    const n = value[key];
    let normalized = typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
    if (isCodex && (key === 'reasoning_tokens' || key === 'cache_write_tokens' || key === 'cost')) normalized = null;
    if (!source && key === 'cost') normalized = null;
    usage[key] = normalized;
    if (normalized !== null) reported = true;
  }
  return reported ? usage : null;
}

const emptyFindings = () => ({ facts: [], suggestions: [], questions: [], unverified: [] });

function normalizeVerificationQuestions(items) {
  if (!Array.isArray(items)) return [];
  return items.map((q) => {
    if (!q || typeof q !== 'object') return q;
    const id = verificationQuestionId(q);
    return id && q.id !== id ? { ...q, id } : q;
  });
}

function normalizeFindings(raw) {
  if (!raw || typeof raw !== 'object') return emptyFindings();
  return {
    facts: Array.isArray(raw.facts) ? raw.facts : [],
    suggestions: Array.isArray(raw.suggestions) ? raw.suggestions : [],
    questions: normalizeVerificationQuestions(raw.questions),
    unverified: Array.isArray(raw.unverified) ? raw.unverified : []
  };
}

export function createSessionStore({
  dataDir, conn, nowIso, shortId, parseJson, cleanEffort,
  rowToSession, rowToTurn, getTask, requireTask,
  removeEventFiles, removeDataFile, emitTurnFinished,
  AGENT_ROLES, AGENT_TYPES, SESSION_STATUSES, VERIFICATION_STATES,
  rowToDecision, supersedeOpenDecisions
}) {
  const clampLimit = (limit, def, max) => Math.max(1, Math.min(max, Number(limit) || def));
  const listByTask = (table, mapper, taskId, limit, def, max) => {
    if (!taskId) return [];
    return conn().all(
      `SELECT * FROM ${table} WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      [taskId, clampLimit(limit, def, max)]
    ).map(mapper);
  };

  // ---------- Agent Session / Turn ----------

  const SESSION_SELECT = `
    SELECT s.*,
           lt.id AS last_turn_id, lt.status AS last_turn_status,
           lt.user_text AS last_turn_user_text, lt.result_text AS last_turn_result_text,
           lt.error AS last_turn_error, lt.summary AS last_turn_summary,
           lt.summary_state AS last_turn_summary_state, lt.summary_error AS last_turn_summary_error,
           lt.summary_at AS last_turn_summary_at, lt.started_at AS last_turn_started_at,
           lt.ended_at AS last_turn_ended_at,
           (SELECT COUNT(*) FROM session_turns t WHERE t.session_id = s.id) AS turn_count
      FROM agent_sessions s
      LEFT JOIN session_turns lt ON lt.id = (
        SELECT t.id FROM session_turns t WHERE t.session_id = s.id
         ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1
      )`;

  const getSession = (id) => (id ? rowToSession(conn().get(SESSION_SELECT + ' WHERE s.id = ?', [id])) : null);
  const getTurn = (id) => (id ? rowToTurn(conn().get('SELECT * FROM session_turns WHERE id = ?', [id])) : null);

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

  function listSessions(taskId) {
    if (!taskId) return [];
    return conn().all(SESSION_SELECT + ' WHERE s.task_id = ? ORDER BY s.created_at, s.rowid', [taskId]).map(rowToSession);
  }

  function createSession(input = {}) {
    const d = conn();
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const role = String(input.role || 'dev').trim();
    if (!AGENT_ROLES.includes(role)) throw new Error('非法角色: ' + role);
    const agent = String(input.agent || 'opencode').trim();
    if (!AGENT_TYPES.includes(agent)) throw new Error('非法 Agent: ' + agent);
    const workingDirectory = validateWorkDir(input.workingDirectory);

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
    const timeoutMs = normalizeTimeoutMs(input.timeoutMs !== undefined ? input.timeoutMs : input.timeout_ms);
    const now = nowIso();
    const seedAttached = Boolean(externalSessionId) && input.skipInitialContext !== false;
    const id = shortId('ags_');
    d.run(
      `INSERT INTO agent_sessions
         (id, task_id, role, agent, external_session_id, working_directory, model, effort, slot, read_only, timeout_ms, status, context_seeded_at, context_version, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, taskId, role, agent, externalSessionId, workingDirectory,
        input.model ? String(input.model).trim() : null, cleanEffort(input.effort) || null, slot || null,
        ['review', 'plan'].includes(role) && input.readOnly === true ? 1 : 0,
        timeoutMs, 'idle', seedAttached ? now : null,
        seedAttached ? Number(getTaskContext(taskId)?.version || 0) : 0, now, now]
    );
    return getSession(id);
  }

  function updateSession(id, fields = {}) {
    const d = conn();
    const cur = requireSession(id);
    const sets = [], args = [];

    if (fields.model !== undefined) {
      sets.push('model = ?');
      args.push(fields.model ? String(fields.model).trim() : null);
    }
    if (fields.timeout_ms !== undefined || fields.timeoutMs !== undefined) {
      const nextTimeout = normalizeTimeoutMs(fields.timeoutMs !== undefined ? fields.timeoutMs : fields.timeout_ms);
      if (nextTimeout !== (cur.timeout_ms ?? null)) { sets.push('timeout_ms = ?'); args.push(nextTimeout); }
    }
    if (fields.working_directory !== undefined) {
      const dir = validateWorkDir(fields.working_directory);
      const n = Number(d.get('SELECT COUNT(*) AS c FROM session_turns WHERE session_id = ?', [id])?.c || 0);
      if (n > 0 && dir !== cur.working_directory) throw new Error('工作目录在首次发送后不能改');
      if (dir !== cur.working_directory) { sets.push('working_directory = ?'); args.push(dir); }
    }

    if (!sets.length) return cur;
    sets.push('updated_at = ?');
    args.push(nowIso(), id);
    d.run('UPDATE agent_sessions SET ' + sets.join(', ') + ' WHERE id = ?', args);
    return getSession(id);
  }

  function bindExternalSession(sessionId, externalSessionId) {
    const cur = requireSession(sessionId);
    const ext = String(externalSessionId || '').trim();
    if (!ext) throw new Error('外部 Session ID 不能为空');
    if (cur.external_session_id && cur.external_session_id !== ext) {
      throw new Error('这个会话已经绑定了外部 Session，不能更换');
    }
    if (!cur.external_session_id) {
      conn().run('UPDATE agent_sessions SET external_session_id = ?, updated_at = ? WHERE id = ?',
        [ext, nowIso(), sessionId]);
    }
    return getSession(sessionId);
  }

  function markContextSeeded(sessionId, version = 0) {
    requireSession(sessionId);
    const now = nowIso();
    const v = Number.isInteger(Number(version)) && Number(version) >= 0 ? Number(version) : 0;
    conn().run('UPDATE agent_sessions SET context_seeded_at = ?, context_version = ?, updated_at = ? WHERE id = ?',
      [now, v, now, sessionId]);
    return getSession(sessionId);
  }

  function setTurnSummary(turnId, fields = {}) {
    requireTurn(turnId);
    const state = ['off', 'pending', 'running', 'done', 'failed'].includes(fields.state) ? fields.state : 'off';
    const sets = ['summary_state = ?'], args = [state];
    if (fields.summary !== undefined) { sets.push('summary = ?'); args.push(String(fields.summary || '').slice(0, 20000)); }
    if (fields.error !== undefined) { sets.push('summary_error = ?'); args.push(String(fields.error || '').slice(0, 2000)); }
    if (fields.model !== undefined) { sets.push('summary_model = ?'); args.push(String(fields.model || '')); }
    sets.push('summary_at = ?');
    args.push(nowIso(), turnId);
    conn().run('UPDATE session_turns SET ' + sets.join(', ') + ' WHERE id = ?', args);
    return getTurn(turnId);
  }

  function deleteSession(id) {
    const d = conn();
    const s = requireSession(id);
    if (openTurn(id)) throw new Error('这个会话还有一轮没执行完，先停止');
    const files = d.all('SELECT events_file FROM session_turns WHERE session_id = ? AND events_file IS NOT NULL', [id])
      .map((r) => r.events_file).filter(Boolean);
    const turnIds = d.all('SELECT id FROM session_turns WHERE session_id = ?', [id]).map((r) => r.id);
    const inSql = turnIds.map(() => '?').join(',');
    const artifactPaths = turnIds.length
      ? d.all(`SELECT path FROM artifacts WHERE source_kind = ? AND source_id IN (${inSql})`, ['turn', ...turnIds])
        .map((r) => r.path)
      : [];
    d.tx(() => {
      if (turnIds.length) {
        d.run(`DELETE FROM artifacts WHERE source_kind = ? AND source_id IN (${inSql})`, ['turn', ...turnIds]);
      }
      d.run('DELETE FROM agent_sessions WHERE id = ?', [id]);
    });
    return {
      removed: s,
      removedTurnFiles: removeEventFiles(files),
      removedArtifacts: artifactPaths.reduce((sum, p) => sum + removeDataFile(p), 0)
    };
  }

  function startTurn(sessionId, userText, { reworkReason = null } = {}) {
    const d = conn();
    const session = requireSession(sessionId);
    const text = String(userText || '').trim();
    if (!text) throw new Error('说点什么再发送');
    const now = nowIso();
    const id = shortId('turn_');
    const metrics = JSON.stringify({
      agent: session.agent || null, model: session.model || null,
      role: session.role || null, effort: session.effort || null,
      rework_reason: normalizeReworkReason(reworkReason), usage: null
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
      if (/UNIQUE|constraint/i.test(String(e.message || ''))) throw new Error('这个会话还有一轮没结束');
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
      d.run("UPDATE agent_sessions SET status = 'busy', updated_at = ? WHERE id = ?", [now, cur.session_id]);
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

    let text = redactSecrets(String(result.resultText || ''));
    const MAX = 200 * 1024;
    if (text.length > MAX) text = text.slice(0, MAX) + '\n[结果超过 200 KB，已截断；完整事件见 events_file]';

    const now = nowIso();
    const parsedMetrics = parseJson(d.get('SELECT metrics FROM session_turns WHERE id = ?', [turnId])?.metrics, {});
    const metrics = parsedMetrics && typeof parsedMetrics === 'object' && !Array.isArray(parsedMetrics) ? parsedMetrics : {};
    const usage = safeUsage(result?.usage, metrics.agent);
    const usageSet = usage ? ', metrics = ?' : '';
    const usageValues = usage ? [JSON.stringify({
      agent: metrics.agent ?? null, model: metrics.model ?? null,
      role: metrics.role ?? null, effort: metrics.effort ?? null,
      rework_reason: metrics.rework_reason ?? null, usage_format: 2, usage
    })] : [];

    d.tx(() => {
      d.run(
        `UPDATE session_turns
            SET status = ?, result_text = ?, error = ?, exit_code = ?,
                ended_at = ?, updated_at = ?${usageSet}
          WHERE id = ?`,
        [status, text, redactSecrets(String(result.error || '')).slice(0, 4000),
          result.exitCode == null ? null : Number(result.exitCode), now, now, ...usageValues, turnId]
      );
      d.run('UPDATE agent_sessions SET status = ?, updated_at = ? WHERE id = ?',
        [status === 'unknown' ? 'unknown' : 'idle', now, cur.session_id]);
      d.run('UPDATE tasks SET updated_at = ? WHERE id = (SELECT task_id FROM agent_sessions WHERE id = ?)',
        [now, cur.session_id]);
    });

    const finished = getTurn(turnId);
    try {
      const session = getSession(cur.session_id);
      const task = session ? getTask(session.task_id) : null;
      if (session && cur.events_file && fs.existsSync(path.resolve(dataDir, cur.events_file))) {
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

  function listTurns(sessionId, limit = 20) {
    if (!sessionId) return [];
    return conn().all(
      'SELECT * FROM session_turns WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      [sessionId, clampLimit(limit, 20, 200)]
    ).map(rowToTurn).reverse();
  }

  function openTurn(sessionId) {
    if (!sessionId) return null;
    return rowToTurn(conn().get(
      "SELECT * FROM session_turns WHERE session_id = ? AND status IN ('queued','running') ORDER BY created_at LIMIT 1",
      [sessionId]
    ));
  }

  function setSessionStatus(sessionId, status) {
    if (!SESSION_STATUSES.includes(status)) throw new Error('非法会话状态: ' + status);
    requireSession(sessionId);
    conn().run('UPDATE agent_sessions SET status = ?, updated_at = ? WHERE id = ?', [status, nowIso(), sessionId]);
    return getSession(sessionId);
  }

  function refreshSessionStatus(sessionId) {
    const d = conn();
    const cur = requireSession(sessionId);
    const open = openTurn(sessionId);
    const last = d.get('SELECT status FROM session_turns WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', [sessionId]);
    const next = open ? 'busy'
      : last?.status === 'unknown' ? 'unknown'
        : (cur.status === 'unavailable' && !last ? 'unavailable' : 'idle');
    if (next !== cur.status) {
      d.run('UPDATE agent_sessions SET status = ?, updated_at = ? WHERE id = ?', [next, nowIso(), sessionId]);
      return getSession(sessionId);
    }
    return cur;
  }

  function recoverOpenTurns() {
    const d = conn();
    d.run("UPDATE session_turns SET summary_state = 'failed', summary_error = ? WHERE summary_state IN ('pending','running')",
      ['Cabinet 重启，摘要待重试']);
    const rows = d.all("SELECT id, session_id FROM session_turns WHERE status IN ('queued','running')");
    if (!rows.length) return 0;
    const now = nowIso();
    d.tx(() => {
      for (const r of rows) {
        d.run("UPDATE session_turns SET status = 'unknown', error = ?, ended_at = ?, updated_at = ? WHERE id = ?",
          ['Cabinet 重启，执行状态待核对', now, now, r.id]);
        d.run("UPDATE agent_sessions SET status = 'unknown', updated_at = ? WHERE id = ?", [now, r.session_id]);
      }
    });
    return rows.length;
  }

  // ---------- 需求查证（1B） ----------

  function rowToVerification(r) {
    if (!r) return null;
    return {
      id: r.id, task_id: r.task_id,
      requirement_hash: r.requirement_hash,
      snapshot_hash: r.snapshot_hash || '',
      source_hash: r.source_hash || '',
      authorization_hash: r.authorization_hash || '',
      authorization: parseJson(r.authorization, {}) || {},
      requested_by: r.requested_by || 'auto',
      state: r.state,
      findings: normalizeFindings(parseJson(r.findings, null)),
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

  const getVerification = (id) => (id ? rowToVerification(conn().get('SELECT * FROM verifications WHERE id = ?', [id])) : null);

  function requireVerification(id) {
    const v = getVerification(id);
    if (!v) throw new Error('查证记录不存在: ' + id);
    return v;
  }

  function queryLatestVerification(taskId, match = {}, validOnly = false) {
    if (!taskId) return null;
    const where = validOnly ? ["task_id = ?", "state IN ('done','partial')", 'superseded_at IS NULL'] : ['task_id = ?'];
    const args = [taskId];
    for (const [key, col] of [
      ['requirementHash', 'requirement_hash'], ['sourceHash', 'source_hash'],
      ['authorizationHash', 'authorization_hash'], ['snapshotHash', 'snapshot_hash']
    ]) {
      if (match[key]) { where.push(col + ' = ?'); args.push(String(match[key])); }
    }
    return rowToVerification(conn().get(
      'SELECT * FROM verifications WHERE ' + where.join(' AND ') + ' ORDER BY created_at DESC, rowid DESC LIMIT 1',
      args
    ));
  }

  const latestVerification = (taskId, hash = null) => queryLatestVerification(taskId, hash ? { requirementHash: hash } : {});
  const latestValidVerification = (taskId, match = {}) => queryLatestVerification(taskId, match, true);
  const latestAnyVerification = (taskId, match = {}) => queryLatestVerification(taskId, match, false);
  const listVerifications = (taskId, limit = 20) => listByTask('verifications', rowToVerification, taskId, limit, 20, 100);

  function ensureVerification(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const hash = String(input.requirementHash || '').trim();
    if (!hash) throw new Error('缺少需求版本 hash');
    const snapshotHash = String(input.snapshotHash || '').trim();
    const sourceHash = String(input.sourceHash || '').trim();
    const authorizationHash = String(input.authorizationHash || '').trim();

    if (input.force !== true) {
      const existing = latestAnyVerification(taskId, { requirementHash: hash, snapshotHash, sourceHash, authorizationHash });
      if (existing && ['pending', 'running', 'done', 'partial'].includes(existing.state)) return existing;
    }

    const id = shortId('ver_');
    const now = nowIso();
    conn().run(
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
    const sets = ["state = 'running'", 'started_at = ?'], args = [nowIso()];
    if (fields.model !== undefined) { sets.push('model = ?'); args.push(String(fields.model || '')); }
    if (fields.sessionId !== undefined) { sets.push('session_id = ?'); args.push(fields.sessionId || null); }
    if (fields.eventsFile !== undefined) { sets.push('events_file = ?'); args.push(fields.eventsFile || null); }
    args.push(id);
    conn().run('UPDATE verifications SET ' + sets.join(', ') + ' WHERE id = ?', args);
    return getVerification(id);
  }

  function finishVerification(id, fields = {}) {
    const prev = requireVerification(id);
    const state = VERIFICATION_STATES.includes(fields.state) ? fields.state : 'done';
    const now = nowIso();
    const sets = ['state = ?', 'findings = ?', 'raw_text = ?', 'error = ?', 'finished_at = ?'];
    const args = [
      state, JSON.stringify(normalizeFindings(fields.findings)),
      String(fields.rawText || '').slice(0, 60000),
      String(fields.error || '').slice(0, 4000), now
    ];
    if (state === 'superseded') { sets.push('superseded_at = ?'); args.push(now); }
    for (const [key, col, fmt] of [
      ['model', 'model', (v) => String(v || '')],
      ['sessionId', 'session_id', (v) => v || null],
      ['eventsFile', 'events_file', (v) => v || null],
      ['snapshotMeta', 'snapshot_meta', (v) => JSON.stringify(v || {})],
      ['execution', 'execution', (v) => JSON.stringify(v || {})],
      ['checks', 'checks', (v) => JSON.stringify(v || {})],
      ['snapshotHash', 'snapshot_hash', (v) => String(v || '')],
      ['sourceHash', 'source_hash', (v) => String(v || '')],
      ['authorizationHash', 'authorization_hash', (v) => String(v || '')]
    ]) {
      if (fields[key] !== undefined) { sets.push(col + ' = ?'); args.push(fmt(fields[key])); }
    }
    args.push(id);
    conn().run('UPDATE verifications SET ' + sets.join(', ') + ' WHERE id = ?', args);

    if (state === 'done' || state === 'partial') {
      const qs = fields.findings?.questions;
      const blocked = Array.isArray(qs) && qs.length && !qs.every((q) => q?.resolved);
      conn().run('UPDATE tasks SET verify_blocked = ?, updated_at = ? WHERE id = ?', [blocked ? 1 : 0, now, prev.task_id]);
    }
    try {
      const v = getVerification(id);
      if (v?.events_file && fs.existsSync(path.resolve(dataDir, v.events_file))) {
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
    if (!['done', 'partial'].includes(v.state)) {
      throw new Error('查证结果不是当前有效版本（state=' + v.state + '），不能改动开工状态');
    }
    const d = conn();
    const now = nowIso();
    d.tx(() => {
      d.run('UPDATE verifications SET user_decision = ?, decision_note = ?, decided_at = ? WHERE id = ?',
        [decision, String(note || '').slice(0, 2000), now, id]);
      d.run(
        `UPDATE tasks SET dev_ready = ?, dev_ready_source = 'user', dev_ready_at = ?,
          verify_blocked = ?, updated_at = ? WHERE id = ?`,
        [decision === 'blocked' ? 0 : 1, now, decision === 'blocked' ? 1 : 0, now, v.task_id]
      );
    });
    return { verification: getVerification(id), task: getTask(v.task_id) };
  }

  function supersedeVerification(id, reason = '') {
    requireVerification(id);
    const now = nowIso();
    conn().run(
      `UPDATE verifications SET state = 'superseded', superseded_at = ?, error = ?,
        finished_at = COALESCE(finished_at, ?) WHERE id = ?`,
      [now, String(reason || '依据已变化').slice(0, 2000), now, id]
    );
    return getVerification(id);
  }

  function recoverOpenVerifications() {
    const d = conn();
    const rows = d.all("SELECT id FROM verifications WHERE state IN ('pending','running')");
    if (!rows.length) return 0;
    const now = nowIso();
    d.tx(() => {
      for (const r of rows) {
        d.run(
          "UPDATE verifications SET state = 'failed', error = ?, finished_at = ? WHERE id = ? AND state IN ('pending','running')",
          ['Cabinet 重启，查证状态待核对', now, r.id]
        );
      }
    });
    return rows.length;
  }

  // ---------- 1B-1：证据与版本化共识 ----------

  function artifactAbs(rel) {
    const abs = path.resolve(dataDir, String(rel || ''));
    if (!abs.startsWith(path.resolve(dataDir) + path.sep)) throw new Error('证据路径越界');
    return abs;
  }

  const rowToArtifact = (r) => (r ? {
    id: r.id, task_id: r.task_id, source_kind: r.source_kind, source_id: r.source_id ?? null,
    kind: r.kind, path: r.path, sha256: r.sha256, bytes: Number(r.bytes || 0),
    media_type: r.media_type, check_state: r.check_state || 'unchecked',
    check_note: r.check_note || '', meta: parseJson(r.meta, {}) || {}, created_at: r.created_at
  } : null);

  function addArtifact(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const rel = String(input.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel) throw new Error('证据缺少路径');
    let buf;
    try { buf = fs.readFileSync(artifactAbs(rel)); } catch { throw new Error('证据文件不存在: ' + rel); }
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const sourceKind = String(input.sourceKind || 'task');
    const sourceId = input.sourceId || null;
    const kind = String(input.kind || 'file');
    conn().run(
      `INSERT OR IGNORE INTO artifacts
         (id, task_id, source_kind, source_id, kind, path, sha256, bytes, media_type, check_state, check_note, meta, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [shortId('art_'), taskId, sourceKind, sourceId, kind, rel, sha256, buf.length,
        String(input.mediaType || 'application/octet-stream'), String(input.checkState || 'unchecked'),
        String(input.checkNote || '').slice(0, 2000), JSON.stringify(input.meta || {}), nowIso()]
    );
    return rowToArtifact(conn().get(
      'SELECT * FROM artifacts WHERE task_id = ? AND source_kind = ? AND source_id IS ? AND kind = ? AND path = ?',
      [taskId, sourceKind, sourceId, kind, rel]
    ));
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

  function recordTestEvidence(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const command = redactSecrets(String(input.command || '').trim());
    if (!command) throw new Error('测试证据缺少命令');
    const exitCode = typeof input.exitCode === 'string' && input.exitCode.trim() ? Number(input.exitCode) : input.exitCode;
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) throw new Error('测试证据缺少有效退出码');
    const diff = input.diffArtifactId
      ? getArtifact(String(input.diffArtifactId))
      : listArtifacts(taskId, 200).find((a) => a.kind === 'diff' && a.check_state === 'checked') || null;
    if (input.diffArtifactId && !diff) throw new Error('指定的 Diff 证据不存在');
    if (!diff || diff.task_id !== taskId || diff.kind !== 'diff' || diff.check_state !== 'checked') {
      throw new Error('测试证据必须绑定当前已核验的 Diff');
    }
    const content = redactSecrets(String(input.log || input.content || ''));
    const rel = 'artifacts/test-evidence-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + '.log';
    const abs = path.join(dataDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content.slice(0, 100000), 'utf8');
    return addArtifact({
      taskId, sourceKind: 'test', sourceId: diff.id, kind: 'test', path: rel,
      mediaType: 'text/plain', checkState: 'checked', checkNote: String(input.note || ''),
      meta: {
        command, exitCode,
        test_origin: input.execution ? 'cabinet' : 'manual',
        ...(input.execution ? { execution: input.execution } : {}),
        diff_id: diff.id, diff_sha256: diff.sha256,
        requirement_hash: String(input.requirementHash || ''),
        recorded_at: nowIso()
      }
    });
  }

  const getArtifact = (id) => (id ? rowToArtifact(conn().get('SELECT * FROM artifacts WHERE id = ?', [id])) : null);

  function artifactPath(id) {
    const a = getArtifact(id);
    if (!a) throw new Error('证据不存在: ' + id);
    return artifactAbs(a.path);
  }

  function listArtifacts(taskId, opts = {}) {
    if (!taskId) return [];
    const where = ['task_id = ?'], args = [taskId];
    if (opts.kind) { where.push('kind = ?'); args.push(String(opts.kind)); }
    if (opts.sourceKind) { where.push('source_kind = ?'); args.push(String(opts.sourceKind)); }
    if (opts.sourceId) { where.push('source_id = ?'); args.push(String(opts.sourceId)); }
    args.push(clampLimit(opts.limit, 100, 200));
    return conn().all('SELECT * FROM artifacts WHERE ' + where.join(' AND ') + ' ORDER BY created_at DESC, rowid DESC LIMIT ?', args)
      .map(rowToArtifact);
  }

  function deleteArtifact(id) {
    const a = getArtifact(id);
    if (!a) return { removed: null };
    const d = conn();
    d.run('DELETE FROM artifacts WHERE id = ?', [id]);
    const still = Number(d.get('SELECT COUNT(*) AS c FROM artifacts WHERE path = ?', [a.path])?.c || 0);
    return { removed: a, removedFile: still === 0 ? removeDataFile(a.path) : 0 };
  }

  const rowToContext = (r) => (r ? {
    task_id: r.task_id, version: Number(r.version), requirement_hash: r.requirement_hash || '',
    body: r.body || '', structured: parseJson(r.structured, {}) || {},
    source: r.source || 'manual', created_at: r.created_at
  } : null);

  function getTaskContext(taskId) {
    if (!taskId) return null;
    const context = rowToContext(conn().get('SELECT * FROM task_context WHERE task_id = ? ORDER BY version DESC LIMIT 1', [taskId]));
    if (!context || context.structured?.plan_rules || !/^(decision:|plan-review:|consensus$)/.test(context.source)) return context;
    const cards = conn().all(
      "SELECT * FROM decisions WHERE task_id=? AND status='resolved' AND context_version < ? ORDER BY context_version, rowid",
      [taskId, context.version]
    ).map(rowToDecision);
    return cards.length ? projectLegacy(context, cards, listTaskContext(taskId, 200)) : context;
  }

  function listTaskContext(taskId, limit = 50) {
    if (!taskId) return [];
    return conn().all(
      'SELECT * FROM task_context WHERE task_id = ? ORDER BY version DESC LIMIT ?',
      [taskId, clampLimit(limit, 50, 200)]
    ).map(rowToContext);
  }

  function saveTaskContext(taskId, input = {}) {
    requireTask(taskId);
    const d = conn();
    const current = getTaskContext(taskId);
    const currentVersion = current ? current.version : 0;
    const expected = input.expectedVersion === undefined ? null : Number(input.expectedVersion);
    if (expected !== null && (!Number.isInteger(expected) || expected !== currentVersion)) {
      throw Object.assign(new Error('共识已被更新（当前 v' + currentVersion + '，你基于 v' + expected + '）'), { code: 'ECONFLICT' });
    }
    const version = currentVersion + 1;
    let body = String(input.body || '');
    let structured = input.structured && typeof input.structured === 'object' ? input.structured : {};
    if (['consensus', 'brief'].includes(input.source) && input.requirementHash
      && current?.requirement_hash === input.requirementHash && current.structured?.plan_rules?.length) {
      structured = { ...structured, plan_base: body, plan_rules: current.structured.plan_rules };
      body = renderRules(body, structured.plan_rules);
    }
    if (body.length > 200000) throw new Error('共识超过 20 万字符，未保存，请精简后重试');
    const now = nowIso();
    d.run(
      'INSERT INTO task_context (task_id, version, requirement_hash, body, structured, source, created_at) VALUES (?,?,?,?,?,?,?)',
      [taskId, version, String(input.requirementHash || ''), body, JSON.stringify(structured), String(input.source || 'manual'), now]
    );
    d.run('UPDATE tasks SET updated_at = ? WHERE id = ?', [now, taskId]);
    if (!input.skipDecisionSupersede) supersedeOpenDecisions(taskId, version);
    return getTaskContext(taskId);
  }

  // ---------- 1B-2：协作意图、材料预览、能力登记与角色 Prompt ----------

  const rowToIntent = (r) => (r ? {
    id: r.id, task_id: r.task_id, session_id: r.session_id ?? null, turn_id: r.turn_id ?? null,
    protocol_version: r.protocol_version == null ? null : Number(r.protocol_version),
    outcome: r.outcome || '', summary: r.summary || '',
    artifact_refs: parseJson(r.artifact_refs, []) || [],
    unresolved: parseJson(r.unresolved, []) || [],
    next_action: parseJson(r.next_action, {}) || {},
    raw_text: r.raw_text || '', state: r.state || 'invalid',
    errors: parseJson(r.errors, []) || [], created_at: r.created_at
  } : null);

  function addCollaborationIntent(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const id = shortId('ci_');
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
        String(input.rawText || '').slice(0, 60000), String(input.state || 'invalid'),
        JSON.stringify(Array.isArray(input.errors) ? input.errors : []), nowIso()]
    );
    return rowToIntent(conn().get('SELECT * FROM collaboration_intents WHERE id = ?', [id]));
  }

  const listCollaborationIntents = (taskId, limit = 50) =>
    listByTask('collaboration_intents', rowToIntent, taskId, limit, 50, 200);

  const rowToMaterial = (r) => (r ? {
    id: r.id, task_id: r.task_id, role: r.role, body: r.body || '',
    refs: parseJson(r.refs, {}) || {}, hash: r.hash, created_at: r.created_at
  } : null);

  function saveMaterialPreview(input = {}) {
    const taskId = String(input.taskId || '').trim();
    requireTask(taskId);
    const id = shortId('mp_');
    conn().run(
      'INSERT INTO material_previews (id, task_id, role, body, refs, hash, created_at) VALUES (?,?,?,?,?,?,?)',
      [id, taskId, String(input.role || ''), String(input.body || '').slice(0, 60000),
        JSON.stringify(input.refs || {}), String(input.hash || ''), nowIso()]
    );
    return rowToMaterial(conn().get('SELECT * FROM material_previews WHERE id = ?', [id]));
  }

  const getMaterialPreview = (id) => (id ? rowToMaterial(conn().get('SELECT * FROM material_previews WHERE id = ?', [id])) : null);

  function latestMaterialPreview(taskId, role = null) {
    if (!taskId) return null;
    const sql = role
      ? 'SELECT * FROM material_previews WHERE task_id = ? AND role = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
      : 'SELECT * FROM material_previews WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1';
    return rowToMaterial(conn().get(sql, role ? [taskId, role] : [taskId]));
  }

  const listMaterialPreviews = (taskId, limit = 20) =>
    listByTask('material_previews', rowToMaterial, taskId, limit, 20, 100);

  const rowToCapability = (r) => (r ? {
    id: r.id, adapter: r.adapter, version: r.version || '', available: Number(r.available || 0) === 1,
    capabilities: parseJson(r.capabilities, {}) || {}, source: r.source || 'probe',
    checked_at: r.checked_at, created_at: r.created_at
  } : null);

  function saveAgentCapability(input = {}) {
    const adapter = String(input.adapter || '').trim();
    if (!adapter) throw new Error('能力登记缺少 adapter');
    const id = shortId('cap_');
    const now = nowIso();
    conn().run(
      `INSERT INTO agent_capabilities (id, adapter, version, available, capabilities, source, checked_at, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      [id, adapter, String(input.version || ''), input.available ? 1 : 0,
        JSON.stringify(input.capabilities || {}), String(input.source || 'probe'), now, now]
    );
    return rowToCapability(conn().get('SELECT * FROM agent_capabilities WHERE id = ?', [id]));
  }

  function latestAgentCapabilities() {
    const seen = new Set();
    const out = [];
    for (const r of conn().all('SELECT * FROM agent_capabilities ORDER BY created_at DESC, rowid DESC')) {
      if (seen.has(r.adapter)) continue;
      seen.add(r.adapter);
      out.push(rowToCapability(r));
    }
    return out;
  }

  const rowToRolePrompt = (r) => (r ? {
    role: r.role, version: Number(r.version), prompt: r.prompt, source: r.source || 'default', created_at: r.created_at
  } : null);

  const latestRolePrompt = (role) => (role
    ? rowToRolePrompt(conn().get('SELECT * FROM role_prompts WHERE role = ? ORDER BY version DESC LIMIT 1', [String(role)]))
    : null);

  function listRolePrompts(role = null, limit = 20) {
    const n = clampLimit(limit, 20, 100);
    return conn().all(
      role ? 'SELECT * FROM role_prompts WHERE role = ? ORDER BY version DESC LIMIT ?'
        : 'SELECT * FROM role_prompts ORDER BY role, version DESC LIMIT ?',
      role ? [String(role), n] : [n]
    ).map(rowToRolePrompt);
  }

  function saveRolePrompt(role, prompt, opts = {}) {
    const r = String(role || '').trim();
    if (!ROLES.includes(r)) throw new Error('未知角色: ' + r);
    const text = String(prompt || '').trim();
    if (!text) throw new Error('角色 Prompt 不能为空');
    const version = (latestRolePrompt(r)?.version || 0) + 1;
    conn().run('INSERT INTO role_prompts (role, version, prompt, source, created_at) VALUES (?,?,?,?,?)',
      [r, version, text.slice(0, 20000), String(opts.source || 'user'), nowIso()]);
    return latestRolePrompt(r);
  }

  function ensureRolePrompts() {
    const d = conn();
    for (const role of ROLES) {
      if (!d.get('SELECT role FROM role_prompts WHERE role = ? LIMIT 1', [role])) {
        d.run('INSERT INTO role_prompts (role, version, prompt, source, created_at) VALUES (?,?,?,?,?)',
          [role, 1, ROLE_PROMPTS[role], 'default', nowIso()]);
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
