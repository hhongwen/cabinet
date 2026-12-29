import { ruleKey, verificationQuestionId } from './plan-rules.mjs';

const str = (v) => (typeof v === 'string' ? v : '');

function ruleKeySet(rules) {
  const keys = new Set();
  const vqIds = new Set();
  for (const r of Array.isArray(rules) ? rules : []) {
    const q = str(r?.question);
    for (const k of [q ? ruleKey(q) : '', str(r?.key)]) if (k) keys.add(k);
    const vq = str(r?.verification_question_id).toLowerCase();
    if (vq) vqIds.add(vq);
  }
  return { keys, vqIds };
}

function isAnswered(keys, vqIds, item) {
  if (item && typeof item === 'object' && item.resolved === true) return true;
  if (vqIds.size) {
    const vq = verificationQuestionId(item).toLowerCase();
    if (vq && vqIds.has(vq)) return true;
  }
  const raw = str(typeof item === 'string' ? item : item?.question);
  const k = raw ? ruleKey(raw) : '';
  return !!k && keys.has(k);
}

export function planInputs({ task, context, verification, rules, previousReview } = {}) {
  const t = { ...(task || {}) };
  const v = verification && { ...verification };
  const body = str(context?.body);
  const brief = str(t.brief).trim();
  const payload = str(t.payload?.text).trim();
  if (brief && (body.includes(brief) || payload === brief)) t.brief = '';
  if (payload && (body.includes(payload) || t.brief?.includes(payload))) t.payload = { ...t.payload, text: '' };

  const { keys, vqIds } = ruleKeySet(rules);
  if (Array.isArray(v?.findings?.questions)) {
    v.findings = { ...v.findings, questions: v.findings.questions.filter((q) => !isAnswered(keys, vqIds, q)) };
  }

  const refs = (rules || [])
    .filter((r) => r.id && /^vq_[a-f0-9]{6,16}$/i.test(r.verification_question_id || ''))
    .map((r) => `- [${r.verification_question_id}] → [${r.id}] ${r.question}`);
  if (context && refs.length) {
    context = { ...context, body: [body, '', '## 已确认查证题（勿重问，同义引用保留编号，新证据改用变更流程）', ...refs].join('\n') };
  }

  if (!previousReview) return { task: t, context, verification: v, previousReview: null };
  const p = {
    ...previousReview,
    must_fix: Array.isArray(previousReview.must_fix) ? previousReview.must_fix : [],
    need_decision: (Array.isArray(previousReview.need_decision) ? previousReview.need_decision : [])
      .filter((q) => !isAnswered(keys, vqIds, q)),
    summary: '增量复核：检查本轮变化、未关闭的必改项、未回答问题与回归影响。'
  };
  delete p.optional;
  return { task: t, context, verification: v, previousReview: p };
}
