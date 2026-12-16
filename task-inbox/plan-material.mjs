// plan-material.mjs — Cabinet P0 增量审阅：整备 buildMaterialPreview 输入的纯函数。
// 只浅拷贝并替换被去重/过滤的字段，不改写任何入参对象。
import { ruleKey, verificationQuestionId } from './plan-rules.mjs';

const str = (v) => (typeof v === 'string' ? v : '');

// 规则命中键集：问题原文经 ruleKey 确定性归一后精确比对，不同问法不猜测；
// rule.key 与 ruleKey(rule.question) 同为该规则的既定键，一并纳入。
const ruleKeySet = (rules) => {
  const keys = new Set();
  const vqIds = new Set();
  for (const r of Array.isArray(rules) ? rules : []) {
    const q = str(r?.question);
    for (const k of [q ? ruleKey(q) : '', str(r?.key)]) if (k) keys.add(k);
    const vq = str(r?.verification_question_id).toLowerCase();
    if (vq) vqIds.add(vq);
  }
  return { keys, vqIds };
};

// 兼容字符串或 {question,...} 两种条目形态；空问题不参与比对。
const isAnswered = (keys, vqIds, item) => {
  if (item && typeof item === 'object' && item.resolved === true) return true;
  if (vqIds.size) {
    const vq = verificationQuestionId(item).toLowerCase();
    if (vq && vqIds.has(vq)) return true;
  }
  const raw = str(typeof item === 'string' ? item : item?.question);
  if (!raw) return false;
  const k = ruleKey(raw);
  return !!k && keys.has(k);
};

export function planInputs({ task, context, verification, rules, previousReview } = {}) {
  const t = { ...(task || {}) };
  const v = verification && {...verification};
  const body = str(context?.body);
  const brief = str(t.brief).trim();
  const payload = str(t.payload?.text).trim();
  if (brief && (body.includes(brief) || payload === brief)) t.brief = '';
  if (payload && (body.includes(payload) || t.brief?.includes(payload))) {
    t.payload = {...t.payload, text:''};
  }

  // 已被规则回答或已按稳定编号关联的问题移出 findings.questions；facts / unverified 等其余字段原样保留。
  const { keys, vqIds } = ruleKeySet(rules);
  if (Array.isArray(v?.findings?.questions)) {
    v.findings = { ...v.findings, questions: v.findings.questions.filter((q) => !isAnswered(keys, vqIds, q)) };
  }

  // 已解决题已从待确认列表移除，复核仍需看到引用编号。仅附在发送副本中。
  const refs = (rules || []).filter(r => r.id && /^vq_[a-f0-9]{6,16}$/i.test(r.verification_question_id || ''))
    .map(r => '- [' + r.verification_question_id + '] → [' + r.id + '] ' + r.question);
  if (context && refs.length) {
    context = {...context, body:[body, '', '## 已确认查证题（勿重问，同义引用保留编号，新证据改用变更流程）', ...refs].join('\n')};
  }

  // 上一轮审阅：移除过期历史摘要与 optional，只留技术必改和未被规则回答的问题，
  // 摘要槽位改为明确的增量复核指令。
  if (!previousReview) return {task:t, context, verification:v, previousReview:null};
  const p = {...previousReview};
  delete p.optional;
  p.must_fix = Array.isArray(p.must_fix) ? p.must_fix : [];
  p.need_decision = (Array.isArray(p.need_decision) ? p.need_decision : [])
    .filter((q) => !isAnswered(keys, vqIds, q));
  p.summary = '增量复核：检查本轮变化、未关闭的必改项、未回答问题与回归影响。';

  return { task: t, context, verification: v, previousReview: p };
}
