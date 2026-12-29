import crypto from 'node:crypto';

const CN_NUM = '[一二三四五六七八九十百千万零〇两壹贰叁肆伍陆柒捌玖拾佰仟]+';
const CN_ORDINAL = new RegExp(`^(?:\\(${CN_NUM}\\)[、.:]?|${CN_NUM}[、.)]|第\\s*${CN_NUM}\\s*[题条项问][、.:]?)\\s*`, 'u');

export function ruleKey(question) {
  return String(question ?? '').normalize('NFKC').trim().toLowerCase()
    .replace(CN_ORDINAL, '').replace(/^\d+[、)]\s*/u, '').replace(/[?。!\s]+$/u, '').replace(/\s+/gu, ' ');
}

export function verificationQuestionId(item) {
  const existing = item && typeof item === 'object' ? String(item.id || '').trim() : '';
  if (existing) return existing;
  const norm = ruleKey(typeof item === 'string' ? item : String(item?.question || ''));
  return norm ? 'vq_' + crypto.createHash('sha256').update(norm).digest('hex').slice(0, 8) : '';
}

export function mergeRules(existing = [], additions = []) {
  const byKey = new Map();
  for (const row of [...existing, ...additions]) {
    const key = row.key || ruleKey(row.question) || row.id;
    const old = byKey.get(key);
    if (old && (old.id === row.id || old.version > row.version)) continue;
    const vqId = row.verification_question_id || old?.verification_question_id || '';
    byKey.set(key, {
      ...row, key,
      ...(vqId ? { verification_question_id: vqId } : {}),
      supersedes: old ? [...(old.supersedes || []), old.id] : row.supersedes || []
    });
  }
  return [...byKey.values()];
}

export function routeReview(review, rules = []) {
  if (review.parse_failed) return review;
  const fixes = [...review.must_fix];
  const questions = new Map();
  for (const item of review.need_decision) {
    const change = item.question.match(/^\[变更:([^\]]+)\]\s*(.+)$/u);
    const referenced = change && rules.find((r) => r.id === change[1]);
    const rawQuestion = referenced ? change[2] : item.question;
    const vqMatch = rawQuestion.match(/^\[(vq_[a-f0-9]{6,16})\]\s*(.+)$/iu);
    const vqId = vqMatch ? vqMatch[1].toLowerCase() : '';
    const question = vqMatch ? vqMatch[2] : rawQuestion;
    const key = referenced?.key || ruleKey(question);
    const settled = rules.find((r) => (vqId && r.verification_question_id === vqId)
      || r.key === key || ruleKey(r.question) === key);
    const summary = /^\[(技术|查证)\]/u.test(question) ? `${question} ${item.impact}`
      : (change && (!referenced || !item.impact?.trim())) ? '请核对变更依据和决定编号：' + question
      : (settled && !referenced) ? `按已确认口径修正方案：${settled.question} → ${settled.answer}`
      : '';
    if (summary) {
      fixes.push({ file: '', severity: 'blocker', summary });
      continue;
    }
    const old = questions.get(key);
    if (old) {
      old.options = [...new Set([...old.options, ...item.options])];
      old.impact = [...new Set([old.impact, item.impact].filter(Boolean))].join(' / ');
      if (vqId && !old.verification_question_id) old.verification_question_id = vqId;
    } else {
      questions.set(key, { ...item, question, rule_key: key, ...(vqId ? { verification_question_id: vqId } : {}) });
    }
  }
  return { ...review, must_fix: fixes, need_decision: [...questions.values()] };
}

export function renderRules(base, rules) {
  return [base, '', '## 方案审阅决定', ...rules.map((r) => `- ${r.question}：${r.answer} [${r.id}]`)].join('\n');
}

export function projectLegacy(context, cards, versions = []) {
  if (!context || context.structured?.plan_rules || !/^(decision:|plan-review:|consensus$)/.test(context.source)) return context;
  let base = context.body;
  const extracted = [];
  for (let version = context.version - 1; version >= 0; version--) {
    const batch = cards.filter((c) => c.status === 'resolved' && c.context_version === version && c.evidence?.plan_review_artifact_id).reverse();
    if (!batch.length) {
      const before = versions.find((v) => v.version === version);
      const rewrite = versions.find((v) => v.version === version + 1);
      if (context.requirement_hash && rewrite?.source === 'consensus' && rewrite.body === base
        && rewrite.requirement_hash === context.requirement_hash && before?.requirement_hash === context.requirement_hash) {
        extracted.unshift(...(projectLegacy(before, cards, versions).structured?.plan_rules || []));
      }
      break;
    }
    if (batch.some((c) => c.requirement_hash && c.requirement_hash !== context.requirement_hash)) break;
    const rows = batch.map((c) => {
      const label = c.options.find((o) => o.id === c.selected_option_id)?.label;
      const note = c.decision_note?.trim() || '';
      const answer = label ? label + (note ? `（补充：${note}）` : '') : note;
      return { id: c.id, question: c.question, answer, version: version + 1, reviewId: c.evidence.plan_review_artifact_id };
    });
    if (rows.some((r) => !r.answer)) break;
    let suffix = '\n\n## 方案审阅决定\n' + rows.map((r) => `- ${r.question}：${r.answer}`).join('\n');
    if (rows.length === 1) {
      const [r] = rows;
      const [c] = batch;
      const label = c.options.find((o) => o.id === c.selected_option_id)?.label;
      suffix = `\n## 决策 ${r.id}\n- 问题：${r.question}\n- 选择：${label || r.answer}`
        + (label && c.decision_note?.trim() ? '\n- 依据：' + c.decision_note.trim() : '');
    }
    if (!base.endsWith(suffix)) break;
    base = base.slice(0, -suffix.length);
    extracted.unshift(...rows);
  }
  if (!extracted.length) return context;
  const rules = mergeRules([], extracted);
  return { ...context, body: renderRules(base, rules), structured: { ...context.structured, plan_base: base, plan_rules: rules } };
}
