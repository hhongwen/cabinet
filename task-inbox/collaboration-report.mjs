const USAGE_KEYS = ['input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens', 'total_tokens', 'cost'];
const TOKEN_KEYS = USAGE_KEYS.filter((key) => key !== 'cost');
const REWORK_REASONS = new Set(['方案退回', '自动测试退回', '审阅退回', '人工退回']);

const TURN_SQL = `
  SELECT t.id, t.status, t.started_at, t.ended_at, t.created_at, t.metrics,
         s.agent, s.role, s.model, s.effort
    FROM session_turns t
    JOIN agent_sessions s ON s.id = t.session_id
   WHERE s.task_id = ?
   ORDER BY t.created_at DESC, t.id DESC
`;

const emptyTotals = () => Object.fromEntries(USAGE_KEYS.map((key) => [key, null]));
const toIso = (ms) => (ms === null ? null : new Date(ms).toISOString());

function asObject(value) {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value.replace(/^\uFEFF/, '').trim());
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

function asText(value, maxLength) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text && text.length <= maxLength ? text : null;
}

function asId(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : asText(value, 128);
}

function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function asReworkReason(value) {
  const text = asText(value, 64);
  return text && REWORK_REASONS.has(text) ? text : null;
}

function normalizeUsage(raw, agent) {
  const source = asObject(raw);
  if (!source) return null;
  const name = (agent || '').toLowerCase();
  const codex = name.includes('codex');
  const opencode = name.includes('opencode');
  const usage = {};
  let reported = false;
  for (const key of USAGE_KEYS) {
    let value = asNumber(source[key]);
    if (codex && ['reasoning_tokens', 'cache_write_tokens', 'cost'].includes(key)) value = null;
    if (opencode && key === 'cost' && !(value > 0)) value = null;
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
    const number = Number(value);
    ms = Math.abs(number) < 1e11 ? number * 1000 : number;
  } else if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) {
      const number = Number(text);
      ms = Math.abs(number) < 1e11 ? number * 1000 : number;
    } else {
      let iso = text;
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
        iso += 'T00:00:00Z';
      } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(iso)) {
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
  for (const value of values) {
    total += value;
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
  return {
    startMs,
    endMs,
    durationMs,
    sortTime: toEpoch(row.created_at) ?? startMs,
    turn: {
      id: asId(row.id),
      status: asText(row.status, 40),
      started_at: toIso(startMs),
      ended_at: toIso(endMs),
      duration_ms: durationMs,
      agent,
      model: asText(metrics.model, 100),
      role: asText(metrics.role, 40) ?? asText(row.role, 40),
      effort: asText(metrics.effort, 24),
      rework_reason: asReworkReason(metrics.rework_reason),
      usage: normalizeUsage(metrics.usage, agent),
    },
  };
}

function timing(items) {
  const timed = items.filter((item) => item.durationMs !== null);
  if (!timed.length) return { timed, elapsed: null, cumulative: null, parallel: null };
  const cumulative = add(timed.map((item) => item.durationMs));
  const events = [];
  for (const item of timed) events.push([item.startMs, 1], [item.endMs, -1]);
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let elapsed = 0;
  let parallel = 0;
  let active = 0;
  let previous = null;
  for (let index = 0; index < events.length;) {
    const at = events[index][0];
    if (previous !== null && at > previous) {
      const span = at - previous;
      if (active > 0) elapsed += span;
      if (active >= 2) parallel += span;
    }
    while (index < events.length && events[index][0] === at) {
      active += events[index][1];
      index += 1;
    }
    previous = at;
  }
  return { timed, elapsed, cumulative, parallel };
}

function totalsFor(turns) {
  const totals = emptyTotals();
  const measured = turns.filter((turn) => turn.usage !== null);
  if (!measured.length) return { totals, measured };
  for (const key of TOKEN_KEYS) {
    if (measured.every((turn) => turn.usage[key] !== null)) {
      totals[key] = add(measured.map((turn) => turn.usage[key]));
    }
  }
  if (turns.every((turn) => turn.usage !== null && turn.usage.cost !== null)) {
    totals.cost = add(turns.map((turn) => turn.usage.cost));
  }
  return { totals, measured };
}

export function collaborationReport(db, taskId) {
  let rows;
  try {
    rows = db.all(TURN_SQL, [taskId]);
  } catch {
    return { unavailable: true };
  }
  if (!Array.isArray(rows)) rows = [];
  const items = rows
    .filter((row) => row && typeof row === 'object')
    .map(buildTurn)
    .sort((a, b) => {
      if (a.sortTime === null || b.sortTime === null) {
        return a.sortTime === null ? (b.sortTime === null ? 0 : 1) : -1;
      }
      return b.sortTime - a.sortTime;
    });
  const turns = items.map((item) => item.turn);
  const { totals, measured } = totalsFor(turns);
  const { timed, elapsed, cumulative, parallel } = timing(items);
  const reworkCount = turns.reduce((count, turn) => count + (turn.rework_reason === null ? 0 : 1), 0);
  return {
    turns,
    turn_count: turns.length,
    measured_count: measured.length,
    timed_count: timed.length,
    elapsed_ms: elapsed,
    cumulative_ms: cumulative,
    parallel_ms: parallel,
    rework_count: reworkCount,
    totals,
  };
}
