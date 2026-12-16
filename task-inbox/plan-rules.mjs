import crypto from 'node:crypto';

// 同义改写不能靠相似度替用户改口径。替代必须引用有效决定，并显式提交新答案。
export function ruleKey(question) {
  // 仅去掉明确的题号，保留小数、百分比、范围和单位。
  const cn = '[一二三四五六七八九十百千万零〇两壹贰叁肆伍陆柒捌玖拾佰仟]+';
  const ordinal = new RegExp('^(?:\\(' + cn + '\\)[、.:]?|' + cn + '[、.)]|第\\s*' + cn + '\\s*[题条项问][、.:]?)\\s*', 'u');
  return String(question ?? '').normalize('NFKC').trim().toLowerCase()
    .replace(ordinal, '').replace(/^\d+[、)]\s*/u,'').replace(/[?。!\s]+$/u,'').replace(/\s+/gu,' ');
}

// 为查证待确认项分配确定性短 ID：同一问题跨版本、跨数组下标保持一致，旧库只读兼容。
export function verificationQuestionId(item) {
  const existing = item && typeof item === 'object' ? String(item.id || '').trim() : '';
  if (existing) return existing;
  const raw = typeof item === 'string' ? item : String(item?.question || '');
  const norm = ruleKey(raw);
  return norm ? 'vq_' + crypto.createHash('sha256').update(norm).digest('hex').slice(0, 8) : '';
}

export function mergeRules(existing = [], additions = []) {
  const byKey = new Map();
  for (const row of [...existing,...additions]) {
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
    const referenced = change && rules.find(r=>r.id === change[1]);
    const rawQuestion = referenced ? change[2] : item.question;
    const vqMatch = rawQuestion.match(/^\[(vq_[a-f0-9]{6,16})\]\s*(.+)$/iu);
    const vqId = vqMatch ? vqMatch[1].toLowerCase() : '';
    const question = vqMatch ? vqMatch[2] : rawQuestion;
    const key = referenced?.key || ruleKey(question);
    const settled = rules.find(r => (vqId && r.verification_question_id === vqId)
      || r.key === key || ruleKey(r.question) === key);
    let summary;
    if (/^\[(技术|查证)\]/u.test(question)) summary = question + ' ' + item.impact;
    else if (change && (!referenced || !item.impact?.trim())) summary = '请核对变更依据和决定编号：' + question;
    else if (settled && !referenced) summary = '按已确认口径修正方案：' + settled.question + ' → ' + settled.answer;
    if (summary) {
      fixes.push({file:'',severity:'blocker',summary});
      continue;
    }
    const old = questions.get(key);
    if (old) {
      old.options = [...new Set([...old.options,...item.options])];
      old.impact = [...new Set([old.impact,item.impact].filter(Boolean))].join(' / ');
      if (vqId && !old.verification_question_id) old.verification_question_id = vqId;
    } else {
      questions.set(key, {
        ...item, question, rule_key: key,
        ...(vqId ? { verification_question_id: vqId } : {})
      });
    }
  }
  return {...review,must_fix:fixes,need_decision:[...questions.values()]};
}

export function renderRules(base, rules) {
  return [base, '', '## 方案审阅决定', ...rules.map(r => '- ' + r.question + '：' + r.answer + ' [' + r.id + ']')].join('\n');
}

// 只拆解连续且逐字可验证的历史生成段。遇到人工改写，保留原文。
export function projectLegacy(context, cards, versions = []) {
  if (!context || context.structured?.plan_rules || !/^(decision:|plan-review:|consensus$)/.test(context.source)) return context;
  let base = context.body;
  const extracted = [];
  for (let version = context.version - 1; version >= 0; version--) {
    const batch = cards.filter(c => c.status === 'resolved' && c.context_version === version && c.evidence?.plan_review_artifact_id).reverse();
    if (!batch.length) {
      // AI 重整并非用户撤回。只跨越同一需求指纹的自动整理，手工改写是硬边界。
      const at = n => versions.find(v => v.version === n);
      const before = at(version);
      const rewrite = at(version + 1);
      if (context.requirement_hash && rewrite?.source === 'consensus' && rewrite.body === base
          && rewrite.requirement_hash === context.requirement_hash && before?.requirement_hash === context.requirement_hash) {
        const prior = projectLegacy(before,cards,versions);
        extracted.unshift(...(prior.structured?.plan_rules || []));
      }
      break;
    }
    if (batch.some(c => c.requirement_hash && c.requirement_hash !== context.requirement_hash)) break;
    const rows = batch.map(c => {
      const label = c.options.find(o => o.id === c.selected_option_id)?.label;
      const note = c.decision_note?.trim() || '';
      const answer = label ? label + (note ? '（补充：' + note + '）' : '') : note;
      return {id:c.id, question:c.question, answer, version:version+1, reviewId:c.evidence.plan_review_artifact_id};
    });
    if (rows.some(r => !r.answer)) break;
    let suffix = '\n\n## 方案审阅决定\n' + rows.map(r => '- ' + r.question + '：' + r.answer).join('\n');
    if (rows.length === 1) {
      const [r] = rows;
      const [c] = batch;
      const label = c.options.find(o => o.id === c.selected_option_id)?.label;
      suffix = '\n## 决策 ' + r.id + '\n- 问题：' + r.question + '\n- 选择：' + (label || r.answer)
        + (label && c.decision_note?.trim() ? '\n- 依据：' + c.decision_note.trim() : '');
    }
    if (!base.endsWith(suffix)) break;
    base = base.slice(0,-suffix.length);
    extracted.unshift(...rows);
  }
  if (!extracted.length) return context;
  const rules = mergeRules([],extracted);
  return {...context, body:renderRules(base,rules), structured:{...context.structured,plan_base:base,plan_rules:rules}};
}
