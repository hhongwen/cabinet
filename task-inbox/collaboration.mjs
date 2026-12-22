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
  plan: '规划职责：基于目标、约束和有效证据给出方案、权衡、实施步骤与验收。先遵守项目 AGENTS.md 及相关条件路由文档，不要修改代码。',
  dev: '开发职责：在已确认目标和授权范围内实现变更，交付 Diff、测试证据、风险与未决项。开始修改前须先遵守项目 AGENTS.md（含分支、测试与范围约束）。',
  review: '审阅职责：只针对指定版本核对正确性、回归风险和缺失测试，给出严重度、出处和通过/退回/证据不足。同时核对是否违反项目 AGENTS.md 及相关硬约束。',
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

export const REVIEW_OUTPUT = '只输出 JSON，不要输出其他文字：'
  + '{"verdict":"pass 或 changes_requested","summary":"1-3 句白话结论",'
  + '"must_fix":[{"severity":"blocker","file":"相关文件","summary":"必须修复的具体问题"}],'
  + '"need_decision":[{"question":"需要人拍板的问题","options":["选项一","选项二"],"impact":"影响"}],'
  + '"optional":[{"file":"相关文件","summary":"可选优化建议"}]}。'
  + '没有问题用 pass 和空列表；业务取舍放 need_decision，优化建议放 optional，不要混进 must_fix。';

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'changes_requested'] },
    summary: { type: 'string' },
    must_fix: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          severity: { type: 'string', enum: ['blocker'] },
          file: { type: 'string' }, summary: { type: 'string' }
        },
        required: ['severity', 'file', 'summary']
      }
    },
    need_decision: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          question: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          impact: { type: 'string' }
        },
        required: ['question', 'options', 'impact']
      }
    },
    optional: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: { file: { type: 'string' }, summary: { type: 'string' } },
        required: ['file', 'summary']
      }
    }
  },
  required: ['verdict', 'summary', 'must_fix', 'need_decision', 'optional']
};

function reviewItem(value, severity = 'warning') {
  if (!value || typeof value !== 'object') return null;
  const summary = String(value.summary || value.text || value.message || '').trim();
  if (!summary) return null;
  return {
    severity: severity === 'blocker' ? 'blocker' : 'warning',
    file: typeof value.file === 'string' ? value.file.trim().slice(0, 300) : '',
    summary: summary.slice(0, 600)
  };
}

function reviewDecision(value) {
  if (!value || typeof value !== 'object') return null;
  const question = String(value.question || value.summary || '').trim();
  if (!question) return null;
  const options = Array.isArray(value.options)
    ? value.options.map(option => typeof option === 'string' ? option : String(option?.label || option?.text || '').trim())
      .filter(Boolean).slice(0, 8)
    : [];
  return {
    question: question.slice(0, 600),
    options,
    impact: String(value.impact || '').trim().slice(0, 600)
  };
}

function lineItems(raw) {
  const items = raw.split('\n').flatMap(line => {
    const match = line.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)/);
    return match ? [{ severity: 'warning', file: '', summary: match[1].trim().slice(0, 600) }] : [];
  });
  return items.length ? items : [{ severity: 'warning', file: '', summary: raw.slice(0, 500) || '审阅未返回结论，需人工核对' }];
}

function reviewFailure(raw, summary = '') {
  return {
    verdict: 'changes_requested',
    summary: String(summary || '').trim().slice(0, 1200) || '审阅回执无法解析，需人工核对原文',
    must_fix: [], need_decision: [], optional: [],
    items: lineItems(raw).slice(0, 20).map((item, i) => ({ ...item, id: 'r' + (i + 1) })),
    parse_failed: true
  };
}

/**
 * 三分流审阅回执：
 *   must_fix      明确缺陷，允许自动打回；
 *   need_decision 业务取舍，立即停下等人；
 *   optional      优化建议，只记录不阻塞。
 * 旧格式 {verdict, items} 继续兼容：仅 blocker 归 must_fix，其余归 optional。
 */
export function parseReviewResult(text) {
  const raw = String(text || '').trim();
  const parsed = jsonObject(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reviewFailure(raw);
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 1200) : '';
  const hasNew = ['must_fix', 'need_decision', 'optional'].some(key => Array.isArray(parsed[key]));
  const hasOld = Array.isArray(parsed.items);
  if (!hasNew && !hasOld) return reviewFailure(raw, summary);
  if (!['pass', 'changes_requested'].includes(parsed.verdict)) return reviewFailure(raw, summary);

  let mustFix = [];
  let needDecision = [];
  let optional = [];
  if (hasNew) {
    if (!['must_fix', 'need_decision', 'optional'].every(key => Array.isArray(parsed[key]))
      || typeof parsed.summary !== 'string') return reviewFailure(raw, summary);
    mustFix = parsed.must_fix.map(value => reviewItem(value, 'blocker')).filter(Boolean);
    needDecision = parsed.need_decision.map(reviewDecision).filter(Boolean);
    optional = parsed.optional.map(value => reviewItem(value, 'warning')).filter(Boolean);
    if (parsed.must_fix.length !== mustFix.length
      || parsed.need_decision.length !== needDecision.length
      || parsed.optional.length !== optional.length) return reviewFailure(raw, summary);
  } else {
    for (const value of parsed.items) {
      const item = reviewItem(value, value?.severity === 'blocker' ? 'blocker' : 'warning');
      if (!item) continue;
      if (item.severity === 'blocker') mustFix.push(item);
      else optional.push(item);
    }
    if (parsed.items.length !== mustFix.length + optional.length) return reviewFailure(raw, summary);
  }

  let verdict = parsed.verdict;
  if (verdict === 'pass' && (mustFix.length || needDecision.length)) verdict = 'changes_requested';
  if (verdict === 'changes_requested' && !mustFix.length && !needDecision.length && !optional.length) {
    optional.push({ severity: 'warning', file: '', summary: summary || '审阅要求修改，但未给出具体条目' });
  }
  const items = [...mustFix, ...optional].slice(0, 20)
    .map((item, i) => ({ ...item, id: 'r' + (i + 1) }));
  return {
    verdict,
    summary,
    must_fix: mustFix.slice(0, 20),
    need_decision: needDecision.slice(0, 20),
    optional: optional.slice(0, 20),
    items,
    parse_failed: false
  };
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
  const briefText = String(task.brief || (task.payload && task.payload.text) || task.title || '原文没提').trim();
  const contextBody = context?.body ? String(context.body).trim() : '';
  const lines = ['# 任务材料：' + String(task.title || ''), ''];
  // dispatch 会把完整共识同步写入 task.brief；两者已包含时只注入一次，避免审阅材料翻倍。
  if (briefText && !(contextBody && contextBody.includes(briefText))) {
    lines.push('## 目标与验收', briefText);
  }
  if (task.payload?.text && task.brief) lines.push('\n原始需求：\n' + clip(task.payload.text, 4000));
  if (contextBody) {
    // 审阅材料必须带着完整共识与方案：共识里可能已并入已采纳方案，
    // 这里截断会让审阅模型只看到前半段却给出「通过」。
    lines.push('\n## 当前共识 v' + context.version + '（' + (context.source || 'manual') + '）',
      contextBody);
  }
  if (verification) {
    lines.push('\n## 仓库查证（当前有效）');
    for (const f of verification.findings?.facts || []) {
      lines.push('- ' + f.claim + '（' + f.path + (f.line ? ':' + f.line : '') + '）');
    }
    for (const q of verification.findings?.questions || []) {
      lines.push('- 待确认' + (q.id ? ' [' + q.id + ']' : '') + '：' + q.question);
    }
    for (const u of verification.findings?.unverified || []) lines.push('- 未核实：' + u);
  }
  if (input.planText) {
    lines.push('\n## 待审方案（原文）', input.planText);
  } else if (lastTurn?.summary || lastTurn?.result_text) {
    lines.push('\n## 最近一轮');
    if (lastTurn.summary) lines.push(lastTurn.summary);
    else lines.push(clip(lastTurn.result_text, 4000));
  }
  if (input.previousReview) {
    const previous = input.previousReview;
    lines.push('\n## 上次审阅意见');
    if (previous.summary) lines.push(String(previous.summary).slice(0, 1200));
    for (const item of previous.must_fix || []) {
      lines.push('- 必改：' + [item.file, item.summary].filter(Boolean).join(' · '));
    }
    for (const item of previous.need_decision || []) {
      lines.push('- 待决：' + item.question);
    }
  }
  if (input.skill?.name) {
    lines.push('\n## 审阅技能：' + input.skill.name);
    lines.push(input.skill.text
      ? clip(input.skill.text, 16384)
      : '（未找到技能文件，按角色职责执行）');
  }
  if (input.workspaceSummary) {
    lines.push('\n## 工作区累计变更（相对 HEAD）', String(input.workspaceSummary).trim());
  }
  if (artifacts.some(a => a.kind === 'diff')) {
    lines.push('完整差异保存在 Cabinet 的本地证据中。不得在业务仓库生成 full.diff 等审阅材料，也不要要求开发者这样做。仅在授权的只读范围内核对源码，证据不足时注明未核实。');
  }
  if (artifacts.length) {
    lines.push('\n## 证据');
    for (const a of artifacts) {
      lines.push('- ' + a.id + ' · ' + a.kind + ' · ' + a.path + ' · sha256:' + a.sha256);
      if (a.kind === 'diff' && a.meta?.unattributed_paths?.length) {
        lines.push('  归属待确认：' + clip(a.meta.unattributed_paths.join('、'), 2000));
      }
      if (a.excerpt) {
        const raw = String(a.excerpt);
        const body = raw.length > 24000
          ? raw.slice(0, 24000) + '\n[Diff 超长已截断，完整内容请直接读取工作区文件]'
          : raw;
        lines.push('```' + (a.kind === 'diff' ? 'diff' : '') + '\n' + body + '\n```');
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
  if (input.allowWorkspaceRead) {
    lines.push('- 以上材料中的 Diff 仅作为本轮变更索引（超长片段可能截断）；你处于只读工作区中，核对关键实现时请直接读取仓库源码（完整文件或相关行），不要仅因材料截断就打回。没有代码或命令证据的结论写未核实。');
  } else {
    lines.push('- 只依据以上材料；没有证据的结论写未核实。');
  }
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
    role_prompt_version: Number(input.rolePromptVersion || 0),
    ...(input.planText ? {
      plan_hash: crypto.createHash('sha256').update(String(input.planText)).digest('hex')
    } : {})
  };
  return { role, body, refs, hash: refsHash(body, refs) };
}

export const CUSTOM_DECISION_OPTION_ID = '__custom__';

/**
 * 1C-2：决策确认后交给原 Session 的固定材料。
 */
export function buildDecisionMaterial(input = {}) {
  const task = input.task || {};
  const dec = input.decision || {};
  const isCustom = dec.selected_option_id === CUSTOM_DECISION_OPTION_ID;
  const chosen = isCustom ? null : (dec.options || []).find((x) => x.id === dec.selected_option_id);
  const lines = [
    '# 已确认决策：' + String(task.title || ''),
    '',
    '## 问题',
    String(dec.question || ''),
    '',
    '## 已选方案',
    isCustom ? '其他（自行说明）' : (chosen ? chosen.label : String(dec.selected_option_id || '')),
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
