// collaboration.mjs — 结构化协作意图、角色材料与协作动态
import crypto from 'node:crypto';

export const PROTOCOL_VERSION = 1;
export const OUTCOMES = [
  'completed', 'request_review', 'request_evidence', 'request_decision',
  'request_handoff', 'blocked', 'failed'
];
export const ROLES = ['plan', 'dev', 'review', 'test', 'verification'];
export const CUSTOM_DECISION_OPTION_ID = '__custom__';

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
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : raw;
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

const strictObj = (properties) => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties)
});
const strProp = { type: 'string' };

export const REVIEW_SCHEMA = strictObj({
  verdict: { type: 'string', enum: ['pass', 'changes_requested'] },
  summary: strProp,
  must_fix: { type: 'array', items: strictObj({ severity: { type: 'string', enum: ['blocker'] }, file: strProp, summary: strProp }) },
  need_decision: { type: 'array', items: strictObj({ question: strProp, options: { type: 'array', items: strProp }, impact: strProp }) },
  optional: { type: 'array', items: strictObj({ file: strProp, summary: strProp }) }
});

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
    ? value.options.map((o) => (typeof o === 'string' ? o : String(o?.label || o?.text || '').trim())).filter(Boolean).slice(0, 8)
    : [];
  return { question: question.slice(0, 600), options, impact: String(value.impact || '').trim().slice(0, 600) };
}

function reviewFailure(raw, summary = '') {
  const extracted = raw.split('\n').flatMap((line) => {
    const m = line.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)/);
    return m ? [{ severity: 'warning', file: '', summary: m[1].trim().slice(0, 600) }] : [];
  });
  const list = extracted.length ? extracted : [{ severity: 'warning', file: '', summary: raw.slice(0, 500) || '审阅未返回结论，需人工核对' }];
  return {
    verdict: 'changes_requested',
    summary: String(summary || '').trim().slice(0, 1200) || '审阅回执无法解析，需人工核对原文',
    must_fix: [], need_decision: [], optional: [],
    items: list.slice(0, 20).map((item, i) => ({ ...item, id: 'r' + (i + 1) })),
    parse_failed: true
  };
}

export function parseReviewResult(text) {
  const raw = String(text || '').trim();
  const parsed = jsonObject(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reviewFailure(raw);
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 1200) : '';
  const buckets = ['must_fix', 'need_decision', 'optional'];
  const hasNew = buckets.some((k) => Array.isArray(parsed[k]));
  if ((!hasNew && !Array.isArray(parsed.items)) || !['pass', 'changes_requested'].includes(parsed.verdict)) {
    return reviewFailure(raw, summary);
  }

  let mustFix = [], needDecision = [], optional = [];
  if (hasNew) {
    if (!buckets.every((k) => Array.isArray(parsed[k])) || typeof parsed.summary !== 'string') {
      return reviewFailure(raw, summary);
    }
    mustFix = parsed.must_fix.map((v) => reviewItem(v, 'blocker')).filter(Boolean);
    needDecision = parsed.need_decision.map(reviewDecision).filter(Boolean);
    optional = parsed.optional.map((v) => reviewItem(v, 'warning')).filter(Boolean);
    if (parsed.must_fix.length !== mustFix.length || parsed.need_decision.length !== needDecision.length
      || parsed.optional.length !== optional.length) return reviewFailure(raw, summary);
  } else {
    for (const v of parsed.items) {
      const item = reviewItem(v, v?.severity === 'blocker' ? 'blocker' : 'warning');
      if (item) (item.severity === 'blocker' ? mustFix : optional).push(item);
    }
    if (parsed.items.length !== mustFix.length + optional.length) return reviewFailure(raw, summary);
  }

  let verdict = parsed.verdict;
  if (verdict === 'pass' && (mustFix.length || needDecision.length)) verdict = 'changes_requested';
  if (verdict === 'changes_requested' && !mustFix.length && !needDecision.length && !optional.length) {
    optional.push({ severity: 'warning', file: '', summary: summary || '审阅要求修改，但未给出具体条目' });
  }
  return {
    verdict, summary,
    must_fix: mustFix.slice(0, 20),
    need_decision: needDecision.slice(0, 20),
    optional: optional.slice(0, 20),
    items: [...mustFix, ...optional].slice(0, 20).map((item, i) => ({ ...item, id: 'r' + (i + 1) })),
    parse_failed: false
  };
}

export function parseCollaborationProtocol(text, opts = {}) {
  const raw = String(text || '').trim();
  const parsed = jsonObject(raw);
  if (!parsed) {
    const hasVer = raw.includes('protocol_version');
    return {
      ok: false, state: hasVer ? 'invalid' : 'absent',
      errors: hasVer ? ['协议不是合法 JSON'] : [], raw, intent: null
    };
  }
  const version = Number(parsed.protocol_version);
  if (Number.isInteger(version) && version !== PROTOCOL_VERSION) {
    return { ok: false, state: 'unknown', errors: ['不支持的协议版本: ' + version], raw, intent: null };
  }

  const errors = [];
  if (!Number.isInteger(version)) errors.push('protocol_version 必须是整数');
  const outcome = String(parsed.outcome || '').trim();
  if (!OUTCOMES.includes(outcome)) errors.push('未知 outcome: ' + (outcome || '（空）'));
  const summary = String(parsed.summary || '').trim();
  if (!summary) errors.push('summary 不能为空');
  const artifactRefs = Array.isArray(parsed.artifact_refs) ? parsed.artifact_refs.map(String).filter(Boolean) : [];
  if (!Array.isArray(parsed.artifact_refs)) errors.push('artifact_refs 必须是数组');
  if (opts.allowedArtifactIds) {
    const allowed = new Set(opts.allowedArtifactIds);
    const bad = artifactRefs.filter((id) => !allowed.has(id));
    if (bad.length) errors.push('非法或跨任务证据引用: ' + bad.join(', '));
  }
  const unresolved = Array.isArray(parsed.unresolved) ? parsed.unresolved.map(String) : [];
  if (parsed.unresolved !== undefined && !Array.isArray(parsed.unresolved)) errors.push('unresolved 必须是数组');

  let nextAction = {};
  if (parsed.next_action !== undefined) {
    if (!parsed.next_action || typeof parsed.next_action !== 'object' || Array.isArray(parsed.next_action)) {
      errors.push('next_action 必须是对象');
    } else {
      nextAction = { role: String(parsed.next_action.role || '').trim(), reason: String(parsed.next_action.reason || '').trim() };
      if (nextAction.role && !ROLES.includes(nextAction.role)) errors.push('未知角色: ' + nextAction.role);
    }
  }

  return {
    ok: errors.length === 0, state: errors.length ? 'invalid' : 'valid', errors, raw,
    intent: { protocolVersion: version, outcome, summary: summary.slice(0, 8000), artifactRefs, unresolved, nextAction }
  };
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const refsHash = (body, refs) => sha256(body + '\n---\n' + JSON.stringify(refs));
const clip = (text, n) => {
  const s = String(text || '').trim();
  return s.length > n ? s.slice(0, n) + '\n[已截断]' : s;
};

export function buildMaterialPreview(input = {}) {
  const task = input.task || {};
  const role = String(input.role || '').trim();
  if (!ROLES.includes(role)) throw new Error('未知角色: ' + role);
  const { context = null, verification = null, lastTurn = null } = input;
  const artifacts = Array.isArray(input.artifacts) ? input.artifacts : [];
  const briefText = String(task.brief || task.payload?.text || task.title || '原文没提').trim();
  const contextBody = context?.body ? String(context.body).trim() : '';
  const lines = ['# 任务材料：' + String(task.title || ''), ''];

  if (briefText && !(contextBody && contextBody.includes(briefText))) lines.push('## 目标与验收', briefText);
  if (task.payload?.text && task.brief) lines.push('\n原始需求：\n' + clip(task.payload.text, 4000));
  if (contextBody) lines.push(`\n## 当前共识 v${context.version}（${context.source || 'manual'}）`, contextBody);

  if (verification) {
    lines.push('\n## 仓库查证（当前有效）');
    for (const f of verification.findings?.facts || []) {
      lines.push(`- ${f.claim}（${f.path}${f.line ? ':' + f.line : ''}）`);
    }
    for (const q of verification.findings?.questions || []) {
      lines.push(`- 待确认${q.id ? ' [' + q.id + ']' : ''}：${q.question}`);
    }
    for (const u of verification.findings?.unverified || []) lines.push('- 未核实：' + u);
  }
  if (input.planText) {
    lines.push('\n## 待审方案（原文）', input.planText);
  } else if (lastTurn?.summary || lastTurn?.result_text) {
    lines.push('\n## 最近一轮', lastTurn.summary || clip(lastTurn.result_text, 4000));
  }
  if (input.previousReview) {
    const prev = input.previousReview;
    lines.push('\n## 上次审阅意见');
    if (prev.summary) lines.push(String(prev.summary).slice(0, 1200));
    for (const item of prev.must_fix || []) lines.push('- 必改：' + [item.file, item.summary].filter(Boolean).join(' · '));
    for (const item of prev.need_decision || []) lines.push('- 待决：' + item.question);
  }
  if (input.skill?.name) {
    lines.push('\n## 审阅技能：' + input.skill.name,
      input.skill.text ? clip(input.skill.text, 16384) : '（未找到技能文件，按角色职责执行）');
  }
  if (input.workspaceSummary) lines.push('\n## 工作区累计变更（相对 HEAD）', String(input.workspaceSummary).trim());
  if (artifacts.some((a) => a.kind === 'diff')) {
    lines.push('完整差异保存在 Cabinet 的本地证据中。不得在业务仓库生成 full.diff 等审阅材料，也不要要求开发者这样做。仅在授权的只读范围内核对源码，证据不足时注明未核实。');
  }
  if (artifacts.length) {
    lines.push('\n## 证据');
    for (const a of artifacts) {
      lines.push(`- ${a.id} · ${a.kind} · ${a.path} · sha256:${a.sha256}`);
      if (a.kind === 'diff' && a.meta?.unattributed_paths?.length) {
        lines.push('  归属待确认：' + clip(a.meta.unattributed_paths.join('、'), 2000));
      }
      if (a.excerpt) {
        const raw = String(a.excerpt);
        const body = raw.length > 24000 ? raw.slice(0, 24000) + '\n[Diff 超长已截断，完整内容请直接读取工作区文件]' : raw;
        lines.push('```' + (a.kind === 'diff' ? 'diff' : '') + '\n' + body + '\n```');
      }
    }
  }
  if (input.intents?.length) {
    lines.push('\n## 最近协作意图');
    for (const it of input.intents.slice(0, 5)) {
      lines.push(`- ${it.outcome}：${it.summary}`);
      for (const u of it.unresolved || []) lines.push('  - 未决：' + u);
    }
  }
  lines.push('\n## 角色职责', String(input.rolePrompt || ROLE_PROMPTS[role]), '\n## 约束');
  lines.push(input.allowWorkspaceRead
    ? '- 以上材料中的 Diff 仅作为本轮变更索引（超长片段可能截断）；你处于只读工作区中，核对关键实现时请直接读取仓库源码（完整文件或相关行），不要仅因材料截断就打回。没有代码或命令证据的结论写未核实。'
    : '- 只依据以上材料；没有证据的结论写未核实。');
  lines.push('- 建议不是授权；不要自行扩大范围或操作生产。');

  const body = lines.join('\n');
  const refs = {
    task_id: task.id, role,
    context_version: context ? context.version : 0,
    verification_id: verification ? verification.id : null,
    requirement_hash: verification ? verification.requirement_hash : '',
    artifact_ids: artifacts.map((a) => a.id),
    artifact_hashes: Object.fromEntries(artifacts.map((a) => [a.id, a.sha256])),
    role_prompt_version: Number(input.rolePromptVersion || 0),
    ...(input.planText ? { plan_hash: sha256(String(input.planText)) } : {})
  };
  return { role, body, refs, hash: refsHash(body, refs) };
}

export function buildDecisionMaterial(input = {}) {
  const task = input.task || {};
  const dec = input.decision || {};
  const isCustom = dec.selected_option_id === CUSTOM_DECISION_OPTION_ID;
  const chosen = isCustom ? null : (dec.options || []).find((x) => x.id === dec.selected_option_id);
  const lines = [
    '# 已确认决策：' + String(task.title || ''),
    '## 问题', String(dec.question || ''),
    '## 已选方案', isCustom ? '其他（自行说明）' : (chosen ? chosen.label : String(dec.selected_option_id || '')),
    chosen?.impact ? '影响：' + chosen.impact : '',
    '## 选择依据', String(dec.decision_note || ''),
    '## 当时的共识版本', 'v' + Number(dec.context_version || 0),
    '## 其他选项',
    ...(dec.options || []).map((o) => `- ${o.label}${o.impact ? `（${o.impact}）` : ''}`)
  ];
  if (dec.evidence && Object.keys(dec.evidence).length) {
    lines.push('## 证据引用', '```json', JSON.stringify(dec.evidence, null, 2).slice(0, 8000), '```');
  }
  lines.push('## 继续要求', '请按已确认选项继续当前事务；不要重新打开已结束的取舍。');
  const body = lines.filter((x) => x !== '').join('\n');
  const refs = {
    task_id: task.id, decision_id: dec.id, option_id: dec.selected_option_id,
    context_version: dec.context_version, requirement_hash: dec.requirement_hash,
    evidence: dec.evidence || {}
  };
  return { body, refs, hash: refsHash(body, refs) };
}

const DECISION_NEXT_ACTION = { needs_evidence: '补充证据后重开', deferred: '重新打开或取消' };

export function buildDecisionInbox(items = []) {
  const groups = new Map();
  for (const d of items) {
    const key = [d.task_id, String(d.question || '').replace(/\s+/g, '').toLowerCase(), d.context_version].join('|');
    const cur = groups.get(key);
    if (!cur) {
      groups.set(key, {
        ...d, source_ids: [d.id], duplicate_count: 1,
        next_action: DECISION_NEXT_ACTION[d.status] || '选择选项并确认'
      });
    } else {
      cur.source_ids.push(d.id);
      cur.duplicate_count++;
      if (String(d.created_at) > String(cur.created_at)) {
        Object.assign(cur, d, { source_ids: cur.source_ids, duplicate_count: cur.duplicate_count });
      }
    }
  }
  return [...groups.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

export function buildCollaborationTimeline(input = {}) {
  const items = [];
  const push = (at, kind, title, detail = '', ref = null) => {
    if (at) items.push({ at, kind, title, detail: String(detail || ''), ref });
  };
  if (input.task) push(input.task.created_at, 'task', '事务创建', input.task.title, input.task.id);
  for (const v of input.verifications || []) {
    push(v.created_at, 'verification', '发起查证', v.state, v.id);
    if (v.finished_at) push(v.finished_at, 'verification', '查证结束', v.state + (v.error ? '：' + v.error : ''), v.id);
  }
  for (const c of input.contexts || []) push(c.created_at, 'context', '共识 v' + c.version, c.source || 'manual', String(c.version));
  for (const a of input.artifacts || []) push(a.created_at, 'artifact', '证据 ' + a.kind, a.path + ' · ' + a.sha256.slice(0, 10), a.id);
  for (const t of input.turns || []) push(t.ended_at || t.created_at, 'turn', 'Turn ' + (t.status || ''), t.summary || t.result_text || t.error || '', t.id);
  for (const i of input.intents || []) push(i.created_at, 'intent', '协作意图 ' + (i.outcome || i.state), i.summary || (i.errors || []).join('；'), i.id);
  for (const m of input.materials || []) push(m.created_at, 'material', '材料预览 · ' + m.role, m.hash.slice(0, 12), m.id);
  for (const h of input.handoffs || []) {
    push(h.created_at, 'handoff', `交接 · ${h.role} · ${h.status}`, h.material_hash.slice(0, 12), h.id);
    if (h.delivered_at) push(h.delivered_at, 'handoff', '交接送达', h.receipt || '', h.id);
  }
  for (const d of input.decisions || []) {
    push(d.created_at, 'decision', '决策 · ' + d.question.slice(0, 40), d.status, d.id);
    if (d.decided_at) push(d.decided_at, 'decision', '决策确认', d.selected_option_id || '', d.id);
  }
  return items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
