// recall.mjs —— C4 独立 Session 复述验收
//
// 不是让原 Session 自评，而是给一个未参与的只读 Session 一份固定材料，
// 要求它独立复述目标、现状、验收、证据和待决问题，再与人工 ground truth 对照。
// 这里提供提示词、解析和覆盖检查；真实运行由 validate-recall.mjs 执行。

import { jsonObject } from './collaboration.mjs';

export function buildRecallPrompt(material) {
  return [
    '你是一个未参与这项事务的独立复核者。只根据下面这份固定材料复述，不要使用外部知识，不要修改文件。',
    '如果材料没有说清楚，就写“材料未说明”，不要猜。',
    '',
    String(material || ''),
    '',
    '只输出一个 JSON 对象，不要 markdown 代码块：',
    '{"goal":"目标","status":"当前现状/进展","acceptance":["验收标准"],',
    '"evidence":["证据引用"],"unresolved":["仍需确认的问题"]}'
  ].join('\n');
}

export function parseRecall(text) {
  const raw = String(text || '').trim();
  const parsed = jsonObject(raw);
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, raw, errors: ['没有可解析的 JSON'], recall: null };
  }
  const recall = {
    goal: String(parsed.goal || '').trim().slice(0, 4000),
    status: String(parsed.status || '').trim().slice(0, 4000),
    acceptance: (Array.isArray(parsed.acceptance) ? parsed.acceptance : [])
      .map(String).map((x) => x.trim()).filter(Boolean).slice(0, 20),
    evidence: (Array.isArray(parsed.evidence) ? parsed.evidence : [])
      .map(String).map((x) => x.trim()).filter(Boolean).slice(0, 30),
    unresolved: (Array.isArray(parsed.unresolved) ? parsed.unresolved : [])
      .map(String).map((x) => x.trim()).filter(Boolean).slice(0, 20)
  };
  const errors = [];
  if (!recall.goal) errors.push('goal 为空');
  if (!recall.status) errors.push('status 为空');
  if (!recall.acceptance.length) errors.push('acceptance 为空');
  return { ok: errors.length === 0, raw, errors, recall };
}

/**
 * 与人工 ground truth 对照。expected 可以是：
 * { goal, status, acceptance: [...], evidence: [...], unresolved: [...] }
 * 只做可解释的覆盖检查，不做语义评分；false 表示复述没有覆盖该点。
 */
export function scoreRecall(actual, expected = {}) {
  const a = actual || {};
  const textOf = (x) => Array.isArray(x) ? x.join(' ') : String(x || '');
  const norm = (x) => String(x || '').replace(/\s+/g, '').toLowerCase();
  const has = (expectedText, actualText) => {
    const e = norm(expectedText);
    if (!e) return true;
    const a = norm(actualText);
    return a.includes(e) || e.includes(a);
  };
  const checks = {};
  if (expected.goal) checks.goal = has(expected.goal, a.goal);
  if (expected.status) checks.status = has(expected.status, a.status);
  for (const x of expected.acceptance || []) checks['acceptance:' + x.slice(0, 40)] = has(x, textOf(a.acceptance));
  for (const x of expected.evidence || []) checks['evidence:' + x.slice(0, 40)] = has(x, textOf(a.evidence));
  for (const x of expected.unresolved || []) checks['unresolved:' + x.slice(0, 40)] = has(x, textOf(a.unresolved));
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  return { ok: failed.length === 0, checks, failed };
}
