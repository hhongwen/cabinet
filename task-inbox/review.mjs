// review.mjs —— 2A 最小受控审理
//
// 确定性规则先拦截：授权、版本、证据、验收、预算、任务状态。
// 规则不通过时只创建待决策/阻塞案例，不调用 LLM、不自动推进、不扩大范围。

import crypto from 'node:crypto';
import { requirementHash } from './verification.mjs';

export const REVIEW_STATUSES = ['waiting_decision', 'running', 'closed', 'blocked', 'paused', 'cancelled'];

function check(name, ok, reason = '') {
  return { name, ok: !!ok, reason: String(reason || '') };
}

export function evaluateReview({ task, policy, context, artifacts = [], rounds = 0, now = Date.now(), requirementHash: reqHash = '' } = {}) {
  const checks = [];
  const active = task && !task.archived_at && !task.merged_into;
  checks.push(check('task', active, active ? '' : '任务已归档或被合并'));
  const runtimeActive = String(task && task.runtime_state || 'active') === 'active';
  checks.push(check('runtime', runtimeActive, runtimeActive ? '' : '任务已暂停或人工接管'));
  checks.push(check('authorization', !!(policy && !policy.revoked_at),
    policy ? (policy.revoked_at ? '审理授权已撤销' : '') : '没有审理授权'));

  const ctxOk = !!(context && context.version > 0);
  checks.push(check('version', ctxOk, ctxOk ? '' : '没有可引用的当前共识版本'));

  const acceptance = String((policy && policy.acceptance) || '').trim();
  checks.push(check('acceptance', !!acceptance, acceptance ? '' : '没有固定验收标准'));

  // 证据必须晚于当前共识（旧版本的 diff 不能拿来结案），测试证据必须有
  // 明确命令和 exitCode=0，不能靠一份写着 FAIL 的日志冒充通过。
  const ctxAt = context ? Date.parse(context.created_at) : 0;
  const currentArtifacts = (artifacts || []).filter((a) =>
    !ctxAt || (Date.parse(a.created_at) >= ctxAt));
  const diffs = currentArtifacts.filter((a) =>
    a.kind === 'diff' && a.check_state === 'checked');
  const latestDiff = diffs[0] || null; // listArtifacts 按时间倒序
  const tests = currentArtifacts.filter((a) => {
    if (!['test', 'log'].includes(a.kind)) return false;
    if (!a.meta || Number(a.meta.exitCode) !== 0 || !String(a.meta.command || '').trim()) return false;
    // 测试必须针对当前最新这份 Diff；出现更新的 Diff 后旧测试不能结案。
    return !!latestDiff
      && String(a.meta.diff_id || '') === latestDiff.id
      && String(a.meta.diff_sha256 || '') === latestDiff.sha256;
  });
  const requireDiff = !policy || policy.require_diff !== false;
  const requireTest = !policy || policy.require_test !== false;
  checks.push(check('evidence:diff', !requireDiff || diffs.length > 0,
    requireDiff && !diffs.length ? '缺少当前版本的已核验 Diff 证据' : ''));
  checks.push(check('evidence:test', !requireTest || tests.length > 0,
    requireTest && !tests.length ? '缺少绑定当前 Diff、带命令且 exitCode=0 的测试证据' : ''));
  if (reqHash && context && context.requirement_hash
    && context.requirement_hash !== reqHash) {
    checks.push(check('requirement', false, '当前共识不是这个需求版本'));
  }

  const maxRounds = policy ? Number(policy.max_rounds || 1) : 1;
  checks.push(check('budget:rounds', Number(rounds) < maxRounds,
    Number(rounds) >= maxRounds ? '已达到最大审理轮数' : ''));
  const maxMinutes = policy ? Number(policy.max_minutes || 120) : 120;
  const started = policy && policy.created_at ? Date.parse(policy.created_at) : now;
  checks.push(check('budget:time', now - started <= maxMinutes * 60000,
    now - started > maxMinutes * 60000 ? '超出审理时间预算' : ''));

  const ok = checks.every((c) => c.ok);
  return { ok, checks, acceptance, evidenceIds: [...diffs, ...tests].map((a) => a.id) };
}

export function startReview(core, taskId, opts = {}) {
  const task = core.getTask(taskId);
  if (!task) throw new Error('任务不存在: ' + taskId);
  const policy = opts.policyId
    ? core.listReviewPolicies(taskId).find((p) => p.id === opts.policyId)
    : core.latestReviewPolicy(taskId);
  const project = task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
  const ctxHash = project ? requirementHash(task, project, {
    filesDir: core.filesDir, imagesDir: core.imagesDir
  }) : '';
  const context = core.getTaskContext(taskId);
  const artifacts = core.listArtifacts(taskId, 200);
  const latest = core.latestReviewCase(taskId);
  const rounds = latest ? Number(latest.rounds || 0) : 0;
  const evaluation = evaluateReview({
    task, policy, context, artifacts, rounds, requirementHash: ctxHash
  });
  const hash = ctxHash || (() => {
    try {
      return crypto.createHash('sha256').update(JSON.stringify({
        task: task.id, policy: policy && policy.id, context: context && context.version,
        artifacts: evaluation.evidenceIds
      })).digest('hex').slice(0, 32);
    } catch { return ''; }
  })();

  let status = 'waiting_decision';
  let decision = '';
  let reason = evaluation.checks.filter((c) => !c.ok).map((c) => c.reason).filter(Boolean).join('；');
  if (!evaluation.ok) {
    status = (policy && policy.revoked_at) ? 'blocked' : 'waiting_decision';
  } else if (policy.auto_close) {
    status = 'closed';
    decision = 'approved';
    reason = '确定性规则通过且授权自动结案';
  } else {
    status = 'waiting_decision';
    reason = '确定性规则通过，需要人工确认';
  }

  const review = core.createReviewCase({
    taskId, policyId: policy ? policy.id : null, policyVersion: policy ? policy.version : 0,
    requirementHash: hash, contextVersion: context ? context.version : 0,
    status, checks: Object.fromEntries(evaluation.checks.map((c) => [c.name, c])),
    evidenceIds: evaluation.evidenceIds, acceptance: evaluation.acceptance,
    decision, reason, rounds: rounds + 1,
    startedAt: status === 'closed' ? new Date().toISOString() : null,
    closedAt: status === 'closed' ? new Date().toISOString() : null
  });
  return { review, evaluation, policy, context };
}

export function decideReview(core, id, { decision, note = '' } = {}) {
  const review = core.getReviewCase(id);
  if (!review) throw new Error('审理案例不存在: ' + id);
  if (review.status === 'closed' || review.status === 'cancelled') {
    throw new Error('审理已结束');
  }
  const task = core.getTask(review.task_id);
  if (!task) throw new Error('任务不存在');
  if (['paused', 'taken_over'].includes(task.runtime_state)) {
    throw new Error('任务已暂停或人工接管，不能继续审理');
  }
  const policy = review.policy_id
    ? core.listReviewPolicies(review.task_id).find((p) => p.id === review.policy_id)
    : core.latestReviewPolicy(review.task_id);
  if (policy && policy.revoked_at) {
    core.updateReviewCase(id, { status: 'blocked', reason: '审理授权已撤销' });
    throw new Error('审理授权已撤销');
  }
  const ctx = core.getTaskContext(review.task_id);
  if ((ctx ? ctx.version : 0) !== review.context_version) {
    core.updateReviewCase(id, { status: 'superseded', decision: 'superseded', reason: '共识版本已变化' });
    throw new Error('审理依据已变化，不能继续确认');
  }
  if (!['approve', 'reject', 'needs_evidence', 'pause', 'resume', 'cancel'].includes(decision)) {
    throw new Error('未知人工决定: ' + decision);
  }
  if (decision === 'approve') {
    // 人工确认也不能把「点按钮的时刻」当成结案依据：重新算当前需求版本，
    // 再用当前证据跑一遍确定性规则。旧证据、失败日志或撤权都不能结案。
    const project = task.project_id
      ? core.getProject(task.project_id)
      : core.findProject(task.project);
    const currentHash = project ? requirementHash(task, project, {
      filesDir: core.filesDir, imagesDir: core.imagesDir
    }) : '';
    if (review.requirement_hash && currentHash && currentHash !== review.requirement_hash) {
      core.updateReviewCase(id, {
        status: 'superseded', decision: 'superseded', reason: '需求版本已变化'
      });
      throw new Error('需求版本已变化，不能按旧案例结案');
    }
    const artifacts = core.listArtifacts(review.task_id, 200);
    const evaluation = evaluateReview({
      task, policy, context: ctx, artifacts,
      rounds: Math.max(0, Number(review.rounds || 1) - 1),
      requirementHash: currentHash
    });
    const missing = (review.evidence_ids || []).filter((eid) =>
      !artifacts.some((a) => a.id === eid && a.check_state === 'checked'));
    if (!evaluation.ok || missing.length) {
      const reason = evaluation.checks.filter((c) => !c.ok)
        .map((c) => c.reason).filter(Boolean)
        .concat(missing.length ? ['审理引用的证据已不存在或未核验'] : [])
        .join('；');
      core.updateReviewCase(id, {
        status: 'waiting_decision',
        checks: Object.fromEntries(evaluation.checks.map((c) => [c.name, c])),
        reason: '结案前复核未通过：' + reason
      });
      throw new Error('结案前复核未通过：' + reason);
    }
  }
  let status = review.status;
  let final = '';
  if (decision === 'approve') { status = 'closed'; final = 'approved'; }
  else if (decision === 'reject') { status = 'blocked'; final = 'rejected'; }
  else if (decision === 'needs_evidence') { status = 'waiting_decision'; final = 'needs_evidence'; }
  else if (decision === 'pause') { status = 'paused'; final = 'paused'; }
  else if (decision === 'resume') { status = 'waiting_decision'; final = 'resumed'; }
  else { status = 'cancelled'; final = 'cancelled'; }
  return core.updateReviewCase(id, {
    status, decision: final,
    reason: String(note || ''),
    closedAt: status === 'closed' ? new Date().toISOString() : null
  });
}
