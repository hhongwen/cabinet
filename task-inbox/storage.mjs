// storage.mjs — SQLite 存储底层（node:sqlite / bun:sqlite 统一适配 + Schema 与迁移）
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// ---------- 驱动探测与统一封装 ----------

function wrapDriver(raw, kind) {
  const cache = new Map();
  let txDepth = 0;

  const norm = (params) => params.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'bigint') return Number(v);
    return v;
  });

  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) { s = raw.prepare(sql); cache.set(sql, s); }
    return s;
  };

  return {
    kind,
    file: raw.filename || raw.path || '',
    exec(sql) { raw.exec(sql); },
    run(sql, params = []) {
      const r = stmt(sql).run(...norm(params));
      return { changes: Number(r?.changes ?? 0), lastInsertRowid: Number(r?.lastInsertRowid ?? 0) };
    },
    get(sql, params = []) {
      const r = stmt(sql).get(...norm(params));
      return r === undefined ? null : r;
    },
    all(sql, params = []) {
      const rows = stmt(sql).all(...norm(params));
      return Array.isArray(rows) ? rows : [];
    },
    close() {
      try { raw.close(); } catch {}
      cache.clear();
      txDepth = 0;
    },
    tx(fn) {
      const depth = txDepth;
      const sp = 'sp_' + depth;
      raw.exec(depth === 0 ? 'BEGIN IMMEDIATE' : 'SAVEPOINT ' + sp);
      txDepth++;
      try {
        const out = fn();
        txDepth--;
        raw.exec(depth > 0 ? 'RELEASE ' + sp : 'COMMIT');
        return out;
      } catch (e) {
        txDepth--;
        try { raw.exec(depth > 0 ? 'ROLLBACK TO ' + sp : 'ROLLBACK'); } catch {}
        throw e;
      }
    }
  };
}

export function openSqlite(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const errors = [];
  if (typeof globalThis.Bun !== 'undefined') {
    try {
      const { Database } = require('bun:sqlite');
      return wrapDriver(new Database(file, { create: true, readwrite: true }), 'bun');
    } catch (e) {
      errors.push('bun:sqlite → ' + e.message);
    }
  }
  try {
    const { DatabaseSync } = require('node:sqlite');
    return wrapDriver(new DatabaseSync(file), 'node');
  } catch (e) {
    errors.push('node:sqlite → ' + e.message);
  }
  const rt = typeof globalThis.Bun !== 'undefined' ? 'Bun ' + (globalThis.Bun.version || '?') : 'Node ' + process.version;
  throw new Error(
    '找不到可用的 SQLite 驱动。\n需要 Node 22.5+（推荐 24+）或 Bun 1.x。\n当前运行时: ' + rt + '\n'
    + errors.map((x) => '  · ' + x).join('\n')
  );
}

// ---------- Schema 定义（单点维护，SCHEMA 与 MIGRATIONS 共用） ----------

export const SCHEMA_VERSION = 37;

const DDL_LINKS = `
CREATE TABLE IF NOT EXISTS links (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  from_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  to_id      TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(kind, from_id, to_id)
);
CREATE INDEX IF NOT EXISTS idx_links_from ON links(kind, from_id);
CREATE INDEX IF NOT EXISTS idx_links_to   ON links(kind, to_id);`;

const DDL_SESSIONS = `
CREATE TABLE IF NOT EXISTS agent_sessions (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role                TEXT NOT NULL DEFAULT 'dev',
  agent               TEXT NOT NULL DEFAULT 'opencode',
  external_session_id TEXT,
  working_directory   TEXT NOT NULL,
  model               TEXT,
  effort              TEXT,
  slot                TEXT,
  read_only           INTEGER NOT NULL DEFAULT 0,
  timeout_ms          INTEGER,
  status              TEXT NOT NULL DEFAULT 'idle',
  context_seeded_at   TEXT,
  context_version     INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_turns (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'queued',
  user_text     TEXT NOT NULL,
  result_text   TEXT NOT NULL DEFAULT '',
  error         TEXT NOT NULL DEFAULT '',
  events_file   TEXT,
  external_ref  TEXT,
  exit_code     INTEGER,
  summary       TEXT NOT NULL DEFAULT '',
  summary_state TEXT NOT NULL DEFAULT 'off',
  summary_error TEXT NOT NULL DEFAULT '',
  summary_model TEXT NOT NULL DEFAULT '',
  summary_at    TEXT,
  started_at    TEXT,
  ended_at      TEXT,
  metrics       TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_one_open
  ON session_turns(session_id) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_turns_session ON session_turns(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_task ON agent_sessions(task_id, updated_at);`;

const DDL_VERIFICATIONS = `
CREATE TABLE IF NOT EXISTS verifications (
  id                 TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  requirement_hash   TEXT NOT NULL,
  snapshot_hash      TEXT NOT NULL DEFAULT '',
  source_hash        TEXT NOT NULL DEFAULT '',
  authorization_hash TEXT NOT NULL DEFAULT '',
  authorization      TEXT NOT NULL DEFAULT '{}',
  requested_by       TEXT NOT NULL DEFAULT 'auto',
  state              TEXT NOT NULL DEFAULT 'pending',
  findings           TEXT NOT NULL DEFAULT '{}',
  execution          TEXT NOT NULL DEFAULT '{}',
  checks             TEXT NOT NULL DEFAULT '{}',
  raw_text           TEXT NOT NULL DEFAULT '',
  error              TEXT NOT NULL DEFAULT '',
  model              TEXT NOT NULL DEFAULT '',
  session_id         TEXT,
  events_file        TEXT,
  snapshot_meta      TEXT NOT NULL DEFAULT '{}',
  user_decision      TEXT NOT NULL DEFAULT '',
  decision_note      TEXT NOT NULL DEFAULT '',
  decided_at         TEXT,
  superseded_at      TEXT,
  created_at         TEXT NOT NULL,
  started_at         TEXT,
  finished_at        TEXT
);
CREATE INDEX IF NOT EXISTS idx_verifications_task ON verifications(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_verifications_hash
  ON verifications(task_id, requirement_hash, snapshot_hash, authorization_hash, created_at DESC);`;

const DDL_ARTIFACTS = `
CREATE TABLE IF NOT EXISTS artifacts (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  source_id   TEXT,
  kind        TEXT NOT NULL,
  path        TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  bytes       INTEGER NOT NULL DEFAULT 0,
  media_type  TEXT NOT NULL DEFAULT 'application/octet-stream',
  check_state TEXT NOT NULL DEFAULT 'unchecked',
  check_note  TEXT NOT NULL DEFAULT '',
  meta        TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  UNIQUE(source_kind, source_id, kind, path)
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_source ON artifacts(source_kind, source_id);
CREATE TABLE IF NOT EXISTS task_context (
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  version          INTEGER NOT NULL,
  requirement_hash TEXT NOT NULL DEFAULT '',
  body             TEXT NOT NULL DEFAULT '',
  structured       TEXT NOT NULL DEFAULT '{}',
  source           TEXT NOT NULL DEFAULT 'manual',
  created_at       TEXT NOT NULL,
  PRIMARY KEY(task_id, version)
);`;

const DDL_INTENTS = `
CREATE TABLE IF NOT EXISTS collaboration_intents (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id       TEXT,
  turn_id          TEXT,
  protocol_version INTEGER,
  outcome          TEXT NOT NULL DEFAULT '',
  summary          TEXT NOT NULL DEFAULT '',
  artifact_refs    TEXT NOT NULL DEFAULT '[]',
  unresolved       TEXT NOT NULL DEFAULT '[]',
  next_action      TEXT NOT NULL DEFAULT '{}',
  raw_text         TEXT NOT NULL DEFAULT '',
  state            TEXT NOT NULL DEFAULT 'invalid',
  errors           TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intents_task ON collaboration_intents(task_id, created_at DESC);
CREATE TABLE IF NOT EXISTS material_previews (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  body       TEXT NOT NULL,
  refs       TEXT NOT NULL DEFAULT '{}',
  hash       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_materials_task ON material_previews(task_id, created_at DESC);`;

const DDL_CAPABILITIES = `
CREATE TABLE IF NOT EXISTS agent_capabilities (
  id           TEXT PRIMARY KEY,
  adapter      TEXT NOT NULL,
  version      TEXT NOT NULL DEFAULT '',
  available    INTEGER NOT NULL DEFAULT 0,
  capabilities TEXT NOT NULL DEFAULT '{}',
  source       TEXT NOT NULL DEFAULT 'probe',
  checked_at   TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_capabilities_adapter ON agent_capabilities(adapter, created_at DESC);
CREATE TABLE IF NOT EXISTS role_prompts (
  role       TEXT NOT NULL,
  version    INTEGER NOT NULL,
  prompt     TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL,
  PRIMARY KEY(role, version)
);`;

const DDL_HANDOFFS = `
CREATE TABLE IF NOT EXISTS handoffs (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role              TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  target_agent      TEXT NOT NULL DEFAULT '',
  material_hash     TEXT NOT NULL,
  body              TEXT NOT NULL,
  refs              TEXT NOT NULL DEFAULT '{}',
  idempotency_key   TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'created',
  turn_id           TEXT,
  external_ref      TEXT,
  receipt           TEXT NOT NULL DEFAULT '',
  error             TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  delivered_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_handoffs_task ON handoffs(task_id, created_at DESC);`;

const DDL_DECISIONS = `
CREATE TABLE IF NOT EXISTS decisions (
  id                 TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  question           TEXT NOT NULL,
  options            TEXT NOT NULL DEFAULT '[]',
  evidence           TEXT NOT NULL DEFAULT '{}',
  recommendation     TEXT NOT NULL DEFAULT '',
  context_version    INTEGER NOT NULL DEFAULT 0,
  requirement_hash   TEXT NOT NULL DEFAULT '',
  target_session_id  TEXT,
  status             TEXT NOT NULL DEFAULT 'pending',
  selected_option_id TEXT,
  decision_note      TEXT NOT NULL DEFAULT '',
  handoff_id         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  decided_at         TEXT,
  superseded_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_decisions_task ON decisions(task_id, created_at DESC);`;

const DDL_REVIEW = `
CREATE TABLE IF NOT EXISTS review_policies (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  version              INTEGER NOT NULL DEFAULT 1,
  auto_close           INTEGER NOT NULL DEFAULT 0,
  max_rounds           INTEGER NOT NULL DEFAULT 1,
  max_minutes          INTEGER NOT NULL DEFAULT 120,
  max_cost             REAL,
  require_diff         INTEGER NOT NULL DEFAULT 1,
  require_test         INTEGER NOT NULL DEFAULT 1,
  require_cabinet_test INTEGER NOT NULL DEFAULT 0,
  acceptance           TEXT NOT NULL DEFAULT '',
  acceptance_items     TEXT NOT NULL DEFAULT '[]',
  allowed_actions      TEXT NOT NULL DEFAULT '[]',
  revoked_at           TEXT,
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_policies_task ON review_policies(task_id, created_at DESC);
CREATE TABLE IF NOT EXISTS review_cases (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  policy_id         TEXT,
  policy_version    INTEGER NOT NULL DEFAULT 0,
  requirement_hash  TEXT NOT NULL DEFAULT '',
  context_version   INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'waiting_decision',
  checks            TEXT NOT NULL DEFAULT '{}',
  evidence_ids      TEXT NOT NULL DEFAULT '[]',
  acceptance        TEXT NOT NULL DEFAULT '',
  acceptance_checks TEXT NOT NULL DEFAULT '{}',
  decision          TEXT NOT NULL DEFAULT '',
  reason            TEXT NOT NULL DEFAULT '',
  usage             TEXT NOT NULL DEFAULT '{}',
  reported          INTEGER NOT NULL DEFAULT 0,
  report_note       TEXT NOT NULL DEFAULT '',
  rounds            INTEGER NOT NULL DEFAULT 0,
  started_at        TEXT,
  closed_at         TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_cases_task ON review_cases(task_id, created_at DESC);`;

const FEISHU_SCHEMA = `
CREATE TABLE IF NOT EXISTS feishu_bindings (
  chat_id TEXT PRIMARY KEY,
  chat_name TEXT NOT NULL DEFAULT '',
  chat_mode TEXT NOT NULL DEFAULT 'group',
  role TEXT NOT NULL DEFAULT 'ignored',
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  trigger_mode TEXT NOT NULL DEFAULT 'mention',
  notify_enabled INTEGER NOT NULL DEFAULT 1,
  notify_decisions INTEGER NOT NULL DEFAULT 1,
  allow_web_search INTEGER NOT NULL DEFAULT 0,
  dm_open_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feishu_bindings_project ON feishu_bindings(project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_feishu_one_project_chat ON feishu_bindings(project_id)
  WHERE role = 'project';
CREATE TABLE IF NOT EXISTS feishu_threads (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  root_message_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(chat_id, thread_key)
);
CREATE INDEX IF NOT EXISTS idx_feishu_threads_task ON feishu_threads(task_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS feishu_events (
  event_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  task_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feishu_events_age ON feishu_events(created_at);`;

const FEISHU_USAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS feishu_usage (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  chat_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  sender_open_id TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feishu_usage_created ON feishu_usage(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feishu_usage_chat ON feishu_usage(chat_id, created_at DESC);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL UNIQUE,
  aliases              TEXT NOT NULL DEFAULT '[]',
  dirs                 TEXT NOT NULL DEFAULT '[]',
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  sort_order           INTEGER NOT NULL DEFAULT 0,
  default_agent        TEXT,
  default_model        TEXT,
  archived_at          TEXT,
  verify_enabled       INTEGER NOT NULL DEFAULT 0,
  verify_model         TEXT,
  verify_dirs          TEXT NOT NULL DEFAULT '[]',
  verify_authorized_at TEXT,
  test_command         TEXT NOT NULL DEFAULT '',
  test_targets         TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS tasks (
  id                     TEXT PRIMARY KEY,
  title                  TEXT NOT NULL,
  kind                   TEXT NOT NULL DEFAULT 'text',
  payload                TEXT NOT NULL DEFAULT '{}',
  project                TEXT NOT NULL DEFAULT '默认',
  project_id             TEXT REFERENCES projects(id) ON DELETE SET NULL,
  category               TEXT NOT NULL DEFAULT '',
  status                 TEXT NOT NULL DEFAULT 'todo',
  priority               TEXT NOT NULL DEFAULT 'p3',
  note                   TEXT NOT NULL DEFAULT '',
  source                 TEXT NOT NULL DEFAULT 'chat',
  brief                  TEXT NOT NULL DEFAULT '',
  brief_at               TEXT,
  brief_source           TEXT NOT NULL DEFAULT '',
  classify_state         TEXT NOT NULL DEFAULT 'off',
  classify_reason        TEXT NOT NULL DEFAULT '',
  classify_model         TEXT NOT NULL DEFAULT '',
  claimed_by             TEXT,
  needs_project          INTEGER NOT NULL DEFAULT 0,
  dev_ready              INTEGER NOT NULL DEFAULT 1,
  dev_gaps               TEXT NOT NULL DEFAULT '[]',
  dev_ready_source       TEXT NOT NULL DEFAULT '',
  dev_ready_at           TEXT,
  verify_blocked         INTEGER NOT NULL DEFAULT 0,
  verify_auto            INTEGER DEFAULT NULL,
  gap_options            TEXT NOT NULL DEFAULT '[]',
  autopilot              INTEGER DEFAULT NULL,
  runtime_state          TEXT NOT NULL DEFAULT 'active',
  runtime_note           TEXT NOT NULL DEFAULT '',
  runtime_updated_at     TEXT,
  auto_review_session_id TEXT,
  archived_at            TEXT,
  merged_into            TEXT,
  split_state            TEXT,
  link_warn              TEXT NOT NULL DEFAULT '',
  parent_id              TEXT,
  seq_no                 INTEGER,
  plan_start_at          TEXT,
  plan_end_at            TEXT,
  owner                  TEXT,
  estimate_hours         REAL,
  actual_hours           REAL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  doing_at               TEXT,
  done_at                TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_sort    ON tasks(priority, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_status  ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,
  text        TEXT NOT NULL DEFAULT '',
  patch       TEXT,
  attachments TEXT,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, at);
${DDL_LINKS}
${DDL_SESSIONS}
${DDL_VERIFICATIONS}
${DDL_ARTIFACTS}
${DDL_INTENTS}
${DDL_CAPABILITIES}
${DDL_HANDOFFS}
${DDL_DECISIONS}
${DDL_REVIEW}
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const BACKFILL_SEQ_NO_SQL = `
  WITH base AS (SELECT COALESCE(MAX(seq_no), 0) AS m FROM tasks WHERE seq_no IS NOT NULL),
       numbered AS (SELECT id, (SELECT m FROM base) + ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS rn
                      FROM tasks WHERE seq_no IS NULL)
  UPDATE tasks SET seq_no = (SELECT rn FROM numbered WHERE numbered.id = tasks.id) WHERE seq_no IS NULL`;

function addCols(db, specs) {
  const cache = new Map();
  for (const [table, col, ddl] of specs) {
    let set = cache.get(table);
    if (!set) {
      set = new Set(db.all('PRAGMA table_info(' + table + ')').map((c) => c.name));
      cache.set(table, set);
    }
    if (!set.has(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
      set.add(col);
    }
  }
}

const MIGRATIONS = {
  1: (db) => addCols(db, [['tasks', 'needs_project', 'INTEGER NOT NULL DEFAULT 0']]),
  2: (db) => {
    addCols(db, [
      ['tasks', 'dev_ready', 'INTEGER NOT NULL DEFAULT 1'],
      ['tasks', 'archived_at', 'TEXT'],
      ['messages', 'attachments', 'TEXT'],
      ['projects', 'sort_order', 'INTEGER NOT NULL DEFAULT 0']
    ]);
    db.exec("UPDATE projects SET sort_order = rowid; UPDATE projects SET sort_order = 0 WHERE name = '默认'");
  },
  3: (db) => addCols(db, [['tasks', 'dev_gaps', "TEXT NOT NULL DEFAULT '[]'"]]),
  4: (db) => {
    db.exec(DDL_LINKS);
    addCols(db, [['tasks', 'merged_into', 'TEXT'], ['tasks', 'split_state', 'TEXT']]);
  },
  5: (db) => addCols(db, [['tasks', 'link_warn', "TEXT NOT NULL DEFAULT ''"]]),
  6: (db) => {
    addCols(db, [['tasks', 'parent_id', 'TEXT']]);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
      UPDATE tasks SET parent_id = NULL;
      UPDATE tasks SET parent_id = (
        SELECT l.to_id FROM links l WHERE l.kind = 'parent' AND l.from_id = tasks.id
         ORDER BY l.created_at, l.rowid LIMIT 1
      ) WHERE EXISTS (SELECT 1 FROM links l WHERE l.kind = 'parent' AND l.from_id = tasks.id)`);
  },
  7: (db) => {
    addCols(db, [
      ['tasks', 'seq_no', 'INTEGER'],
      ['tasks', 'plan_start_at', 'TEXT'],
      ['tasks', 'plan_end_at', 'TEXT'],
      ['tasks', 'owner', 'TEXT'],
      ['tasks', 'estimate_hours', 'REAL'],
      ['tasks', 'actual_hours', 'REAL']
    ]);
    db.exec(BACKFILL_SEQ_NO_SQL);
  },
  8: (db) => {
    addCols(db, [
      ['projects', 'default_agent', 'TEXT'],
      ['projects', 'default_model', 'TEXT'],
      ['projects', 'archived_at', 'TEXT']
    ]);
    db.exec(DDL_SESSIONS);
  },
  9: (db) => addCols(db, [['agent_sessions', 'context_seeded_at', 'TEXT']]),
  10: (db) => {
    addCols(db, [['tasks', 'brief_source', "TEXT NOT NULL DEFAULT ''"]]);
    db.exec(DDL_VERIFICATIONS);
  },
  11: (db) => {
    addCols(db, [
      ['projects', 'verify_enabled', 'INTEGER NOT NULL DEFAULT 0'],
      ['projects', 'verify_model', 'TEXT'],
      ['projects', 'verify_dirs', "TEXT NOT NULL DEFAULT '[]'"],
      ['projects', 'verify_authorized_at', 'TEXT'],
      ['tasks', 'dev_ready_source', "TEXT NOT NULL DEFAULT ''"],
      ['tasks', 'dev_ready_at', 'TEXT'],
      ['tasks', 'verify_blocked', 'INTEGER NOT NULL DEFAULT 0'],
      ['verifications', 'snapshot_hash', "TEXT NOT NULL DEFAULT ''"],
      ['verifications', 'source_hash', "TEXT NOT NULL DEFAULT ''"],
      ['verifications', 'authorization_hash', "TEXT NOT NULL DEFAULT ''"],
      ['verifications', 'authorization', "TEXT NOT NULL DEFAULT '{}'"],
      ['verifications', 'requested_by', "TEXT NOT NULL DEFAULT 'auto'"],
      ['verifications', 'execution', "TEXT NOT NULL DEFAULT '{}'"],
      ['verifications', 'checks', "TEXT NOT NULL DEFAULT '{}'"],
      ['verifications', 'user_decision', "TEXT NOT NULL DEFAULT ''"],
      ['verifications', 'decision_note', "TEXT NOT NULL DEFAULT ''"],
      ['verifications', 'decided_at', 'TEXT'],
      ['verifications', 'superseded_at', 'TEXT']
    ]);
    db.exec(`DROP INDEX IF EXISTS idx_verifications_hash;
      CREATE INDEX IF NOT EXISTS idx_verifications_hash
      ON verifications(task_id, requirement_hash, snapshot_hash, authorization_hash, created_at DESC)`);
  },
  12: (db) => db.exec(DDL_ARTIFACTS),
  13: (db) => addCols(db, [
    ['agent_sessions', 'context_version', 'INTEGER NOT NULL DEFAULT 0'],
    ['session_turns', 'summary', "TEXT NOT NULL DEFAULT ''"],
    ['session_turns', 'summary_state', "TEXT NOT NULL DEFAULT 'off'"],
    ['session_turns', 'summary_error', "TEXT NOT NULL DEFAULT ''"],
    ['session_turns', 'summary_model', "TEXT NOT NULL DEFAULT ''"],
    ['session_turns', 'summary_at', 'TEXT']
  ]),
  14: (db) => db.exec(DDL_INTENTS),
  15: (db) => db.exec(DDL_CAPABILITIES),
  16: (db) => db.exec(DDL_HANDOFFS),
  17: (db) => addCols(db, [['handoffs', 'turn_id', 'TEXT']]),
  18: (db) => db.exec(DDL_DECISIONS),
  19: (db) => db.exec(DDL_REVIEW),
  20: (db) => addCols(db, [
    ['tasks', 'runtime_state', "TEXT NOT NULL DEFAULT 'active'"],
    ['tasks', 'runtime_note', "TEXT NOT NULL DEFAULT ''"],
    ['tasks', 'runtime_updated_at', 'TEXT'],
    ['review_cases', 'usage', "TEXT NOT NULL DEFAULT '{}'"],
    ['review_cases', 'reported', 'INTEGER NOT NULL DEFAULT 0'],
    ['review_cases', 'report_note', "TEXT NOT NULL DEFAULT ''"]
  ]),
  21: (db) => addCols(db, [['artifacts', 'meta', "TEXT NOT NULL DEFAULT '{}'"]]),
  22: (db) => addCols(db, [['tasks', 'auto_review_session_id', 'TEXT']]),
  23: (db) => addCols(db, [
    ['projects', 'test_command', "TEXT NOT NULL DEFAULT ''"],
    ['review_policies', 'require_cabinet_test', 'INTEGER NOT NULL DEFAULT 0']
  ]),
  24: (db) => addCols(db, [
    ['tasks', 'verify_auto', 'INTEGER DEFAULT NULL'],
    ['review_policies', 'acceptance_items', "TEXT NOT NULL DEFAULT '[]'"],
    ['review_cases', 'acceptance_checks', "TEXT NOT NULL DEFAULT '{}'"]
  ]),
  25: (db) => addCols(db, [
    ['tasks', 'gap_options', "TEXT NOT NULL DEFAULT '[]'"],
    ['tasks', 'autopilot', 'INTEGER DEFAULT NULL'],
    ['agent_sessions', 'read_only', 'INTEGER NOT NULL DEFAULT 0']
  ]),
  26: (db) => addCols(db, [
    ['agent_sessions', 'effort', 'TEXT'],
    ['agent_sessions', 'slot', 'TEXT']
  ]),
  27: (db) => db.exec(FEISHU_SCHEMA),
  28: (db) => addCols(db, [
    ...['chat_agent', 'chat_model', 'chat_effort', 'external_session_id', 'session_agent']
      .map((name) => ['feishu_bindings', name, "TEXT NOT NULL DEFAULT ''"]),
    ['feishu_bindings', 'session_seeded_at', 'TEXT'],
    ['feishu_bindings', 'last_cursor_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['feishu_threads', 'card_message_id', "TEXT NOT NULL DEFAULT ''"]
  ]),
  29: (db) => {
    const columns = new Set(db.all('PRAGMA table_info(feishu_bindings)').map((c) => c.name));
    for (const [name, ddl, backfill] of [
      ['allow_repo_read', 'INTEGER NOT NULL DEFAULT 1', "allow_repo_read = 0 WHERE role <> 'project'"],
      ['restrict_to_allowlist', 'INTEGER NOT NULL DEFAULT 0', "restrict_to_allowlist = 1 WHERE role = 'admin'"],
      ['allow_member_admin_actions', 'INTEGER NOT NULL DEFAULT 0'],
      ['agents_md_hash', "TEXT NOT NULL DEFAULT ''", "external_session_id = '', session_agent = '', session_seeded_at = NULL"]
    ]) {
      if (columns.has(name)) continue;
      db.exec(`ALTER TABLE feishu_bindings ADD COLUMN ${name} ${ddl}`);
      if (backfill) db.exec('UPDATE feishu_bindings SET ' + backfill);
    }
  },
  30: (db) => db.exec(FEISHU_USAGE_SCHEMA),
  31: (db) => addCols(db, [['feishu_bindings', 'allow_web_search', 'INTEGER NOT NULL DEFAULT 0']]),
  32: (db) => {
    addCols(db, [['feishu_bindings', 'dm_open_id', "TEXT NOT NULL DEFAULT ''"]]);
    db.exec(`UPDATE feishu_bindings SET external_session_id = '', session_agent = '',
      session_seeded_at = NULL, agents_md_hash = '' WHERE session_agent = 'codex' OR role = 'personal';
      UPDATE feishu_bindings SET trigger_mode = 'mention' WHERE trigger_mode <> 'mention'`);
  },
  33: (db) => addCols(db, [['session_turns', 'metrics', 'TEXT']]),
  34: (db) => addCols(db, [['agent_sessions', 'timeout_ms', 'INTEGER']]),
  35: (db) => addCols(db, [['projects', 'test_targets', "TEXT NOT NULL DEFAULT '[]'"]]),
  36: (db) => db.exec("UPDATE feishu_bindings SET external_session_id = '', session_agent = '', agents_md_hash = ''")
};

export function applySchema(db) {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON');
  const metaExists = db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'");
  const recorded = metaExists ? db.get('SELECT value FROM meta WHERE key = ?', ['schema_version']) : null;
  const fromVersion = recorded ? Number(recorded.value) : null;

  db.exec(SCHEMA);

  if (fromVersion === null) {
    db.exec(FEISHU_SCHEMA);
    MIGRATIONS[28](db);
    MIGRATIONS[29](db);
    MIGRATIONS[30](db);
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)');
    db.run('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)', ['schema_version', String(SCHEMA_VERSION)]);
    return db;
  }

  if (fromVersion < SCHEMA_VERSION) {
    db.tx(() => {
      for (let v = fromVersion; v < SCHEMA_VERSION; v++) {
        if (MIGRATIONS[v]) MIGRATIONS[v](db);
      }
      db.run('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)', ['schema_version', String(SCHEMA_VERSION)]);
    });
  }
  return db;
}

// ---------- 从 tasks.json 迁移 ----------

export function looksLikeTaskInboxJson(obj) {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj)
    && (obj.version === 1 || obj.version === 2) && Array.isArray(obj.tasks);
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw new Error('tasks.json 读取失败（' + file + '）：' + e.message);
  }
}

export function migrateFromJson(db, dataDir, opts = {}) {
  const jsonFile = path.join(dataDir, 'tasks.json');
  if (Number(db.get('SELECT COUNT(*) AS c FROM tasks')?.c || 0) > 0) {
    return { migrated: false, reason: '库里已经有任务了，不重复迁移' };
  }
  const raw = readJsonSafe(jsonFile);
  if (raw === null) return { migrated: false, reason: '没有 tasks.json，没东西可迁' };
  if (!looksLikeTaskInboxJson(raw)) {
    return { migrated: false, reason: 'tasks.json 不是 task-inbox 的格式，拒绝导入（文件未改动）' };
  }

  const { projects, tasks } = normalizeLegacyStore(raw);
  const posNum = (v, min = 0) => (Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : null);

  const stats = db.tx(() => {
    const projByName = new Map();
    const projIds = new Set();
    let projSeq = 0;
    for (const p of projects) {
      db.run(
        `INSERT OR IGNORE INTO projects (id, name, aliases, dirs, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [p.id, p.name, JSON.stringify(p.aliases || []), JSON.stringify(p.dirs || []),
          p.name === '默认' ? 0 : ++projSeq, p.created_at, p.updated_at]
      );
      projByName.set(p.name, p);
      projIds.add(p.id);
    }

    const fallbackProj = projects[0];
    let msgCount = 0;
    for (const t of tasks) {
      const pid = (t.project_id && projIds.has(t.project_id)) ? t.project_id : (projByName.get(t.project)?.id || fallbackProj.id);
      db.run(
        `INSERT OR REPLACE INTO tasks
           (id, title, kind, payload, project, project_id, category, status, priority, note, source,
            brief, brief_at, classify_state, classify_reason, classify_model, claimed_by,
            dev_ready, dev_gaps, archived_at, seq_no, owner, estimate_hours, actual_hours,
            plan_start_at, plan_end_at, created_at, updated_at, doing_at, done_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          t.id, t.title, t.kind, JSON.stringify(t.payload || {}), t.project, pid,
          t.category || '', t.status || 'todo', t.priority || 'p3', t.note || '', t.source || 'chat',
          t.brief || '', t.brief_at || null,
          t.classify_state || 'off', t.classify_reason || '', t.classify_model || '', t.claimed_by || null,
          t.dev_ready === 0 || t.dev_ready === false ? 0 : 1,
          JSON.stringify(Array.isArray(t.dev_gaps) ? t.dev_gaps : []),
          t.archived_at || null, posNum(t.seq_no, 1), t.owner || null,
          posNum(t.estimate_hours, 0), posNum(t.actual_hours, 0),
          t.plan_start_at || null, t.plan_end_at || null,
          t.created_at, t.updated_at, t.doing_at || null, t.done_at || null
        ]
      );
      for (const m of Array.isArray(t.messages) ? t.messages : []) {
        const att = m.attachments && typeof m.attachments === 'object'
          && ((m.attachments.images || []).length || (m.attachments.files || []).length)
          ? JSON.stringify({ images: m.attachments.images || [], files: m.attachments.files || [] }) : null;
        db.run(
          'INSERT OR REPLACE INTO messages (id, task_id, role, text, patch, attachments, at) VALUES (?,?,?,?,?,?,?)',
          [
            m.id || ('m_' + Math.random().toString(36).slice(2, 10)),
            t.id,
            m.role === 'assistant' ? 'assistant' : 'user',
            String(m.text || '').slice(0, 4000),
            m.patch && typeof m.patch === 'object' ? JSON.stringify(m.patch) : null,
            att,
            m.at || t.updated_at || t.created_at
          ]
        );
        msgCount++;
      }
    }

    db.exec(BACKFILL_SEQ_NO_SQL);

    let settingsMoved = 0;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
      for (const [k, v] of Object.entries(s || {})) {
        db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [k, JSON.stringify(v)]);
        settingsMoved++;
      }
    } catch {}

    db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', ['migrated_from_json_at', new Date().toISOString()]);
    return { projectCount: projects.length, taskCount: tasks.length, msgCount, settingsMoved };
  });

  let backup = '';
  if (!opts.keepJson) {
    backup = jsonFile + '.migrated-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    try { fs.renameSync(jsonFile, backup); } catch { backup = ''; }
  }
  return {
    migrated: true, projects: stats.projectCount, tasks: stats.taskCount,
    messages: stats.msgCount, settings: stats.settingsMoved, backup
  };
}

export function normalizeLegacyStore(d) {
  let pidSeq = 0;
  const newProjectId = () => 'p_' + Date.now().toString(36) + ((pidSeq = (pidSeq + 1) % 1000), pidSeq.toString(36).padStart(2, '0'));
  const nowIso = () => new Date().toISOString();
  const normalizeDir = (x = {}) => {
    const raw = typeof x === 'string' ? { path: x } : x;
    return { path: String(raw.path || '').trim(), note: String(raw.note || '').trim().slice(0, 200), primary: !!raw.primary };
  };

  const objects = [];
  const byName = new Map();
  for (const item of Array.isArray(d.projects) ? d.projects : []) {
    if (typeof item === 'string') {
      const name = item.trim() || '默认';
      if (byName.has(name)) continue;
      const proj = { id: newProjectId(), name, aliases: [], dirs: [], created_at: nowIso(), updated_at: nowIso() };
      objects.push(proj);
      byName.set(name, proj);
    } else if (item && typeof item === 'object' && item.name) {
      const proj = {
        id: item.id || newProjectId(),
        name: String(item.name),
        aliases: Array.isArray(item.aliases) ? item.aliases.map(String) : [],
        dirs: Array.isArray(item.dirs) ? item.dirs.map(normalizeDir) : [],
        created_at: item.created_at || nowIso(),
        updated_at: item.updated_at || nowIso()
      };
      objects.push(proj);
      byName.set(proj.name, proj);
    }
  }
  if (!objects.length) {
    const proj = { id: 'p_default', name: '默认', aliases: [], dirs: [], created_at: nowIso(), updated_at: nowIso() };
    objects.push(proj);
    byName.set('默认', proj);
  }

  const tasks = Array.isArray(d.tasks) ? d.tasks : [];
  for (const t of tasks) {
    if (!Array.isArray(t.messages)) t.messages = [];
    if (typeof t.brief !== 'string') t.brief = '';
    if (!t.project_id || !objects.some((x) => x.id === t.project_id)) {
      const proj = byName.get(String(t.project || '默认')) || objects[0];
      t.project_id = proj.id;
      t.project = proj.name;
    }
  }
  return { projects: objects, tasks };
}
