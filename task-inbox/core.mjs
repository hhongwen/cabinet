// core.mjs — 任务存储纯逻辑层（SQLite WAL + 附件文件系统）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { openSqlite, applySchema, migrateFromJson } from './storage.mjs';
import { bundleReferences } from './backup.mjs';
import { resolveAttachment } from './attachment-paths.mjs';
import { normalizeTestCommand, normalizeTestTargets } from './project-test-config.mjs';
import {
  DEFAULT_FEISHU_SETTINGS, FEISHU_DM_DEFAULT, FEISHU_OPEN_GROUP_CODEX_ERROR,
  validateFeishuStyleRule, isOpenFeishuProject, normalizeFeishuSettings,
  publicFeishuSettings, feishuCacheHitRate, createFeishuStore
} from './core-feishu.mjs';
import { createSessionStore } from './core-sessions.mjs';
import { OPEN_DECISION_SQL, createDecisionStore } from './core-decisions.mjs';

export {
  FEISHU_DM_DEFAULT, FEISHU_OPEN_GROUP_CODEX_ERROR,
  validateFeishuStyleRule, isOpenFeishuProject, normalizeFeishuSettings,
  publicFeishuSettings, feishuCacheHitRate
};

export const STATUSES = ['todo', 'doing', 'done'];
export const PRIORITIES = ['p0', 'p1', 'p2', 'p3', 'p4'];
export const KINDS = ['text', 'image', 'image_text', 'link', 'file', 'mixed'];
export const LINK_KINDS = ['merge_parent', 'split_of', 'parent', 'depends_on'];
export const AGENT_ROLES = ['plan', 'dev', 'review', 'test'];
export const AGENT_TYPES = ['opencode', 'codex'];
export const SESSION_STATUSES = ['idle', 'busy', 'unavailable', 'unknown'];
export const TURN_STATUSES = ['queued', 'running', 'completed', 'failed', 'interrupted', 'unknown'];
export const VERIFICATION_STATES = ['pending', 'running', 'done', 'partial', 'failed', 'superseded', 'cancelled'];
export const DECISION_STATUSES = ['pending', 'needs_evidence', 'deferred', 'resolved', 'superseded', 'cancelled'];

export const PRIORITY_LABEL = { p0: 'P0 阻塞', p1: 'P1 紧急', p2: 'P2 常规', p3: 'P3 低', p4: 'P4 待定' };
export const KIND_LABEL = { text: '文字', image: '图片', image_text: '图+文', link: '链接', file: '附件', mixed: '混合' };

export const ROLE_DEFAULT_ROLES = [
  'plan', 'dev', 'review', 'test', 'verification',
  'design_review', 'design_review_strong', 'impl_review', 'plan_peer'
];
export const ROLE_DEFAULT_EFFORTS = ['', 'low', 'medium', 'high', 'max', 'xhigh'];
const ROLE_DEFAULT_SKILLS = {
  dev: 'ponytail',
  design_review: 'design-review',
  design_review_strong: 'design-review',
  impl_review: 'implementation-review'
};
const defaultSkillFor = (role) => ROLE_DEFAULT_SKILLS[role] || '';

export function emptyRoleDefaults() {
  return Object.fromEntries(ROLE_DEFAULT_ROLES.map((r) => [r, {
    agent: '', model: '', effort: '', skill: defaultSkillFor(r)
  }]));
}

export const DEFAULT_SETTINGS = {
  backend: 'auto',
  model: 'auto/deepseek-v4.1-flash',
  classify: true,
  archive_after_days: 30,
  auto_rework_rounds: 2,
  auto_tech_retries: 2,
  role_defaults: emptyRoleDefaults(),
  feishu: DEFAULT_FEISHU_SETTINGS
};

export const DEFAULT_PROJECT_NAME = '默认';
const MAX_MESSAGES_PER_TASK = 2000;
const STUCK_PENDING_MS = 5 * 60 * 1000;
const MAX_DEPTH = 5;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PRIORITY_ORDER_SQL = `CASE priority
  WHEN 'p0' THEN 0 WHEN 'p1' THEN 1 WHEN 'p2' THEN 2 WHEN 'p3' THEN 3
  WHEN 'p4' THEN 4 ELSE 9 END`;

const cleanEffort = (value) => {
  const v = String(value || '').trim().toLowerCase();
  return ROLE_DEFAULT_EFFORTS.includes(v) ? v : '';
};

const cleanSkill = (value) => {
  const v = String(value || '').trim();
  return /^[a-z0-9_-]{1,80}$/.test(v) ? v : '';
};

function normalizeRoleDefaults(input) {
  const out = emptyRoleDefaults();
  if (!input || typeof input !== 'object') return out;
  for (const role of ROLE_DEFAULT_ROLES) {
    const v = input[role];
    if (!v || typeof v !== 'object') continue;
    const agent = String(v.agent || '').trim();
    out[role] = {
      agent: AGENT_TYPES.includes(agent) ? agent : '',
      model: String(v.model || '').trim().slice(0, 200),
      effort: cleanEffort(v.effort),
      skill: cleanSkill(v.skill) || defaultSkillFor(role)
    };
  }
  return out;
}

function createChannel(label) {
  const listeners = new Set();
  return {
    on(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(payload) {
      for (const fn of listeners) {
        try { fn(payload); } catch (e) { console.warn(`[task-inbox] ${label}监听器失败：` + e.message); }
      }
    }
  };
}

function parseJson(text, fallback) {
  if (text === null || text === undefined || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function normalizeDir(d = {}) {
  const raw = typeof d === 'string' ? { path: d } : d;
  return {
    path: String(raw.path || '').trim(),
    note: String(raw.note || '').trim().slice(0, 200),
    primary: !!raw.primary
  };
}

function normalizeGaps(g) {
  if (!Array.isArray(g)) return [];
  return g.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean).slice(0, 3);
}

function normalizeGapOptions(value, gaps) {
  if (!Array.isArray(value)) return [];
  return gaps.flatMap((gap) => {
    const entry = value.find((item) => item?.gap === gap);
    if (!Array.isArray(entry?.options)) return [];
    const labels = [...new Set(entry.options
      .filter((x) => typeof x === 'string')
      .map((x) => x.trim().slice(0, 120))
      .filter(Boolean))].slice(0, 3);
    if (!labels.length) return [];
    const rawRec = typeof entry.recommended === 'string' ? entry.recommended.trim().slice(0, 120) : '';
    const recommended = labels.includes(rawRec) ? rawRec : '';
    const reason = typeof entry.reason === 'string' ? entry.reason.trim().slice(0, 300) : '';
    return [{ gap, options: labels, ...(recommended ? { recommended } : {}), ...(reason ? { reason } : {}) }];
  });
}

function autopilotValue(value) {
  if (value == null) return null;
  if (typeof value !== 'boolean') throw new Error('自动接力只接受开启或关闭');
  return Number(value);
}

function normalizeAttachments(a) {
  if (!a || typeof a !== 'object') return null;
  const images = Array.isArray(a.images) ? a.images.filter(Boolean) : [];
  const files = Array.isArray(a.files) ? a.files.filter(Boolean) : [];
  return (images.length || files.length) ? { images, files } : null;
}

function normalizeHours(v) {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeDate(v, field) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (!DATE_RE.test(s)) throw new Error((field || '日期') + '只接受 YYYY-MM-DD（收到「' + s + '」）');
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error((field || '日期') + '不是一个真实存在的日子（收到「' + s + '」）');
  }
  return s;
}

function seqLabel(n) {
  const num = Number(n);
  return Number.isFinite(num) && num > 0 ? 'T-' + String(Math.trunc(num)).padStart(3, '0') : null;
}

function normalizeOwner(v) {
  if (v === null || v === undefined) return null;
  return String(v).trim().slice(0, 60) || null;
}

const truthy = (v) => {
  if (v === true || v === 1) return true;
  if (typeof v === 'number') return v !== 0;
  return ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());
};

const devReadyFilter = (v) => {
  if (v === undefined || v === null || v === '') return null;
  if (v === true || v === 'true') return 1;
  if (v === false || v === 'false') return 0;
  const n = Number(v);
  return n === 0 || n === 1 ? n : null;
};

const prereqBlocks = (r) => !r.merged_into && r.status !== 'done' && !r.archived_at;
const childDone = (c) => !!c.merged_into || c.status === 'done';

export function createCore(dataDir) {
  const dbFile = path.join(dataDir, 'tasks.db');
  const jsonFile = path.join(dataDir, 'tasks.json');
  const imagesDir = path.join(dataDir, 'images');
  const filesDir = path.join(dataDir, 'files');
  const settingsFile = path.join(dataDir, 'settings.json');

  let db = null;
  let idSeq = 0;

  const turnFinish = createChannel('Turn 事件');
  const taskActivity = createChannel('任务事件');
  const feishuAccess = createChannel('飞书权限变更');
  const onTurnFinished = turnFinish.on;
  const emitTurnFinished = turnFinish.emit;
  const onTaskActivity = taskActivity.on;
  const emitTaskActivity = taskActivity.emit;
  const onFeishuAccessChanged = feishuAccess.on;
  const emitFeishuAccessChanged = feishuAccess.emit;

  const nowIso = () => new Date().toISOString();
  const shortId = (prefix) => {
    idSeq = (idSeq + 1) % Number.MAX_SAFE_INTEGER;
    return prefix + Date.now().toString(36) + idSeq.toString(36) + Math.random().toString(36).slice(2, 6);
  };
  const normalizeKind = (k) => (KINDS.includes(k) ? k : 'text');

  function conn() {
    if (db) return db;
    fs.mkdirSync(dataDir, { recursive: true });
    db = applySchema(openSqlite(dbFile));
    return db;
  }

  function countOpenTurns() {
    try {
      return Number(conn().get("SELECT COUNT(*) AS c FROM session_turns WHERE status IN ('queued', 'running')")?.c || 0);
    } catch { return 0; }
  }

  function ensureDefaultProject() {
    if (!db || Number(db.get('SELECT COUNT(*) AS c FROM projects')?.c || 0) > 0) return;
    const now = nowIso();
    db.run(
      'INSERT OR IGNORE INTO projects (id, name, aliases, dirs, created_at, updated_at) VALUES (?,?,?,?,?,?)',
      ['p_default', DEFAULT_PROJECT_NAME, '[]', '[]', now, now]
    );
  }

  function rowToProject(r) {
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      aliases: parseJson(r.aliases, []),
      dirs: parseJson(r.dirs, []),
      sort_order: Number(r.sort_order || 0),
      default_agent: r.default_agent ?? null,
      default_model: r.default_model ?? null,
      verify_enabled: Number(r.verify_enabled || 0) === 1,
      verify_model: r.verify_model ?? null,
      verify_dirs: parseJson(r.verify_dirs, []),
      verify_authorized_at: r.verify_authorized_at ?? null,
      test_command: r.test_command || '',
      test_targets: parseJson(r.test_targets, []),
      archived_at: r.archived_at ?? null,
      isDefault: r.name === DEFAULT_PROJECT_NAME,
      created_at: r.created_at,
      updated_at: r.updated_at
    };
  }

  function rowToTask(r) {
    if (!r) return null;
    const devGaps = normalizeGaps(parseJson(r.dev_gaps, []));
    const t = {
      id: r.id,
      title: r.title,
      kind: r.kind,
      payload: parseJson(r.payload, { text: null, images: [], files: [], urls: [], path: null }),
      project: r.project,
      project_id: r.project_id,
      category: r.category,
      status: r.status,
      priority: r.priority,
      note: r.note,
      source: r.source,
      brief: r.brief,
      brief_at: r.brief_at,
      brief_source: r.brief_source || '',
      classify_state: r.classify_state,
      classify_reason: r.classify_reason,
      classify_model: r.classify_model,
      claimed_by: r.claimed_by,
      needs_project: Number(r.needs_project || 0) === 1,
      dev_ready: Number(r.dev_ready ?? 1) !== 0,
      dev_gaps: devGaps,
      gap_options: normalizeGapOptions(parseJson(r.gap_options, []), devGaps),
      autopilot: r.autopilot == null ? null : Number(r.autopilot) !== 0,
      dev_ready_source: r.dev_ready_source || '',
      dev_ready_at: r.dev_ready_at || null,
      verify_blocked: Number(r.verify_blocked || 0) === 1,
      verify_auto: r.verify_auto == null ? null : Number(r.verify_auto) !== 0,
      pending_plan: !!r.pending_plan,
      verification_state: r.verification_state || '',
      clarification_count: devGaps.length + Number(r.unresolved_questions || 0),
      review_status: r.review_status || '',
      open_decision_count: Number(r.open_decision_count || 0),
      plan_review_id: r.plan_review_id || null,
      delivery_id: r.delivery_id || null,
      delivery_state: r.delivery_state || '',
      delivery_turn_id: r.delivery_turn_id || null,
      delivery_summary_state: r.delivery_summary_state || '',
      delivery_verified: Number(r.delivery_verified || 0) === 1,
      delivery_issue_count: Number(r.delivery_issue_count || 0),
      board_view: r.board_view,
      runtime_state: r.runtime_state || 'active',
      runtime_note: r.runtime_note || '',
      runtime_updated_at: r.runtime_updated_at || null,
      auto_review_session_id: r.auto_review_session_id || null,
      archived_at: r.archived_at ?? null,
      merged_into: r.merged_into ?? null,
      split_state: r.split_state ?? null,
      link_warn: r.link_warn ?? '',
      parent_id: r.parent_id ?? null,
      seq_no: r.seq_no == null ? null : Number(r.seq_no),
      no: seqLabel(r.seq_no),
      plan_start_at: r.plan_start_at ?? null,
      plan_end_at: r.plan_end_at ?? null,
      owner: r.owner ?? null,
      estimate_hours: normalizeHours(r.estimate_hours),
      actual_hours: normalizeHours(r.actual_hours),
      created_at: r.created_at,
      updated_at: r.updated_at,
      doing_at: r.doing_at,
      done_at: r.done_at
    };
    if (r.message_count !== undefined) t.message_count = Number(r.message_count || 0);
    if (r.agent_session_count !== undefined) t.agent_session_count = Number(r.agent_session_count || 0);
    if (r.agent_status !== undefined) t.agent_status = r.agent_status ?? null;
    return t;
  }

  function rowToMessage(r) {
    if (!r) return null;
    const stored = parseJson(r.attachments, null);
    const { source, ...attachments } = stored || {};
    return {
      id: r.id,
      role: r.role,
      text: r.text,
      patch: parseJson(r.patch, null),
      attachments: source ? normalizeAttachments(attachments) : stored,
      ...(source ? { source } : {}),
      at: r.at
    };
  }

  function rowToSession(r) {
    if (!r) return null;
    const s = {
      id: r.id,
      task_id: r.task_id,
      role: r.role,
      agent: r.agent,
      external_session_id: r.external_session_id ?? null,
      working_directory: r.working_directory,
      model: r.model ?? null,
      effort: r.effort || '',
      slot: r.slot || '',
      read_only: Number(r.read_only || 0) === 1,
      timeout_ms: r.timeout_ms == null ? null : Number(r.timeout_ms),
      status: r.status,
      context_seeded_at: r.context_seeded_at ?? null,
      context_version: Number(r.context_version || 0),
      created_at: r.created_at,
      updated_at: r.updated_at
    };
    if (r.last_turn_status !== undefined) {
      s.last_turn = r.last_turn_id ? {
        id: r.last_turn_id,
        status: r.last_turn_status,
        user_text: r.last_turn_user_text || '',
        result_text: r.last_turn_result_text || '',
        error: r.last_turn_error || '',
        summary: r.last_turn_summary || '',
        summary_state: r.last_turn_summary_state || 'off',
        summary_error: r.last_turn_summary_error || '',
        summary_at: r.last_turn_summary_at ?? null,
        started_at: r.last_turn_started_at ?? null,
        ended_at: r.last_turn_ended_at ?? null
      } : null;
    }
    if (r.turn_count !== undefined) s.turn_count = Number(r.turn_count || 0);
    return s;
  }

  function rowToTurn(r) {
    if (!r) return null;
    return {
      id: r.id,
      session_id: r.session_id,
      status: r.status,
      user_text: r.user_text,
      result_text: r.result_text || '',
      error: r.error || '',
      events_file: r.events_file ?? null,
      external_ref: r.external_ref ?? null,
      exit_code: r.exit_code == null ? null : Number(r.exit_code),
      summary: r.summary || '',
      summary_state: r.summary_state || 'off',
      summary_error: r.summary_error || '',
      summary_model: r.summary_model || '',
      summary_at: r.summary_at ?? null,
      started_at: r.started_at ?? null,
      ended_at: r.ended_at ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at
    };
  }

  const TASK_VIEW_SQL = `CASE
    WHEN t.merged_into IS NOT NULL THEN 'hidden'
    WHEN t.archived_at IS NOT NULL THEN 'archived'
    WHEN t.dev_ready = 0 THEN 'clarify'
    WHEN t.project = '${DEFAULT_PROJECT_NAME}' THEN 'inbox'
    ELSE 'board'
  END`;

  const TASK_SELECT = `
    SELECT t.*, ${TASK_VIEW_SQL} AS board_view,
           (SELECT COUNT(*) FROM messages m WHERE m.task_id = t.id) AS message_count,
           (SELECT state FROM verifications v WHERE v.task_id = t.id ORDER BY v.created_at DESC, v.rowid DESC LIMIT 1) AS verification_state,
           (SELECT json_array_length(v.findings, '$.questions') FROM verifications v WHERE v.task_id = t.id AND t.verify_blocked = 1
              ORDER BY v.created_at DESC, v.rowid DESC LIMIT 1) AS unresolved_questions,
           (SELECT status FROM review_cases r WHERE r.task_id = t.id ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) AS review_status,
           (SELECT COUNT(*) FROM decisions d WHERE d.task_id = t.id AND t.status <> 'done' AND d.status IN ${OPEN_DECISION_SQL}) AS open_decision_count,
           (SELECT a.id FROM artifacts a WHERE a.task_id = t.id AND a.kind = 'plan_review'
             ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1) AS plan_review_id,
           delivery.id AS delivery_id,
           json_extract(delivery.meta, '$.state') AS delivery_state,
           delivery.source_id AS delivery_turn_id,
           delivery_turn.summary_state AS delivery_summary_state,
           (json_extract(delivery.meta, '$.test_id') IS NOT NULL
             AND json_extract(delivery.meta, '$.review.verdict') = 'pass') AS delivery_verified,
           json_array_length(delivery.meta, '$.review.items') AS delivery_issue_count,
           (SELECT st.id FROM agent_sessions s JOIN session_turns st ON st.id = (
              SELECT x.id FROM session_turns x WHERE x.session_id = s.id ORDER BY x.created_at DESC, x.rowid DESC LIMIT 1)
             WHERE s.task_id = t.id AND s.role = 'plan' AND COALESCE(s.slot, '') <> 'plan_peer'
               AND st.status = 'completed' ORDER BY st.ended_at DESC, s.created_at, s.rowid LIMIT 1)
             <> COALESCE((SELECT json_extract(c.structured, '$.plan_turn_id') FROM task_context c
               WHERE c.task_id = t.id ORDER BY c.version DESC LIMIT 1), '') AS pending_plan,
           (SELECT COUNT(*) FROM agent_sessions s WHERE s.task_id = t.id) AS agent_session_count,
           (SELECT s.status FROM agent_sessions s WHERE s.task_id = t.id
             ORDER BY s.updated_at DESC LIMIT 1) AS agent_status
      FROM tasks t
      LEFT JOIN session_turns delivery_turn ON delivery_turn.id = (
        SELECT st.id FROM agent_sessions s JOIN session_turns st ON st.session_id = s.id
         WHERE s.task_id = t.id AND s.role = 'dev'
         ORDER BY st.created_at DESC, st.rowid DESC LIMIT 1)
      LEFT JOIN artifacts delivery ON delivery.id = (
        SELECT a.id FROM artifacts a WHERE a.task_id = t.id AND a.kind = 'delivery' AND a.source_id = delivery_turn.id
         ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1)`;

  // ---------- 关系与层级派生 ----------

  const LINK_STAT_SQL = `
    SELECT l.kind, l.from_id, l.to_id, t.status, t.archived_at, t.merged_into
      FROM links l LEFT JOIN tasks t ON t.id = l.to_id`;

  function linkStats(ids) {
    const stat = new Map();
    if (!ids.size) return stat;
    const hit = (id) => {
      if (!ids.has(id)) return null;
      let s = stat.get(id);
      if (!s) { s = { from: {}, to: {}, waiting: 0, blocking: 0 }; stat.set(id, s); }
      return s;
    };
    for (const r of conn().all(LINK_STAT_SQL)) {
      const fromSide = hit(r.from_id);
      const toSide = hit(r.to_id);
      if (fromSide) fromSide.from[r.kind] = (fromSide.from[r.kind] || 0) + 1;
      if (toSide) toSide.to[r.kind] = (toSide.to[r.kind] || 0) + 1;
      if (r.kind === 'depends_on' && prereqBlocks(r)) {
        if (fromSide) fromSide.waiting += 1;
        if (toSide) toSide.blocking += 1;
      }
    }
    return stat;
  }

  function childCount(id) {
    return Number(conn().get('SELECT COUNT(*) AS c FROM tasks WHERE parent_id = ?', [id])?.c || 0);
  }

  function parentMap() {
    const map = new Map();
    for (const r of conn().all("SELECT from_id, to_id FROM links WHERE kind = 'parent' ORDER BY created_at, rowid")) {
      if (!map.has(r.from_id)) map.set(r.from_id, r.to_id);
    }
    return map;
  }

  function childIndex() {
    const map = new Map();
    for (const r of conn().all(
      'SELECT id, parent_id, status, merged_into, archived_at FROM tasks WHERE parent_id IS NOT NULL ORDER BY created_at, rowid'
    )) {
      if (!map.has(r.parent_id)) map.set(r.parent_id, []);
      map.get(r.parent_id).push(r);
    }
    return map;
  }

  function childrenOf(taskId) {
    const id = String(taskId || '');
    if (!id) throw new Error('缺 taskId');
    return conn().all(
      `SELECT id, title, status, priority, project, category, archived_at, merged_into, created_at
         FROM tasks WHERE parent_id = ? ORDER BY created_at, rowid`, [id]
    ).map((r) => ({ ...r, archived_at: r.archived_at ?? null, merged_into: r.merged_into ?? null }));
  }

  function walkSubtree(taskId, idx, onNode) {
    const index = idx || childIndex();
    const seen = new Set([String(taskId || '')]);
    let level = index.get(String(taskId || '')) || [];
    let height = 0;
    while (level.length && height < MAX_DEPTH) {
      height += 1;
      const next = [];
      for (const c of level) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        if (onNode) onNode(c);
        for (const g of index.get(c.id) || []) next.push(g);
      }
      level = next;
    }
    return height;
  }

  function subtreeStats(taskId, idx) {
    const out = { total: 0, done: 0, doing: 0, todo: 0 };
    walkSubtree(taskId, idx, (c) => {
      out.total += 1;
      if (c.status === 'done') out.done += 1;
      else if (c.status === 'doing') out.doing += 1;
      else out.todo += 1;
    });
    return out;
  }

  function ancestorDepth(id, adj) {
    const map = adj || parentMap();
    const seen = new Set([String(id)]);
    let cur = String(id), d = 0;
    for (let hop = 0; hop <= MAX_DEPTH + 2; hop++) {
      const up = map.get(cur);
      if (!up || seen.has(up)) break;
      seen.add(up);
      cur = up;
      d += 1;
    }
    return d;
  }

  function deriveStatus(children) {
    if (!children.length) return null;
    if (children.every(childDone)) return 'done';
    if (children.some((c) => c.status === 'doing' && !c.merged_into)) return 'doing';
    return 'todo';
  }

  function applyLinkStat(t, s) {
    const e = s || { from: {}, to: {}, waiting: 0, blocking: 0 };
    t.has_merge = (e.from.merge_parent || 0) > 0;
    t.has_split = (e.from.split_of || 0) > 0;
    t.link_counts = Object.fromEntries(LINK_KINDS.map((k) => [k, (e.from[k] || 0) + (e.to[k] || 0)]));
    t.blocked = e.waiting > 0;
    t.waiting_count = e.waiting;
    t.blocking_count = e.blocking;
    return t;
  }

  function applyChildStat(t, idx) {
    const index = idx || childIndex();
    const direct = index.get(t.id) || [];
    t.child_count = direct.length;
    t.has_children = direct.length > 0;
    t.subtree = subtreeStats(t.id, index);
    return t;
  }

  function decorateLinks(tasks) {
    const stat = linkStats(new Set(tasks.map((t) => t.id)));
    const idx = childIndex();
    for (const t of tasks) {
      applyLinkStat(t, stat.get(t.id));
      applyChildStat(t, idx);
    }
    return tasks;
  }

  // ---------- 初始化 / 迁移 ----------

  function init(opts = {}) {
    const d = conn();
    let migration = null;
    try { migration = migrateFromJson(d, dataDir, opts); }
    catch (e) { migration = { migrated: false, reason: '迁移失败：' + e.message }; }
    ensureDefaultProject();
    ensureRolePrompts();
    return { dbFile, migration, revived: reviveStuckPending() };
  }

  function reviveStuckPending() {
    const d = conn();
    const cutoff = new Date(Date.now() - STUCK_PENDING_MS).toISOString();
    const rows = d.all("SELECT id FROM tasks WHERE classify_state = 'pending' AND updated_at < ?", [cutoff]);
    if (!rows.length) return 0;
    d.tx(() => {
      for (const r of rows) {
        d.run(
          "UPDATE tasks SET classify_state = 'failed', classify_reason = ? WHERE id = ? AND classify_state = 'pending'",
          ['上次判断被中断（进程退出），可以重新判断', r.id]
        );
      }
    });
    return rows.length;
  }

  // ---------- 项目 ----------

  function listProjects(opts = {}) {
    const rows = conn().all(
      `SELECT p.*, (SELECT COUNT(*) FROM tasks t
                      WHERE t.project_id = p.id
                        AND t.archived_at IS NULL
                        AND t.merged_into IS NULL
                        AND COALESCE(t.dev_ready, 1) = 1) AS taskCount
         FROM projects p
        ${opts.include_archived ? '' : 'WHERE p.archived_at IS NULL'}
        ORDER BY p.sort_order, p.created_at`
    );
    return rows.map((r) => ({ ...rowToProject(r), taskCount: Number(r.taskCount || 0) }));
  }

  function getProject(id) {
    return id ? rowToProject(conn().get('SELECT * FROM projects WHERE id = ?', [id])) : null;
  }

  function nextSortOrder() {
    return Number(conn().get('SELECT MAX(sort_order) AS m FROM projects')?.m || 0) + 1;
  }

  function addProject(name, opts = {}) {
    const d = conn();
    const n = String(name || '').trim();
    if (!n) throw new Error('项目名不能为空');
    if (d.get('SELECT id FROM projects WHERE name = ?', [n])) throw new Error('项目已存在: ' + n);
    const dirs = Array.isArray(opts.dirs) ? opts.dirs.map(normalizeDir).filter((x) => x.path) : [];
    const proj = {
      id: shortId('p_'),
      name: n,
      aliases: Array.isArray(opts.aliases) ? opts.aliases.map(String).filter(Boolean) : [],
      dirs,
      verify_enabled: 0,
      verify_model: null,
      verify_dirs: [],
      verify_authorized_at: null,
      test_command: normalizeTestCommand(opts.test_command),
      test_targets: normalizeTestTargets(opts.test_targets ?? [], dirs),
      sort_order: nextSortOrder(),
      created_at: nowIso(),
      updated_at: nowIso()
    };
    d.run(
      `INSERT INTO projects (id, name, aliases, dirs, sort_order, created_at, updated_at,
         verify_enabled, verify_model, verify_dirs, verify_authorized_at, test_command, test_targets)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [proj.id, proj.name, JSON.stringify(proj.aliases), JSON.stringify(proj.dirs),
        proj.sort_order, proj.created_at, proj.updated_at,
        0, null, '[]', null, proj.test_command, JSON.stringify(proj.test_targets)]
    );
    const extra = {};
    for (const k of ['default_agent', 'default_model', 'test_command', 'verify_enabled', 'verify_model', 'verify_dirs']) {
      if (opts[k] !== undefined) extra[k] = opts[k];
    }
    return Object.keys(extra).length ? updateProject(proj.id, extra) : proj;
  }

  function updateProject(id, fields = {}) {
    const d = conn();
    const cur = getProject(id);
    if (!cur) throw new Error('项目不存在: ' + id);
    const next = { ...cur };

    if (fields.name !== undefined) {
      const n = String(fields.name).trim();
      if (!n) throw new Error('项目名不能为空');
      if (d.get('SELECT id FROM projects WHERE name = ? AND id <> ?', [n, id])) throw new Error('项目名重复: ' + n);
      next.name = n;
    }
    if (fields.aliases !== undefined) next.aliases = (fields.aliases || []).map(String).filter(Boolean);
    if (fields.dirs !== undefined) next.dirs = (fields.dirs || []).map(normalizeDir).filter((x) => x.path);
    if (fields.default_agent !== undefined) {
      const a = fields.default_agent === null || fields.default_agent === '' ? null : String(fields.default_agent).trim();
      if (a !== null && !AGENT_TYPES.includes(a)) throw new Error('非法默认 Agent: ' + a);
      next.default_agent = a;
    }
    if (fields.default_model !== undefined) {
      next.default_model = (fields.default_model === null ? '' : String(fields.default_model).trim()) || null;
    }
    if (fields.test_command !== undefined) next.test_command = normalizeTestCommand(fields.test_command);
    if (fields.test_targets !== undefined || fields.dirs !== undefined) {
      next.test_targets = normalizeTestTargets(fields.test_targets !== undefined ? fields.test_targets : next.test_targets, next.dirs);
    }

    const authSnapshot = (p) => JSON.stringify({
      enabled: !!p.verify_enabled, model: p.verify_model || '',
      dirs: p.verify_dirs || [], projectDirs: (p.dirs || []).map((x) => x.path)
    });
    const authBefore = authSnapshot(cur);
    if (fields.verify_enabled !== undefined) next.verify_enabled = !!fields.verify_enabled;
    if (fields.verify_model !== undefined) {
      next.verify_model = (fields.verify_model === null ? '' : String(fields.verify_model).trim()) || null;
    }
    if (fields.verify_dirs !== undefined) {
      const wanted = (fields.verify_dirs || []).map(String).map((x) => x.trim()).filter(Boolean);
      const allowed = new Set((next.dirs || []).map((x) => x.path));
      const bad = wanted.filter((p) => !allowed.has(p));
      if (bad.length) throw new Error('查证目录必须是项目源目录的子集: ' + bad.join('、'));
      next.verify_dirs = wanted;
    }
    if (next.verify_enabled) {
      const allowed = new Set((next.dirs || []).map((x) => x.path).filter(Boolean));
      const base = next.verify_dirs?.length ? next.verify_dirs : [...allowed];
      next.verify_dirs = base.filter((p) => allowed.has(p));
      if (!next.verify_dirs.length) throw new Error('开启查证至少需要一个项目源目录');
      if (authSnapshot(next) !== authBefore || !next.verify_authorized_at) next.verify_authorized_at = nowIso();
    } else if (fields.verify_enabled === false) {
      next.verify_authorized_at = null;
    }
    if (fields.archived_at !== undefined) {
      if (fields.archived_at === null) {
        next.archived_at = null;
      } else {
        if (cur.name === DEFAULT_PROJECT_NAME) throw new Error('「默认」不能归档');
        const active = Number(d.get(
          'SELECT COUNT(*) AS c FROM tasks WHERE project_id = ? AND archived_at IS NULL AND merged_into IS NULL', [id]
        )?.c || 0);
        if (active > 0) throw new Error('还有 ' + active + ' 条任务没移走，不能归档项目');
        next.archived_at = String(fields.archived_at);
      }
    }
    next.updated_at = nowIso();

    d.tx(() => {
      d.run(
        `UPDATE projects
            SET name = ?, aliases = ?, dirs = ?, default_agent = ?, default_model = ?,
                archived_at = ?, verify_enabled = ?, verify_model = ?, verify_dirs = ?,
                verify_authorized_at = ?, test_command = ?, test_targets = ?, updated_at = ?
          WHERE id = ?`,
        [next.name, JSON.stringify(next.aliases), JSON.stringify(next.dirs),
          next.default_agent ?? null, next.default_model ?? null, next.archived_at ?? null,
          next.verify_enabled ? 1 : 0, next.verify_model ?? null,
          JSON.stringify(next.verify_dirs || []), next.verify_authorized_at ?? null,
          next.test_command, JSON.stringify(next.test_targets), next.updated_at, id]
      );
      if (next.name !== cur.name) d.run('UPDATE tasks SET project = ? WHERE project_id = ?', [next.name, id]);
    });
    return getProject(id);
  }

  function deleteProject(id) {
    const d = conn();
    const cur = getProject(id);
    if (!cur) throw new Error('项目不存在: ' + id);
    if (cur.name === DEFAULT_PROJECT_NAME) throw new Error('「默认」是未分配收件筐，不能删除');
    if (Number(d.get('SELECT COUNT(*) AS c FROM projects')?.c || 0) <= 1) throw new Error('至少要保留一个项目');

    const fallback = d.get('SELECT * FROM projects WHERE name = ? AND id <> ?', [DEFAULT_PROJECT_NAME, id])
      || d.get('SELECT * FROM projects WHERE id <> ? ORDER BY sort_order, created_at LIMIT 1', [id]);
    if (!fallback) throw new Error('至少要保留一个项目');

    const groups = d.all("SELECT chat_id FROM feishu_bindings WHERE role = 'project' AND project_id = ?", [id]);
    d.tx(() => {
      d.run('UPDATE tasks SET project_id = ?, project = ? WHERE project_id = ?', [fallback.id, fallback.name, id]);
      d.run('DELETE FROM projects WHERE id = ?', [id]);
    });
    for (const { chat_id } of groups) {
      emitFeishuAccessChanged(chat_id);
      try { clearFeishuRepo(chat_id); }
      catch (e) { console.warn('[task-inbox] 飞书源码镜像清理失败：' + e.message); }
    }
    return { removed: cur, movedTo: fallback.name };
  }

  function reorderProjects(ids) {
    const d = conn();
    const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
    const liveRows = d.all('SELECT id, name FROM projects WHERE archived_at IS NULL ORDER BY sort_order, created_at');
    const known = new Map(liveRows.map((r) => [r.id, r.name]));
    const ordered = [];
    for (const id of list) {
      const name = known.get(id);
      if (name === undefined) throw new Error('项目不存在: ' + id);
      if (name !== DEFAULT_PROJECT_NAME && !ordered.includes(id)) ordered.push(id);
    }
    const rest = liveRows.filter((r) => r.name !== DEFAULT_PROJECT_NAME && !ordered.includes(r.id)).map((r) => r.id);

    d.tx(() => {
      const now = nowIso();
      d.run('UPDATE projects SET sort_order = 0 WHERE name = ?', [DEFAULT_PROJECT_NAME]);
      [...ordered, ...rest].forEach((id, i) => {
        d.run('UPDATE projects SET sort_order = ?, updated_at = ? WHERE id = ?', [i + 1, now, id]);
      });
    });
    return listProjects();
  }

  function findProject(key, opts = {}) {
    if (!key) return null;
    const d = conn();
    const k = String(key);
    const live = opts.include_archived ? '' : ' AND archived_at IS NULL';
    const hit = d.get('SELECT * FROM projects WHERE id = ?' + live, [k])
      || d.get('SELECT * FROM projects WHERE name = ?' + live, [k])
      || d.get(
        'SELECT p.* FROM projects p, json_each(p.aliases) WHERE json_each.value = ?'
        + (opts.include_archived ? '' : ' AND p.archived_at IS NULL') + ' LIMIT 1',
        [k]
      );
    return rowToProject(hit);
  }

  function ensureProject(name, projectId) {
    const d = conn();
    const check = (row) => {
      if (row.archived_at) throw new Error('项目已归档，先恢复或换一个项目');
      return rowToProject(row);
    };
    if (projectId) {
      const hit = d.get('SELECT * FROM projects WHERE id = ?', [projectId]);
      if (hit) return check(hit);
    }
    const n = String(name || DEFAULT_PROJECT_NAME).trim() || DEFAULT_PROJECT_NAME;
    const byName = d.get('SELECT * FROM projects WHERE name = ?', [n]);
    if (byName) return check(byName);

    const proj = {
      id: shortId('p_'),
      name: n,
      aliases: [],
      dirs: [],
      sort_order: n === DEFAULT_PROJECT_NAME ? 0 : nextSortOrder(),
      created_at: nowIso(),
      updated_at: nowIso()
    };
    d.run(
      'INSERT INTO projects (id, name, aliases, dirs, sort_order, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
      [proj.id, proj.name, '[]', '[]', proj.sort_order, proj.created_at, proj.updated_at]
    );
    return proj;
  }

  // ---------- 任务 ----------

  function makeTask(input = {}) {
    const title = String(input.title || '').trim();
    if (!title) throw new Error('title 不能为空');
    const now = nowIso();
    const devGaps = normalizeGaps(input.dev_gaps);
    return {
      id: shortId('t_'),
      title,
      kind: normalizeKind(input.kind),
      payload: {
        text: input.text ?? null,
        images: Array.isArray(input.images) ? input.images : [],
        files: Array.isArray(input.files) ? input.files : [],
        urls: Array.isArray(input.urls) ? input.urls : [],
        path: input.path ?? null,
        ...(input.feishuSource ? { source: input.feishuSource } : {})
      },
      project: String(input.project || DEFAULT_PROJECT_NAME),
      project_id: input.project_id || null,
      category: String(input.category || ''),
      status: STATUSES.includes(input.status) ? input.status : 'todo',
      priority: PRIORITIES.includes(input.priority) ? input.priority : 'p3',
      note: input.note ?? '',
      source: String(input.source || 'chat'),
      brief: '',
      brief_at: null,
      classify_state: input.classify_state || 'off',
      classify_reason: '',
      classify_model: '',
      claimed_by: null,
      needs_project: !!input.needs_project,
      dev_ready: input.dev_ready === undefined ? true : !!input.dev_ready,
      dev_gaps: devGaps,
      gap_options: normalizeGapOptions(input.gap_options, devGaps),
      autopilot: input.autopilot ?? null,
      archived_at: null,
      merged_into: null,
      split_state: null,
      seq_no: null,
      owner: normalizeOwner(input.owner),
      estimate_hours: normalizeHours(input.estimate_hours),
      actual_hours: normalizeHours(input.actual_hours),
      plan_start_at: normalizeDate(input.plan_start_at, '计划开始'),
      plan_end_at: normalizeDate(input.plan_end_at, '计划结束'),
      created_at: now,
      updated_at: now,
      doing_at: null,
      done_at: null
    };
  }

  function add(input = {}) {
    const d = conn();
    const t = makeTask(input);
    const auto = autopilotValue(t.autopilot);
    const proj = ensureProject(t.project, t.project_id);
    t.project_id = proj.id;
    t.project = proj.name;

    const seq = Number(d.get('SELECT MAX(seq_no) AS m FROM tasks')?.m || 0);
    t.seq_no = Number.isFinite(seq) && seq > 0 ? seq + 1 : 1;

    d.run(
      `INSERT INTO tasks
         (id, title, kind, payload, project, project_id, category, status, priority, note, source,
          brief, brief_at, classify_state, classify_reason, classify_model, claimed_by, needs_project,
          dev_ready, dev_gaps, gap_options, autopilot, archived_at, seq_no, owner, estimate_hours, actual_hours,
          plan_start_at, plan_end_at, created_at, updated_at, doing_at, done_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        t.id, t.title, t.kind, JSON.stringify(t.payload), t.project, t.project_id,
        t.category, t.status, t.priority, t.note, t.source,
        t.brief, t.brief_at, t.classify_state, t.classify_reason, t.classify_model, t.claimed_by,
        t.needs_project ? 1 : 0, t.dev_ready ? 1 : 0, JSON.stringify(t.dev_gaps), JSON.stringify(t.gap_options),
        auto, t.archived_at, t.seq_no, t.owner, t.estimate_hours, t.actual_hours,
        t.plan_start_at, t.plan_end_at, t.created_at, t.updated_at, t.doing_at, t.done_at
      ]
    );
    return { ...t, no: seqLabel(t.seq_no), message_count: 0 };
  }

  function getTask(id) {
    if (!id) return null;
    const t = rowToTask(conn().get(TASK_SELECT + ' WHERE t.id = ?', [id]));
    if (!t) return null;
    applyLinkStat(t, linkStats(new Set([t.id])).get(t.id));
    return applyChildStat(t);
  }

  function requireTask(id) {
    const t = getTask(id);
    if (!t) throw new Error('任务不存在: ' + id);
    return t;
  }

  function applyStatus(t, status, opts = {}) {
    if (!STATUSES.includes(status)) throw new Error('非法状态: ' + status);
    if (t.status === status) return { changed: false };
    if (!opts.skipBlock && (status === 'doing' || status === 'done')) {
      const b = blockedBy(t.id);
      if (b.blocked) {
        throw new Error('还有 ' + b.waiting.length + ' 条前置没做完：'
          + b.waiting.map((x) => '「' + x.title + '」').join('、'));
      }
    }
    const now = nowIso();
    const next = { status };
    if (status === 'doing' && !t.doing_at) next.doing_at = now;
    if (status === 'done') {
      next.done_at = now;
      if (!t.doing_at) next.doing_at = now;
    }
    if (status === 'todo') { next.doing_at = null; next.done_at = null; }
    return { changed: true, fields: next };
  }

  function recomputeStatus(taskId) {
    const d = conn();
    const adj = parentMap();
    const idx = childIndex();
    const now = nowIso();
    const updated = [];
    const seen = new Set();
    let cur = String(taskId || '');

    for (let hop = 0; hop <= MAX_DEPTH + 2 && cur; hop++) {
      if (seen.has(cur)) break;
      seen.add(cur);
      let want = deriveStatus(idx.get(cur) || []);
      if (want) {
        const row = d.get('SELECT id, status, doing_at, done_at, archived_at FROM tasks WHERE id = ?', [cur]);
        if (want === 'done' && row?.status !== 'done' && reviewBlocksCompletion(cur)) want = 'doing';
        if (row && !row.archived_at && row.status !== want) {
          const sets = ['status = ?', 'updated_at = ?'];
          const args = [want, now];
          if (want === 'done') {
            sets.push('done_at = ?'); args.push(now);
            if (!row.doing_at) { sets.push('doing_at = ?'); args.push(now); }
          } else if (want === 'doing') {
            if (!row.doing_at) { sets.push('doing_at = ?'); args.push(now); }
          } else {
            sets.push('doing_at = NULL', 'done_at = NULL');
          }
          d.run('UPDATE tasks SET ' + sets.join(', ') + ' WHERE id = ?', [...args, cur]);
          if (want === 'done') cancelOpenDecisions(cur, '全部子项已完成，父任务随之结案');
          else if (row.status === 'done') cancelOpenDecisions(cur, '父任务重开，之前的决定已失效');
          updated.push({ id: cur, from: row.status, to: want });
          for (const list of idx.values()) {
            for (const c of list) if (c.id === cur) c.status = want;
          }
        }
      }
      cur = adj.get(cur);
    }
    return updated;
  }

  const PATCHABLE = [
    'title', 'kind', 'project', 'project_id', 'category', 'priority', 'note', 'claimed_by',
    'classify_state', 'classify_reason', 'classify_model', 'dev_ready_source', 'dev_ready_at',
    'auto_review_session_id'
  ];

  const NORMALIZED_PATCH_FIELDS = {
    estimate_hours: (v) => normalizeHours(v),
    actual_hours: (v) => normalizeHours(v),
    owner: (v) => normalizeOwner(v),
    plan_start_at: (v) => normalizeDate(v, '计划开始'),
    plan_end_at: (v) => normalizeDate(v, '计划结束'),
    needs_project: (v) => (v ? 1 : 0),
    verify_blocked: (v) => (v ? 1 : 0),
    autopilot: (v) => autopilotValue(v),
    archived_at: (v) => (v === null ? null : String(v)),
    link_warn: (v) => String(v ?? '').slice(0, 500)
  };

  function patch(id, fields = {}, opts = {}) {
    const d = conn();
    const t = requireTask(id);
    const sets = [];
    const args = [];
    const set = (col, val) => { sets.push(col + ' = ?'); args.push(val); };
    let nextProject = t.project;
    let nextProjectId = t.project_id;

    if (t.merged_into) {
      const others = Object.keys(fields)
        .filter((k) => fields[k] !== undefined && k !== 'merged_into' && k !== 'link_warn');
      if (others.length) {
        const into = getTask(t.merged_into);
        throw new Error('这条已被合并进「' + (into?.title || t.merged_into) + '」，是历史记录，不能改');
      }
    }

    for (const k of PATCHABLE) {
      if (fields[k] === undefined) continue;
      set(k, fields[k]);
      if (k === 'project') nextProject = fields[k];
      if (k === 'project_id') nextProjectId = fields[k];
    }
    if (fields.project !== undefined && fields.project_id === undefined) nextProjectId = null;

    for (const [k, normalize] of Object.entries(NORMALIZED_PATCH_FIELDS)) {
      if (fields[k] !== undefined) set(k, normalize(fields[k]));
    }

    if (fields.dev_ready !== undefined) {
      set('dev_ready', fields.dev_ready ? 1 : 0);
      if (fields.dev_ready_source === undefined) {
        set('dev_ready_source', 'user');
        set('dev_ready_at', nowIso());
      }
    }
    if (fields.verify_auto !== undefined) {
      if (fields.verify_auto !== null && typeof fields.verify_auto !== 'boolean') {
        throw new Error('自动查证只接受开启、关闭或按分类判断');
      }
      set('verify_auto', fields.verify_auto === null ? null : Number(fields.verify_auto));
    }
    if (fields.gap_options !== undefined || fields.dev_gaps !== undefined || fields.dev_ready === true) {
      const gaps = fields.dev_gaps === undefined ? (fields.dev_ready ? [] : t.dev_gaps) : normalizeGaps(fields.dev_gaps);
      set('gap_options', JSON.stringify(normalizeGapOptions(fields.gap_options ?? t.gap_options, gaps)));
    }
    if (fields.dev_gaps !== undefined) set('dev_gaps', JSON.stringify(normalizeGaps(fields.dev_gaps)));
    if (fields.dev_ready && fields.dev_gaps === undefined) set('dev_gaps', '[]');

    if (fields.merged_into !== undefined) {
      const target = fields.merged_into === null ? null : String(fields.merged_into);
      if (target !== null) {
        if (target === id) throw new Error('不能合并到自己身上');
        if (!getTask(target)) throw new Error('要合并进的卡片不存在: ' + target);
      }
      set('merged_into', target);
    }

    if (fields.payload && typeof fields.payload === 'object') {
      set('payload', JSON.stringify({ ...t.payload, ...fields.payload }));
    }

    let statusChanged = false;
    const reviewOverrideNote = typeof fields.completion_override_note === 'string'
      ? fields.completion_override_note.trim().slice(0, 4000) : '';
    if (fields.status !== undefined) {
      const finishParent = fields.status === 'done' && deriveStatus(childrenOf(id)) === 'done'
        && (opts.approvedReviewId || reviewBlocksCompletion(id));
      if (t.has_children && !opts.skipParentStatus && !finishParent) {
        throw new Error('这张卡有 ' + t.child_count + ' 个子项，状态由子项决定');
      }
      const r = applyStatus(t, fields.status, opts);
      if (r.changed) {
        statusChanged = true;
        for (const [k, v] of Object.entries(r.fields)) set(k, v);
      }
    }

    if (nextProject !== t.project || nextProjectId !== t.project_id) {
      const proj = ensureProject(nextProject, nextProjectId);
      if (proj) { set('project', proj.name); set('project_id', proj.id); }
    }

    set('updated_at', nowIso());
    args.push(id);

    d.tx(() => {
      if (statusChanged && fields.status === 'done' && !opts.approvedReviewId && reviewBlocksCompletion(id)) {
        if (!reviewOverrideNote) {
          throw Object.assign(new Error('任务仍需验收。请完成审理，或说明原因后人工结案。'), { code: 'EREVIEW' });
        }
        waiveReviewForCompletion(id, reviewOverrideNote);
      }
      d.run('UPDATE tasks SET ' + sets.join(', ') + ' WHERE id = ?', args);
      if (fields.status === 'done') cancelOpenDecisions(id, '任务已完成，未决事项随结案取消');
      else if (statusChanged && t.status === 'done') cancelOpenDecisions(id, '任务重开，之前的决定已失效');
      if (statusChanged) {
        const up = parentMap().get(id);
        if (up) recomputeStatus(up);
      }
    });
    return getTask(id);
  }

  const move = (id, status, completionOverrideNote) => patch(id, { status, completion_override_note: completionOverrideNote });

  // ---------- 卡片关系（links） ----------

  const rowToLink = (r) => (r ? {
    id: r.id, kind: r.kind, from_id: r.from_id, to_id: r.to_id, note: r.note || '', created_at: r.created_at
  } : null);

  function taskBrief(id) {
    const r = conn().get(
      'SELECT id, title, status, project, priority, category, archived_at, merged_into FROM tasks WHERE id = ?', [id]
    );
    return r ? { ...r, archived_at: r.archived_at ?? null, merged_into: r.merged_into ?? null } : null;
  }

  function edgeMap(kind) {
    const map = new Map();
    for (const r of conn().all('SELECT from_id, to_id FROM links WHERE kind = ? ORDER BY created_at, rowid', [kind])) {
      if (!map.has(r.from_id)) map.set(r.from_id, []);
      map.get(r.from_id).push(r.to_id);
    }
    return map;
  }

  function reachable(kind, start, target) {
    const adj = edgeMap(kind);
    const seen = new Set();
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === target) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of adj.get(cur) || []) stack.push(next);
    }
    return false;
  }

  const ACYCLIC = {
    merge_parent: (from, to) => '合并关系会成环：' + from + ' 已经在 ' + to + ' 的合并链上',
    depends_on: (from, to) => '依赖关系会成环：「' + (getTask(to)?.title || to)
      + '」已经（间接）在等「' + (getTask(from)?.title || from) + '」了，两条会永远卡住',
    parent: (from, to) => '层级会成环：「' + (getTask(to)?.title || to)
      + '」已经在「' + (getTask(from)?.title || from) + '」下面了，不能反过来再挂一次'
  };

  function syncParentId(taskId) {
    const id = String(taskId || '');
    if (!id) return null;
    const d = conn();
    const r = d.get(
      "SELECT to_id FROM links WHERE kind = 'parent' AND from_id = ? ORDER BY created_at, rowid LIMIT 1", [id]
    );
    const next = r ? r.to_id : null;
    d.run('UPDATE tasks SET parent_id = ? WHERE id = ?', [next, id]);
    return next;
  }

  function linkTasks(fromId, toId, kind, note, opts = {}) {
    const d = conn();
    if (!LINK_KINDS.includes(kind)) throw new Error('未知关系类型: ' + kind);
    const from = String(fromId || '');
    const to = String(toId || '');
    if (!from || !to) throw new Error('两端都要给');
    if (from === to) throw new Error('不能自己连自己');
    if (!getTask(from)) throw new Error('任务不存在: ' + from);
    if (!getTask(to)) throw new Error('任务不存在: ' + to);

    const exist = d.get('SELECT * FROM links WHERE kind = ? AND from_id = ? AND to_id = ?', [kind, from, to]);
    if (exist) return rowToLink(exist);
    if (ACYCLIC[kind] && reachable(kind, to, from)) throw new Error(ACYCLIC[kind](from, to));

    let oldParent = null;
    if (kind === 'parent') {
      const depth = ancestorDepth(to) + 2 + walkSubtree(from);
      if (depth > MAX_DEPTH) {
        throw new Error('层级最多 ' + MAX_DEPTH + ' 层，这条挂上去就是 ' + depth
          + ' 层 —— 超过 ' + MAX_DEPTH + ' 层就该拆项目，不是加深层级');
      }
      const cur = d.get(
        "SELECT id, to_id FROM links WHERE kind = 'parent' AND from_id = ? ORDER BY created_at, rowid LIMIT 1", [from]
      );
      if (cur && cur.to_id !== to) {
        d.run('DELETE FROM links WHERE id = ?', [cur.id]);
        oldParent = cur.to_id;
      }
    }

    const row = {
      id: shortId('l_'), kind, from_id: from, to_id: to,
      note: String(note || '').slice(0, 500), created_at: nowIso()
    };
    d.tx(() => {
      d.run('INSERT INTO links (id, kind, from_id, to_id, note, created_at) VALUES (?,?,?,?,?,?)',
        [row.id, row.kind, row.from_id, row.to_id, row.note, row.created_at]);
      if (opts.touch !== false) {
        d.run('UPDATE tasks SET updated_at = ? WHERE id IN (?, ?)', [nowIso(), from, to]);
      }
      if (kind === 'parent') {
        syncParentId(from);
        recomputeStatus(to);
        if (oldParent) recomputeStatus(oldParent);
      }
    });
    return row;
  }

  function removeLinkTx(kind, fromId, toId, deleteFn) {
    let removed = 0;
    conn().tx(() => {
      removed = Number(deleteFn().changes || 0);
      if (removed && kind === 'parent') {
        syncParentId(fromId);
        recomputeStatus(toId);
      }
    });
    return { removed };
  }

  function unlinkTasks(fromId, toId, kind) {
    if (!LINK_KINDS.includes(kind)) throw new Error('未知关系类型: ' + kind);
    const from = String(fromId || ''), to = String(toId || '');
    return removeLinkTx(kind, from, to, () =>
      conn().run('DELETE FROM links WHERE kind = ? AND from_id = ? AND to_id = ?', [kind, from, to]));
  }

  function deleteLink(id) {
    const row = conn().get('SELECT * FROM links WHERE id = ?', [String(id || '')]);
    if (!row) throw new Error('关系不存在: ' + id);
    return removeLinkTx(row.kind, row.from_id, row.to_id, () =>
      conn().run('DELETE FROM links WHERE id = ?', [row.id]));
  }

  function listLinks(taskId) {
    const id = String(taskId || '');
    if (!id) throw new Error('缺 taskId');
    const rows = conn().all('SELECT * FROM links WHERE from_id = ? OR to_id = ? ORDER BY created_at, rowid', [id, id]);
    const cache = new Map();
    const brief = (tid) => (cache.has(tid) ? cache.get(tid) : (cache.set(tid, taskBrief(tid)), cache.get(tid)));
    const asFrom = [], asTo = [];
    for (const r of rows) {
      const one = { ...rowToLink(r), from: brief(r.from_id), to: brief(r.to_id) };
      (r.from_id === id ? asFrom : asTo).push(one);
    }
    return { asFrom, asTo };
  }

  function linksOf(taskId, kind) {
    return conn().all('SELECT * FROM links WHERE from_id = ? AND kind = ? ORDER BY created_at, rowid',
      [String(taskId || ''), kind]).map(rowToLink);
  }

  function blockedBy(taskId) {
    const id = String(taskId || '');
    if (!getTask(id)) throw new Error('任务不存在: ' + id);
    const waiting = conn().all(
      `SELECT l.to_id AS id, t.title, t.status, t.project, t.archived_at, t.merged_into
         FROM links l JOIN tasks t ON t.id = l.to_id
        WHERE l.kind = 'depends_on' AND l.from_id = ?
        ORDER BY l.created_at, l.rowid`, [id]
    ).filter(prereqBlocks).map(({ id: tid, title, status, project }) => ({ id: tid, title, status, project }));
    return { blocked: waiting.length > 0, waiting };
  }

  function warnDependents(taskId, title, reason) {
    const d = conn();
    const line = '原来的前置「' + title + '」被' + reason + '了，重新确认依赖';
    const rows = d.all("SELECT from_id FROM links WHERE kind = 'depends_on' AND to_id = ?", [taskId]);
    const now = nowIso();
    for (const r of rows) {
      const cur = String(d.get('SELECT link_warn FROM tasks WHERE id = ?', [r.from_id])?.link_warn || '').trim();
      const next = (cur ? cur + '\n' + line : line).slice(-500);
      d.run('UPDATE tasks SET link_warn = ?, updated_at = ? WHERE id = ?', [next, now, r.from_id]);
    }
    return rows.length;
  }

  function mergeTasks(targetIds, opts = {}) {
    const d = conn();
    const ids = [...new Set((Array.isArray(targetIds) ? targetIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (ids.length < 2) throw new Error('合并至少要 2 张卡（现在 ' + ids.length + ' 张）');
    const olds = ids.map((id) => requireTask(id));
    for (const t of olds) {
      if (t.merged_into) throw new Error('「' + t.title + '」已经被合并过了，不能重复合并');
    }

    const title = String(opts.title || '').trim() || olds.map((t) => t.title).join(' / ').slice(0, 200);
    const text = opts.text !== undefined ? opts.text : olds.map((t) => {
      const body = String(t.payload?.text || '').trim();
      return body ? '【' + t.title + '】\n' + body : '【' + t.title + '】';
    }).join('\n\n');
    const head = olds[0];

    return d.tx(() => {
      const created = add({
        title, text,
        project: opts.project ?? head.project,
        project_id: opts.project ? null : head.project_id,
        category: opts.category ?? head.category,
        priority: PRIORITIES.includes(opts.priority) ? opts.priority : head.priority,
        kind: head.kind,
        source: 'merge',
        dev_ready: true
      });
      const now = nowIso();
      const parents = new Set();
      for (const t of olds) {
        warnDependents(t.id, t.title, '合并');
        d.run('UPDATE tasks SET merged_into = ?, updated_at = ? WHERE id = ?', [created.id, now, t.id]);
        linkTasks(created.id, t.id, 'merge_parent', '', { touch: false });
        if (t.parent_id) parents.add(t.parent_id);
      }
      for (const p of parents) recomputeStatus(p);
      d.run('UPDATE tasks SET updated_at = ? WHERE id = ?', [now, created.id]);
      return getTask(created.id);
    });
  }

  function revertMerge(newId) {
    const d = conn();
    const id = String(newId || '');
    requireTask(id);
    const edges = linksOf(id, 'merge_parent');
    if (!edges.length) throw new Error('这张卡没有合并记录，无法撤销');

    return d.tx(() => {
      const now = nowIso();
      const restored = [];
      const parents = new Set();
      for (const e of edges) {
        d.run('DELETE FROM links WHERE id = ?', [e.id]);
        d.run('UPDATE tasks SET merged_into = NULL, updated_at = ? WHERE id = ? AND merged_into = ?', [now, e.to_id, id]);
        const back = getTask(e.to_id);
        if (back) {
          restored.push(back.id);
          if (back.parent_id) parents.add(back.parent_id);
        }
      }
      d.run('UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL', [now, now, id]);
      for (const p of parents) recomputeStatus(p);
      return { task: getTask(id), restored };
    });
  }

  function splitTask(sourceId, parts, opts = {}) {
    const d = conn();
    const source = requireTask(sourceId);
    if (source.merged_into) throw new Error('这条已被合并进别的卡，是历史记录，不能再拆');
    const list = (Array.isArray(parts) ? parts : [])
      .map((p) => (typeof p === 'string' ? { title: p } : p))
      .filter((p) => p && String(p.title || '').trim());
    if (!list.length) throw new Error('拆分至少要有 1 条（每行一条）');

    return d.tx(() => {
      const children = list.map((p) => {
        const child = add({
          title: String(p.title).trim(),
          text: p.text ?? null,
          kind: 'text',
          project: p.project ?? source.project,
          project_id: p.project ? null : source.project_id,
          category: p.category ?? source.category,
          priority: PRIORITIES.includes(p.priority) ? p.priority : source.priority,
          source: 'split',
          dev_ready: true
        });
        linkTasks(source.id, child.id, 'split_of', '', { touch: false });
        return child;
      });

      const line = '已拆分为 ' + children.length + ' 条：' + children.map((c) => '「' + c.title + '」').join('、');
      const note = String(source.note || '').trim();
      d.run('UPDATE tasks SET note = ?, updated_at = ? WHERE id = ?',
        [note ? note + '\n' + line : line, nowIso(), source.id]);

      const done = applyStatus(source, 'done', { skipBlock: true });
      if (done.changed) {
        const sets = Object.keys(done.fields).map((k) => k + ' = ?');
        d.run('UPDATE tasks SET ' + sets.join(', ') + ' WHERE id = ?', [...Object.values(done.fields), source.id]);
      }
      cancelOpenDecisions(source.id, '原任务已拆分并结案，未决决策随结案自动取消');
      if (opts.note) d.run('UPDATE tasks SET note = note || ? WHERE id = ?', ['\n' + String(opts.note), source.id]);

      const up = parentMap().get(source.id);
      if (up) recomputeStatus(up);
      return { source: getTask(source.id), children: children.map((c) => getTask(c.id)) };
    });
  }

  function attachmentNames(list, dir) {
    return (Array.isArray(list) ? list : [])
      .map((item) => resolveAttachment(item, dir))
      .filter(Boolean)
      .map((file) => path.basename(file));
  }

  function openTurnsForTask(taskId) {
    return conn().all(
      `SELECT t.* FROM session_turns t
         JOIN agent_sessions s ON s.id = t.session_id
        WHERE s.task_id = ? AND t.status IN ('queued', 'running')`, [taskId]
    ).map(rowToTurn);
  }

  function removeEventFiles(files) {
    const sessionsDir = path.join(dataDir, 'sessions');
    let removed = 0;
    for (const rel of files) {
      const full = path.resolve(dataDir, rel);
      if (full !== sessionsDir && !full.startsWith(sessionsDir + path.sep)) {
        console.warn('[task-inbox] 事件文件路径不在 sessions/ 下，跳过 ' + rel);
        continue;
      }
      try { fs.unlinkSync(full); removed++; }
      catch (e) { if (e.code !== 'ENOENT') console.warn('[task-inbox] 事件文件没删掉 ' + rel + '：' + e.message); }
    }
    return removed;
  }

  function removeDataFile(rel) {
    if (!rel) return 0;
    let abs;
    try { abs = artifactAbs(rel); } catch { return 0; }
    try { fs.unlinkSync(abs); }
    catch (e) { if (e.code !== 'ENOENT') console.warn('[task-inbox] 证据文件没删掉 ' + rel + '：' + e.message); }
    let dir = path.dirname(abs);
    const root = path.resolve(dataDir);
    while (dir.startsWith(root + path.sep)) {
      try { if (fs.readdirSync(dir).length) break; fs.rmdirSync(dir); } catch { break; }
      dir = path.dirname(dir);
    }
    return 1;
  }

  function remove(id) {
    const d = conn();
    const t = requireTask(id);
    if (openTurnsForTask(id).length) throw new Error('还有 Agent 正在执行，先停止再删除');

    const imgSet = new Set(attachmentNames(t.payload?.images, imagesDir));
    const fileSet = new Set(attachmentNames(t.payload?.files, filesDir));
    for (const m of listMessages(id)) {
      for (const n of attachmentNames(m.attachments?.images, imagesDir)) imgSet.add(n);
      for (const n of attachmentNames(m.attachments?.files, filesDir)) fileSet.add(n);
    }
    const turnFiles = d.all(
      `SELECT t.events_file FROM session_turns t
         JOIN agent_sessions s ON s.id = t.session_id
        WHERE s.task_id = ? AND t.events_file IS NOT NULL`, [id]
    ).map((r) => r.events_file).filter(Boolean);
    const artifactPaths = d.all('SELECT path FROM artifacts WHERE task_id = ?', [id]).map((r) => r.path);
    const up = t.parent_id || null;

    d.tx(() => {
      warnDependents(id, t.title, '删除');
      d.run('UPDATE tasks SET merged_into = NULL WHERE merged_into = ?', [id]);
      d.run('UPDATE tasks SET parent_id = NULL, updated_at = ? WHERE parent_id = ?', [nowIso(), id]);
      d.run('DELETE FROM tasks WHERE id = ?', [id]);
      if (up) recomputeStatus(up);
    });

    const removed = [];
    for (const [dir, names] of [[imagesDir, [...imgSet]], [filesDir, [...fileSet]]]) {
      for (const n of names) {
        try { fs.unlinkSync(path.join(dir, n)); removed.push(n); }
        catch (e) { console.warn('[task-inbox] 附件没删掉 ' + n + '：' + e.message); }
      }
    }
    const removedTurnFiles = removeEventFiles(turnFiles);
    const removedArtifacts = artifactPaths.reduce((sum, p) => sum + removeDataFile(p), 0);
    return { ...t, removedFiles: removed, removedTurnFiles, removedArtifacts };
  }

  // ---------- 聊天消息 ----------

  function listMessages(taskId, opts = {}) {
    return conn().all(
      'SELECT * FROM messages WHERE task_id = ? ORDER BY at, rowid LIMIT ?',
      [taskId, Number(opts.limit || MAX_MESSAGES_PER_TASK)]
    ).map(rowToMessage);
  }

  function recentMessages(taskId, n = 20) {
    return conn().all(
      'SELECT * FROM messages WHERE task_id = ? ORDER BY at DESC, rowid DESC LIMIT ?',
      [taskId, Number(n)]
    ).reverse().map(rowToMessage);
  }

  function pushMessage(id, msg) {
    const d = conn();
    requireTask(id);
    const m = {
      id: shortId('m_'),
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      text: String(msg.text || '').slice(0, 4000),
      patch: msg.patch && typeof msg.patch === 'object' && Object.keys(msg.patch).length ? msg.patch : null,
      attachments: normalizeAttachments(msg.attachments),
      ...(msg.source ? { source: msg.source } : {}),
      at: nowIso()
    };
    const storedAtt = m.source ? JSON.stringify({ ...m.attachments, source: m.source })
      : m.attachments ? JSON.stringify(m.attachments) : null;

    d.tx(() => {
      d.run('INSERT INTO messages (id, task_id, role, text, patch, attachments, at) VALUES (?,?,?,?,?,?,?)',
        [m.id, id, m.role, m.text, m.patch ? JSON.stringify(m.patch) : null, storedAtt, m.at]);
      const count = Number(d.get('SELECT COUNT(*) AS c FROM messages WHERE task_id = ?', [id])?.c || 0);
      if (count > MAX_MESSAGES_PER_TASK) {
        d.run(
          'DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE task_id = ? ORDER BY at, rowid LIMIT ?)',
          [id, count - MAX_MESSAGES_PER_TASK]
        );
      }
      d.run('UPDATE tasks SET updated_at = ? WHERE id = ?', [m.at, id]);
    });
    return m;
  }

  function clearMessages(id) {
    const d = conn();
    requireTask(id);
    d.tx(() => {
      d.run('DELETE FROM messages WHERE task_id = ?', [id]);
      d.run('UPDATE tasks SET updated_at = ? WHERE id = ?', [nowIso(), id]);
    });
    return getTask(id);
  }

  function setBrief(id, text, opts = {}) {
    requireTask(id);
    const brief = String(text || '').slice(0, 200000);
    const briefAt = brief ? nowIso() : null;
    const source = brief ? (opts.source === 'auto' ? 'auto' : 'user') : '';
    conn().run(
      'UPDATE tasks SET brief = ?, brief_at = ?, brief_source = ?, updated_at = ? WHERE id = ?',
      [brief, briefAt, source, nowIso(), id]
    );
    return getTask(id);
  }

  // ---------- 子域存储挂载 ----------
  const feishuStore = createFeishuStore({
    dataDir, conn, nowIso, shortId, getProject, loadSettings, emitFeishuAccessChanged
  });
  const { clearFeishuRepo, ...publicFeishuStore } = feishuStore;

  let decisionStore;
  const sessionStore = createSessionStore({
    dataDir, conn, nowIso, shortId, parseJson, cleanEffort, cleanSkill,
    rowToSession, rowToTurn, getTask, requireTask,
    removeEventFiles, removeDataFile, emitTurnFinished,
    AGENT_ROLES, AGENT_TYPES, SESSION_STATUSES, TURN_STATUSES, VERIFICATION_STATES,
    rowToDecision: (...args) => decisionStore.rowToDecision(...args),
    supersedeOpenDecisions: (...args) => decisionStore.supersedeOpenDecisions(...args)
  });
  const { artifactAbs, ensureRolePrompts, ...publicSessionStore } = sessionStore;

  decisionStore = createDecisionStore({
    conn, nowIso, shortId, parseJson, seqLabel,
    getTask, requireTask, patch, openTurnsForTask, emitTaskActivity,
    getSession: sessionStore.getSession,
    getTurn: sessionStore.getTurn,
    listArtifacts: sessionStore.listArtifacts,
    getTaskContext: sessionStore.getTaskContext,
    saveTaskContext: sessionStore.saveTaskContext,
    DECISION_STATUSES
  });
  const {
    cancelOpenDecisions, reviewBlocksCompletion, waiveReviewForCompletion, rowToDecision: _rtd,
    ...publicDecisionStore
  } = decisionStore;

  // ---------- 列表 / 看板 / 归档 / 变更指纹 ----------

  function buildWhere(opts = {}) {
    const where = [], args = [];
    if (!truthy(opts.include_archived)) where.push('t.archived_at IS NULL');
    if (!truthy(opts.include_merged)) where.push('t.merged_into IS NULL');
    if (opts.project) { where.push('(t.project = ? OR t.project_id = ?)'); args.push(opts.project, opts.project); }
    if (opts.status) { where.push('t.status = ?'); args.push(opts.status); }
    if (opts.category) { where.push('t.category = ?'); args.push(opts.category); }
    const dr = devReadyFilter(opts.dev_ready);
    if (dr !== null) { where.push('t.dev_ready = ?'); args.push(dr); }
    return { sql: where.length ? ' WHERE ' + where.join(' AND ') : '', args };
  }

  function list(opts = {}) {
    const d = conn();
    const w = buildWhere(opts);
    let sql = TASK_SELECT + w.sql + ` ORDER BY ${PRIORITY_ORDER_SQL}, t.created_at DESC`;
    const args = [...w.args];
    if (opts.limit) { sql += ' LIMIT ?'; args.push(Number(opts.limit)); }
    const tasks = decorateLinks(d.all(sql, args).map(rowToTask));
    const totalSql = opts.include_archived
      ? 'SELECT COUNT(*) AS c FROM tasks WHERE merged_into IS NULL'
      : 'SELECT COUNT(*) AS c FROM tasks WHERE archived_at IS NULL AND merged_into IS NULL';
    return { projects: listProjects(), tasks, total: Number(d.get(totalSql)?.c || 0) };
  }

  function state(opts = {}) {
    const d = conn();
    const w = buildWhere(opts);
    const tasks = decorateLinks(
      d.all(TASK_SELECT + w.sql + ` ORDER BY ${PRIORITY_ORDER_SQL}, t.created_at DESC`).map(rowToTask)
    );
    const counts = { todo: 0, doing: 0, done: 0 };
    for (const row of d.all(`SELECT t.status, COUNT(*) AS c FROM tasks t WHERE ${TASK_VIEW_SQL} = 'board' GROUP BY t.status`)) {
      if (Object.hasOwn(counts, row.status)) counts[row.status] = Number(row.c);
    }
    return { projects: listProjects(), tasks, counts, total: counts.todo + counts.doing + counts.done };
  }

  const count = () => Number(conn().get('SELECT COUNT(*) AS c FROM tasks')?.c || 0);

  function archiveStale(days) {
    const num = Number(days == null ? loadSettings().archive_after_days : days);
    const useDays = Number.isFinite(num) && num > 0 ? num : DEFAULT_SETTINGS.archive_after_days;
    const cutoff = new Date(Date.now() - useDays * 24 * 60 * 60 * 1000).toISOString();
    const r = conn().run(
      `UPDATE tasks SET archived_at = ?
        WHERE status = 'done' AND archived_at IS NULL AND done_at IS NOT NULL AND done_at < ?`,
      [nowIso(), cutoff]
    );
    return Number(r.changes || 0);
  }

  function revision(scope) {
    const d = conn();
    const chg = Number(d.get('SELECT total_changes() AS v')?.v || 0);
    const dv = Number(d.get('PRAGMA data_version')?.data_version || 0);
    const s = chg + ':' + dv + (scope ? ':' + String(scope) : '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }

  // ---------- 设置 ----------

  function loadSettings() {
    const out = { ...DEFAULT_SETTINGS };
    for (const r of conn().all('SELECT key, value FROM settings')) out[r.key] = parseJson(r.value, r.value);
    out.role_defaults = normalizeRoleDefaults(out.role_defaults);
    out.feishu = normalizeFeishuSettings(out.feishu);
    const clampInt = (v, min, max, fallback) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
    };
    out.auto_rework_rounds = clampInt(out.auto_rework_rounds, 0, 5, 2);
    out.auto_tech_retries = clampInt(out.auto_tech_retries, 0, 3, 2);
    return out;
  }

  function saveSettings(patch = {}) {
    const d = conn();
    const next = { ...loadSettings() };
    if (patch.backend !== undefined) {
      if (!['auto', 'magpie', 'opencode', 'codex'].includes(patch.backend)) throw new Error('未知通道: ' + patch.backend);
      next.backend = patch.backend;
    }
    if (patch.model !== undefined) {
      const m = String(patch.model || '').trim();
      if (!m) throw new Error('模型不能为空');
      next.model = m;
    }
    if (patch.classify !== undefined) next.classify = !!patch.classify;
    if (patch.role_defaults !== undefined) next.role_defaults = normalizeRoleDefaults(patch.role_defaults);
    for (const [k, max] of [['auto_rework_rounds', 5], ['auto_tech_retries', 3]]) {
      if (patch[k] !== undefined) {
        const n = Number(patch[k]);
        if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${k} 必须是 0..${max} 的整数`);
        next[k] = n;
      }
    }
    if (patch.archive_after_days !== undefined) {
      const n = Number(patch.archive_after_days);
      if (!Number.isFinite(n) || n <= 0) throw new Error('archive_after_days 必须是正整数');
      next.archive_after_days = Math.round(n);
    }

    const keys = ['backend', 'model', 'classify', 'archive_after_days', 'auto_rework_rounds', 'auto_tech_retries', 'role_defaults'];
    const previousFeishu = next.feishu;
    if (patch.feishu !== undefined) {
      next.feishu = normalizeFeishuSettings(patch.feishu, next.feishu);
      keys.push('feishu');
    }
    d.tx(() => {
      for (const k of keys) {
        d.run(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          [k, JSON.stringify(next[k])]
        );
      }
      const scopeChanged = ['app_id', 'domain', 'owner_open_id', 'dm_enabled'].some((k) => next.feishu[k] !== previousFeishu[k])
        || JSON.stringify([...next.feishu.allowed_open_ids].sort()) !== JSON.stringify([...previousFeishu.allowed_open_ids].sort());
      if (scopeChanged || next.feishu.chat_agent !== previousFeishu.chat_agent) {
        for (const binding of feishuStore.listFeishuBindings()) {
          if (scopeChanged || !binding.chat_agent) feishuStore.resetFeishuSession(binding.chat_id);
        }
      }
    });
    if (patch.feishu !== undefined) emitFeishuAccessChanged();
    return next;
  }

  function resolveRoleDefaults(projectOrId, role, explicitAgent = '') {
    const st = loadSettings();
    const requested = String(role || '').trim();
    const own = st.role_defaults?.[requested] || { agent: '', model: '', effort: '', skill: defaultSkillFor(requested) };
    const fallback = ['design_review', 'impl_review'].includes(requested) && !own.agent && !own.model
      ? st.role_defaults?.review : null;
    const rd = fallback || own;
    const skill = cleanSkill(own.skill) || cleanSkill(rd.skill) || defaultSkillFor(requested);
    const project = typeof projectOrId === 'string'
      ? (getProject(projectOrId) || findProject(projectOrId))
      : (projectOrId?.id ? (getProject(projectOrId.id) || projectOrId) : projectOrId);
    const p = project || {};

    if (requested === 'verification') {
      let model = String(p.verify_model || '').trim();
      if (!model && (!p.default_agent || p.default_agent === 'opencode')) model = String(p.default_model || '').trim();
      return { agent: 'opencode', model: model || String(rd.model || '').trim(), effort: cleanEffort(rd.effort), skill };
    }

    const roleAgent = String(rd.agent || '').trim();
    const projectAgent = String(p.default_agent || '').trim();
    const agent = String(explicitAgent || '').trim() || roleAgent || projectAgent || '';
    let model = agent && projectAgent && agent === projectAgent ? String(p.default_model || '').trim() : '';
    if (!model && roleAgent && agent === roleAgent) model = String(rd.model || '').trim();
    return { agent, model: model || String(rd.model || '').trim(), effort: cleanEffort(rd.effort), skill };
  }

  // ---------- 导出 / 备份 ----------

  function exportAll() {
    const d = conn();
    const projects = d.all('SELECT * FROM projects ORDER BY sort_order, created_at').map(rowToProject);
    const tasks = d.all(TASK_SELECT + ' ORDER BY t.created_at').map((r) => {
      const t = rowToTask(r);
      delete t.message_count;
      delete t.no;
      t.messages = listMessages(t.id);
      return t;
    });
    return {
      version: 3,
      exported_at: nowIso(),
      schema_version: Number(d.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value || 0),
      projects,
      tasks
    };
  }

  function backupBundle(targetDir) {
    if (!targetDir) throw new Error('缺少备份目录');
    const dir = path.resolve(String(targetDir));
    if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error('备份目录必须为空: ' + dir);
    fs.mkdirSync(dir, { recursive: true });
    const staging = fs.mkdtempSync(path.join(dir, '.backup-'));
    try {
      const snapFile = path.join(staging, 'tasks.db');
      conn().run('VACUUM INTO ?', [snapFile]);
      const snapshot = openSqlite(snapFile);
      let rows, files, schema;
      try {
        rows = snapshot.all('SELECT * FROM artifacts ORDER BY created_at, rowid');
        files = bundleReferences(snapshot);
        schema = Number(snapshot.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value || 0);
      } finally { snapshot.close(); }

      const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
      const dbBuf = fs.readFileSync(snapFile);
      let bytes = dbBuf.length;
      const copies = new Map();
      const sourceRoot = fs.realpathSync(dataDir) + path.sep;
      const save = (rel, expectedHash) => {
        const name = String(rel).replace(/\\/g, '/');
        if (name.includes(':') || name.split('/').some((x) => !x || x === '.' || x === '..')) {
          throw new Error('备份文件路径非法: ' + name);
        }
        if (!copies.has(name)) {
          const source = artifactAbs(name);
          if (!fs.existsSync(source)) throw new Error('备份文件缺失: ' + name);
          if (!fs.lstatSync(source).isFile() || !fs.realpathSync(source).startsWith(sourceRoot)) {
            throw new Error('备份源不是数据目录内的普通文件: ' + name);
          }
          const buf = fs.readFileSync(source);
          const dest = path.join(staging, 'data', name);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, buf);
          copies.set(name, { path: name, sha256: hash(buf), bytes: buf.length });
          bytes += buf.length;
        }
        const item = copies.get(name);
        if (expectedHash && item.sha256 !== expectedHash) throw new Error('证据 hash 与库记录不一致: ' + name);
        return item;
      };

      const artifacts = rows.map((row) => ({
        ...save(row.path, row.sha256),
        id: row.id, task_id: row.task_id, kind: row.kind, source_kind: row.source_kind, source_id: row.source_id || null
      }));
      const extraFiles = [...files].filter((rel) => !copies.has(rel)).map((rel) => save(rel));
      const manifest = {
        version: 2, privacy: 'local-only', created_at: nowIso(), schema_version: schema,
        db: { file: 'tasks.db', sha256: hash(dbBuf), bytes: dbBuf.length }, artifacts, files: extraFiles
      };
      if (copies.size) fs.renameSync(path.join(staging, 'data'), path.join(dir, 'data'));
      fs.renameSync(snapFile, path.join(dir, 'tasks.db'));
      fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      fs.renameSync(path.join(staging, 'manifest.json'), path.join(dir, 'manifest.json'));
      return { dir, manifest, bytes };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  function backupTo(target) {
    const file = target || path.join(dataDir, 'backup-' + nowIso().replace(/[:.]/g, '-').slice(0, 19) + '.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) throw new Error('目标已存在：' + file);
    conn().run('VACUUM INTO ?', [file]);
    return { file, bytes: fs.statSync(file).size };
  }

  // ---------- 附件 ----------

  function createAttachmentDirectory(dir) {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('附件目录不是普通目录');
  }

  function saveImage(dataUrl) {
    const m = String(dataUrl || '').match(/^data:image\/([a-z]+);base64,(.+)$/i);
    if (!m) throw new Error('需要 dataUrl: data:image/png;base64,...');
    const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 12 * 1024 * 1024) throw new Error('图片太大（>12MB）');
    createAttachmentDirectory(imagesDir);
    const name = 'img_' + Date.now().toString(36) + '_' + crypto.randomBytes(6).toString('hex') + '.' + ext;
    fs.writeFileSync(path.join(imagesDir, name), buf, { flag: 'wx' });
    return { path: path.join(imagesDir, name), url: '/images/' + name, name };
  }

  function saveFile(dataUrl, filename) {
    const m = String(dataUrl || '').match(/^data:[^;]*;base64,(.+)$/i);
    if (!m) throw new Error('需要 dataUrl');
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > 25 * 1024 * 1024) throw new Error('附件太大（>25MB）');
    createAttachmentDirectory(filesDir);
    const safe = String(filename || 'file').replace(/[\\/:*?"<>|]/g, '_').replace(/^[.]+/, '').slice(-80);
    const prefix = Date.now().toString(36) + '_';
    let name = prefix + (safe || 'file');
    try {
      fs.writeFileSync(path.join(filesDir, name), buf, { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      name = prefix + crypto.randomBytes(6).toString('hex') + '_' + (safe || 'file');
      fs.writeFileSync(path.join(filesDir, name), buf, { flag: 'wx' });
    }
    return { path: path.join(filesDir, name), name, original: safe, size: buf.length };
  }

  const filePath = (name) => resolveAttachment(name, filesDir);
  const imagePath = (name) => resolveAttachment(name, imagesDir);

  function close() {
    if (!db) return;
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    try { db.close(); } catch {}
    db = null;
  }

  return {
    dataDir, dbFile, jsonFile, dataFile: dbFile, imagesDir, filesDir, settingsFile,
    conn, init, close,
    onTurnFinished, countOpenTurns, onTaskActivity, emitTaskActivity, onFeishuAccessChanged,
    add, getTask, patch, move, remove, list, state, count, revision, archiveStale,
    linkTasks, unlinkTasks, deleteLink, listLinks, linksOf, blockedBy, reachable,
    childrenOf, childCount, subtreeStats, recomputeStatus, deriveStatus, MAX_DEPTH,
    mergeTasks, splitTask, revertMerge, openTurnsForTask,
    pushMessage, listMessages, recentMessages, clearMessages, setBrief,
    listProjects, getProject, addProject, updateProject, deleteProject, findProject, ensureProject, reorderProjects,
    loadSettings, saveSettings, resolveRoleDefaults,
    exportAll, backupTo, backupBundle,
    saveImage, imagePath, saveFile, filePath,
    ...publicSessionStore,
    ...publicDecisionStore,
    ...publicFeishuStore
  };
}
