import { storedUsageNumber } from './usage-metrics.mjs';

const USAGE_KEYS = ['input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens', 'total_tokens', 'cost'];
const TOKEN_KEYS = USAGE_KEYS.filter((k) => k !== 'cost');
const CODEX_OMIT = new Set(['reasoning_tokens', 'cache_write_tokens', 'cost']);
const REWORK_REASONS = new Set(['方案退回', '自动测试退回', '审阅退回', '人工退回']);
const TURN_SQL = `
  SELECT t.id, t.status, t.started_at, t.ended_at, t.created_at, t.metrics,
         s.agent, s.role, s.model, s.effort
    FROM session_turns t
    JOIN agent_sessions s ON s.id = t.session_id
   WHERE s.task_id = ?
   ORDER BY t.created_at DESC, t.id DESC
`;

const toIso = (ms) => (ms === null ? null : new Date(ms).toISOString());

function asObject(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value.replace(/^\uFEFF/, '').trim()); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function asText(value, maxLength) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text && text.length <= maxLength ? text : null;
}

function normalizeUsage(raw, agent, format) {
  const source = asObject(raw);
  if (!source) return null;
  const codex = (agent || '').toLowerCase().includes('codex');
  const usage = {};
  let reported = false;
  for (const key of USAGE_KEYS) {
    const value = codex && CODEX_OMIT.has(key) ? null : storedUsageNumber(source[key], format);
    usage[key] = value;
    if (value !== null) reported = true;
  }
  return reported ? usage : null;
}

function toEpoch(value) {
  let ms;
  if (value instanceof Date) {
    ms = value.getTime();
  } else if (typeof value === 'number' || typeof value === 'bigint') {
    const n = Number(value);
    ms = Math.abs(n) < 1e11 ? n * 1000 : n;
  } else if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) {
      const n = Number(text);
      ms = Math.abs(n) < 1e11 ? n * 1000 : n;
    } else {
      let iso = /^\d{4}-\d{2}-\d{2}$/.test(text) ? text + 'T00:00:00Z' : text;
      if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(iso)) {
        iso = iso.replace(/^(\d{4}-\d{2}-\d{2})[ T]/, '$1T');
        if (!/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(iso)) iso += 'Z';
      }
      ms = Date.parse(iso);
    }
  } else {
    return null;
  }
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? Math.round(ms) : null;
}

function add(values) {
  let total = 0;
  for (const v of values) {
    total += v;
    if (!Number.isFinite(total)) return null;
  }
  return total;
}

function buildTurn(row) {
  const metrics = asObject(row.metrics) || {};
  const agent = asText(metrics.agent, 40) ?? asText(row.agent, 40);
  const startMs = toEpoch(row.started_at);
  const endMs = toEpoch(row.ended_at);
  const durationMs = startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null;
  const reason = asText(metrics.rework_reason, 64);
  return {
    startMs, endMs, durationMs,
    sortTime: toEpoch(row.created_at) ?? startMs,
    turn: {
      id: typeof row.id === 'number' && Number.isFinite(row.id) ? row.id : asText(row.id, 128),
      status: asText(row.status, 40),
      started_at: toIso(startMs),
      ended_at: toIso(endMs),
      duration_ms: durationMs,
      agent,
      model: asText(metrics.model, 100),
      role: asText(metrics.role, 40) ?? asText(row.role, 40),
      effort: asText(metrics.effort, 24),
      rework_reason: reason && REWORK_REASONS.has(reason) ? reason : null,
      usage: normalizeUsage(metrics.usage, agent, metrics.usage_format),
    },
  };
}

function timing(items) {
  const timed = items.filter((item) => item.durationMs !== null);
  if (!timed.length) return { timed, elapsed: null, cumulative: null, parallel: null };
  const events = timed.flatMap((i) => [[i.startMs, 1], [i.endMs, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let elapsed = 0, parallel = 0, active = 0, prev = null;
  for (let i = 0; i < events.length;) {
    const at = events[i][0];
    if (prev !== null && at > prev) {
      if (active > 0) elapsed += at - prev;
      if (active >= 2) parallel += at - prev;
    }
    while (i < events.length && events[i][0] === at) active += events[i++][1];
    prev = at;
  }
  return { timed, elapsed, cumulative: add(timed.map((i) => i.durationMs)), parallel };
}

export function collaborationReport(db, taskId) {
  let rows;
  try { rows = db.all(TURN_SQL, [taskId]); } catch { return { unavailable: true }; }
  const items = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && typeof r === 'object')
    .map(buildTurn)
    .sort((a, b) => (a.sortTime === null || b.sortTime === null
      ? (a.sortTime === null ? (b.sortTime === null ? 0 : 1) : -1)
      : b.sortTime - a.sortTime));
  const turns = items.map((i) => i.turn);
  const totals = Object.fromEntries(USAGE_KEYS.map((k) => [k, null]));
  const measured = turns.filter((t) => t.usage && TOKEN_KEYS.some((k) => t.usage[k] !== null));
  for (const k of TOKEN_KEYS) {
    if (measured.length && measured.every((t) => t.usage[k] !== null)) totals[k] = add(measured.map((t) => t.usage[k]));
  }
  if (turns.length && turns.every((t) => t.usage?.cost != null)) totals.cost = add(turns.map((t) => t.usage.cost));
  const { timed, elapsed, cumulative, parallel } = timing(items);
  return {
    turns,
    turn_count: turns.length,
    measured_count: measured.length,
    timed_count: timed.length,
    elapsed_ms: elapsed,
    cumulative_ms: cumulative,
    parallel_ms: parallel,
    rework_count: turns.filter((t) => t.rework_reason !== null).length,
    totals,
  };
}
