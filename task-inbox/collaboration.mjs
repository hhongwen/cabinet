// collaboration.mjs —— 1B-2 结构化协作意图、角色材料与协作动态
//
// C0：v1 协议只解析、记录和校验；未知版本/非法引用不触发执行。
// C2：材料预览按角色生成，内容和引用一起 hash；1B-2 不自动发送。
// C3：动态只聚合已有事实，不另造一套状态。

import crypto from 'node:crypto';

export const PROTOCOL_VERSION = 1;
export const OUTCOMES = [
  'completed', 'request_review', 'request_evidence', 'request_decision',
  'request_handoff', 'blocked', 'failed'
];
export const ROLES = ['plan', 'dev', 'review', 'test', 'verification'];

export const ROLE_PROMPTS = {
  plan: '规划职责：基于目标、约束和有效证据给出方案、权衡、实施步骤与验收。不要修改代码。',
  dev: '开发职责：在已确认目标和授权范围内实现变更，交付 Diff、测试证据、风险与未决项。',
  review: '审阅职责：只针对指定版本核对正确性、回归风险和缺失测试，给出严重度、出处和通过/退回/证据不足。',
  test: '测试职责：在指定范围执行测试，记录命令、环境、退出码、日志和未覆盖项。',
  verification: '查证职责：只读核对仓库现状，区分有出处事实、建议、业务问题和运行环境未核实项。'
};

export function jsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  let body = raw;
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) body = fence[1].trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch { return null; }
}

export const REVIEW_OUTPUT = '输出 JSON：{"verdict":"pass 或 changes_requested","items":[{"severity":"blocker 或 warning","file":"相关文件","summary":"可执行的修复建议"}]}。没有问题用 pass 和空列表。';

export function parseReviewResult(text) {
  const raw = String(text || '').trim();
  const parsed = jsonObject(raw);
  const source = Array.isArray(parsed?.items) ? parsed.items : [];
  let items = source.filter(item => typeof item?.summary === 'string' && item.summary.trim()).map(item => ({
    severity: item.severity === 'blocker' ? 'blocker' : 'warning',
    file: typeof item.file === 'string' ? item.file.trim().slice(0, 300) : '',
    summary: item.summary.trim().slice(0, 600)
  }));
  if (parsed?.verdict === 'pass' && Array.isArray(parsed.items) && !source.length) {
    return { verdict: 'pass', items: [] };
  }
  if (!items.length) {
    items = raw.split('\n').flatMap(line => {
      const match = line.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)/);
      return match ? [{ severity: 'warning', file: '', summary: match[1].trim().slice(0, 600) }] : [];
    });
  }
  if (!items.length) items.push({ severity: 'warning', file: '', summary: raw.slice(0, 500) || '审阅未返回结论，需人工核对' });
  return { verdict: 'changes_requested', items: items.slice(0, 20).map((item, i) => ({ ...item, id: 'r' + (i + 1) })) };
}

/**
 * 解析协议 v1。返回 state=absent 表示这一轮没有协议；invalid 表示有 JSON
 * 但字段/引用不合法；unknown 表示版本不支持。三者都不触发后续动作。
 */
export function parseCollaborationProtocol(text, opts = {}) {
  const raw = String(text || '').trim();
  const parsed = jsonObject(raw);
  if (!parsed) {
    return {
      ok: false, state: raw.includes('protocol_version') ? 'invalid' : 'absent',
      errors: raw.includes('protocol_version') ? ['协议不是合法 JSON'] : [],
      raw, intent: null
    };
  }

  const errors = [];
  const version = Number(parsed.protocol_version);
  if (!Number.isInteger(version)) errors.push('protocol_version 必须是整数');
  else if (version !== PROTOCOL_VERSION) {
    return {
      ok: false, state: 'unknown', errors: ['不支持的协议版本: ' + version],
      raw, intent: null
    };
  }

  const outcome = String(parsed.outcome || '').trim();
  if (!OUTCOMES.includes(outcome)) errors.push('未知 outcome: ' + (outcome || '（空）'));
  const summary = String(parsed.summary || '').trim();
  if (!summary) errors.push('summary 不能为空');
  const artifactRefs = Array.isArray(parsed.artifact_refs)
    ? parsed.artifact_refs.map(String).filter(Boolean) : [];
  if (!Array.isArray(parsed.artifact_refs)) errors.push('artifact_refs 必须是数组');
  const allowed = opts.allowedArtifactIds ? new Set(opts.allowedArtifactIds) : null;
  if (allowed) {
    const bad = artifactRefs.filter((id) => !allowed.has(id));
    if (bad.length) errors.push('非法或跨任务证据引用: ' + bad.join(', '));
  }
  const unresolved = Array.isArray(parsed.unresolved) ? parsed.unresolved.map(String) : [];
  if (parsed.unresolved !== undefined && !Array.isArray(parsed.unresolved)) {
    errors.push('unresolved 必须是数组');
  }
  let nextAction = {};
  if (parsed.next_action !== undefined) {
    if (!parsed.next_action || typeof parsed.next_action !== 'object' || Array.isArray(parsed.next_action)) {
      errors.push('next_action 必须是对象');
    } else {
      nextAction = {
        role: String(parsed.next_action.role || '').trim(),
        reason: String(parsed.next_action.reason || '').trim()
      };
      if (nextAction.role && !ROLES.includes(nextAction.role)) {
        errors.push('未知角色: ' + nextAction.role);
      }
    }
  }

  return {
    ok: errors.length === 0,
    state: errors.length ? 'invalid' : 'valid',
    errors,
    raw,
    intent: {
      protocolVersion: version,
      outcome,
      summary: summary.slice(0, 8000),
      artifactRefs,
      unresolved,
      nextAction
    }
  };
}

function refsHash(body, refs) {
  return crypto.createHash('sha256').update(body + '\n---\n' + JSON.stringify(refs)).digest('hex');
}

function clip(text, n) {
  const s = String(text || '').trim();
  return s.length > n ? s.slice(0, n) + '\n[已截断]' : s;
}

/**
 * C2：按角色构建材料预览。只取当前有效查证/共识和已登记证据。
 * 返回 body/refs/hash，不发送。
 */
export function buildMaterialPreview(input = {}) {
  const task = input.task || {};
  const role = String(input.role || '').trim();
  if (!ROLES.includes(role)) throw new Error('未知角色: ' + role);
  const context = input.context || null;
  const verification = input.verification || null;
  const artifacts = Array.isArray(input.artifacts) ? input.artifacts : [];
  const lastTurn = input.lastTurn || null;
  const lines = [
    '# 任务材料：' + String(task.title || ''),
    '',
    '## 目标与验收',
    String(task.brief || (task.payload && task.payload.text) || task.title || '原文没提')
  ];
  if (task.payload?.text && task.brief) lines.push('\n原始需求：\n' + clip(task.payload.text, 4000));
  if (context?.body) {
    lines.push('\n## 当前共识 v' + context.version + '（' + (context.source || 'manual') + '）',
      clip(context.body, 8000));
  }
  if (verification) {
    lines.push('\n## 仓库查证（当前有效）');
    for (const f of verification.findings?.facts || []) {
      lines.push('- ' + f.claim + '（' + f.path + (f.line ? ':' + f.line : '') + '）');
    }
    for (const q of verification.findings?.questions || []) {
      lines.push('- 待确认：' + q.question);
    }
    for (const u of verification.findings?.unverified || []) lines.push('- 未核实：' + u);
  }
  if (lastTurn?.summary || lastTurn?.result_text) {
    lines.push('\n## 最近一轮');
    if (lastTurn.summary) lines.push(lastTurn.summary);
    else lines.push(clip(lastTurn.result_text, 4000));
  }
  if (artifacts.length) {
    lines.push('\n## 证据');
    for (const a of artifacts) {
      lines.push('- ' + a.id + ' · ' + a.kind + ' · ' + a.path + ' · sha256:' + a.sha256);
      if (a.kind === 'diff' && a.meta?.unattributed_paths?.length) {
        lines.push('  归属待确认：' + clip(a.meta.unattributed_paths.join('、'), 2000));
      }
      if (a.excerpt) {
        lines.push('```' + (a.kind === 'diff' ? 'diff' : '') + '\n'
          + String(a.excerpt).slice(0, 12000) + '\n```');
      }
    }
  }
  if (input.intents?.length) {
    lines.push('\n## 最近协作意图');
    for (const it of input.intents.slice(0, 5)) {
      lines.push('- ' + it.outcome + '：' + it.summary);
      for (const u of it.unresolved || []) lines.push('  - 未决：' + u);
    }
  }
  lines.push('\n## 角色职责', String(input.rolePrompt || ROLE_PROMPTS[role]));
  lines.push('\n## 约束');
  lines.push('- 只依据以上材料；没有证据的结论写未核实。');
  lines.push('- 建议不是授权；不要自行扩大范围或操作生产。');

  const body = lines.join('\n');
  const refs = {
    task_id: task.id,
    role,
    context_version: context ? context.version : 0,
    verification_id: verification ? verification.id : null,
    requirement_hash: verification ? verification.requirement_hash : '',
    artifact_ids: artifacts.map((a) => a.id),
    artifact_hashes: Object.fromEntries(artifacts.map((a) => [a.id, a.sha256])),
    role_prompt_version: Number(input.rolePromptVersion || 0)
  };
  return { role, body, refs, hash: refsHash(body, refs) };
}

/**
 * 1C-2：决策确认后交给原 Session 的固定材料。
 */
export function buildDecisionMaterial(input = {}) {
  const task = input.task || {};
  const dec = input.decision || {};
  const chosen = (dec.options || []).find((x) => x.id === dec.selected_option_id);
  const lines = [
    '# 已确认决策：' + String(task.title || ''),
    '',
    '## 问题',
    String(dec.question || ''),
    '',
    '## 已选方案',
    chosen ? chosen.label : String(dec.selected_option_id || ''),
    chosen?.impact ? '影响：' + chosen.impact : '',
    '',
    '## 选择依据',
    String(dec.decision_note || ''),
    '',
    '## 当时的共识版本',
    'v' + Number(dec.context_version || 0),
    '',
    '## 其他选项'
  ];
  for (const o of dec.options || []) {
    lines.push('- ' + o.label + (o.impact ? '（' + o.impact + '）' : ''));
  }
  if (dec.evidence && Object.keys(dec.evidence).length) {
    lines.push('', '## 证据引用', '```json', JSON.stringify(dec.evidence, null, 2).slice(0, 8000), '```');
  }
  lines.push('', '## 继续要求', '请按已确认选项继续当前事务；不要重新打开已结束的取舍。');
  const body = lines.filter((x) => x !== '').join('\n');
  const refs = {
    task_id: task.id, decision_id: dec.id, option_id: dec.selected_option_id,
    context_version: dec.context_version, requirement_hash: dec.requirement_hash,
    evidence: dec.evidence || {}
  };
  return { body, refs, hash: refsHash(body, refs) };
}

/**
 * 2B：全局待决定。相同任务/问题/共识版本只保留一条，附带来源决策 ID。
 * 只聚合原任务的 Decision，不复制业务记录。
 */
export function buildDecisionInbox(items = []) {
  const groups = new Map();
  for (const d of items) {
    const key = [d.task_id, String(d.question || '').replace(/\s+/g, '').toLowerCase(),
      d.context_version].join('|');
    const cur = groups.get(key);
    if (!cur) {
      groups.set(key, {
        ...d,
        source_ids: [d.id],
        duplicate_count: 1,
        next_action: d.status === 'needs_evidence' ? '补充证据后重开'
          : d.status === 'deferred' ? '重新打开或取消'
            : '选择选项并确认'
      });
    } else {
      cur.source_ids.push(d.id);
      cur.duplicate_count++;
      if (String(d.created_at) > String(cur.created_at)) {
        const sources = cur.source_ids;
        Object.assign(cur, d, { source_ids: sources, duplicate_count: cur.duplicate_count });
      }
    }
  }
  return [...groups.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

/**
 * C3：协作动态。只聚合已有事实，按时间倒序。
 */
export function buildCollaborationTimeline(input = {}) {
  const items = [];
  const push = (at, kind, title, detail = '', ref = null) => {
    if (!at) return;
    items.push({ at, kind, title, detail: String(detail || ''), ref });
  };
  if (input.task) push(input.task.created_at, 'task', '事务创建', input.task.title, input.task.id);
  for (const v of input.verifications || []) {
    push(v.created_at, 'verification', '发起查证', v.state, v.id);
    if (v.finished_at) push(v.finished_at, 'verification', '查证结束', v.state + (v.error ? '：' + v.error : ''), v.id);
  }
  for (const c of input.contexts || []) {
    push(c.created_at, 'context', '共识 v' + c.version, c.source || 'manual', String(c.version));
  }
  for (const a of input.artifacts || []) {
    push(a.created_at, 'artifact', '证据 ' + a.kind, a.path + ' · ' + a.sha256.slice(0, 10), a.id);
  }
  for (const t of input.turns || []) {
    push(t.ended_at || t.created_at, 'turn', 'Turn ' + (t.status || ''), t.summary || t.result_text || t.error || '', t.id);
  }
  for (const i of input.intents || []) {
    push(i.created_at, 'intent', '协作意图 ' + (i.outcome || i.state), i.summary || (i.errors || []).join('；'), i.id);
  }
  for (const m of input.materials || []) {
    push(m.created_at, 'material', '材料预览 · ' + m.role, m.hash.slice(0, 12), m.id);
  }
  for (const h of input.handoffs || []) {
    push(h.created_at, 'handoff', '交接 · ' + h.role + ' · ' + h.status,
      h.material_hash.slice(0, 12), h.id);
    if (h.delivered_at) push(h.delivered_at, 'handoff', '交接送达', h.receipt || '', h.id);
  }
  for (const d of input.decisions || []) {
    push(d.created_at, 'decision', '决策 · ' + d.question.slice(0, 40), d.status, d.id);
    if (d.decided_at) push(d.decided_at, 'decision', '决策确认', d.selected_option_id || '', d.id);
  }
  return items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
