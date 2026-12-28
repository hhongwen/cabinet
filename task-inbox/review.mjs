// review.mjs —— 2A 最小受控审理
//
// 确定性规则先拦截：授权、版本、证据、验收、预算、任务状态。
// 规则不通过时只创建待决策/阻塞案例，不调用 LLM、不自动推进、不扩大范围。

import { acceptanceReport, latestProof, satisfied } from './acceptance-report.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { requirementHash } from './verification.mjs';
import { matchesDiffVersion, readWorkspaceVersion } from './project-tests.mjs';
import { hasTestTargets, selectedTestCommand } from './project-test-config.mjs';
import { recoveryReadiness } from './recovered-commits.mjs';

export const REVIEW_STATUSES = ['waiting_decision', 'running', 'closed', 'blocked', 'paused', 'cancelled'];

function check(name, ok, reason = '') {
  return { name, ok: !!ok, reason: String(reason || '') };
}

function isCurrentDiff(artifact, context, reqHash) {
  return artifact.kind === 'diff' && artifact.check_state === 'checked'
    && (!context || Date.parse(artifact.created_at) >= Date.parse(context.created_at))
    && (artifact.meta?.context_version == null || artifact.meta.context_version === (context?.version || 0))
    && (!artifact.meta?.requirement_hash || !reqHash || artifact.meta.requirement_hash === reqHash);
}

export function evaluateReview({ task, policy, context, artifacts = [], rounds = 0, now = Date.now(),
  requirementHash: reqHash = '', currentWorkspace, project, recovered, recoveryRequired, acceptanceChecks = {}, delivery = false, acceptanceNote = '', acceptEnvironmentPending = false } = {}) {
  const checks = [];
  const active = task && !task.archived_at && !task.merged_into;
  checks.push(check('task', active, active ? '' : '任务已归档或被合并'));
  if (task?.blocked) checks.push(check('completion:dependencies', false, '还有前置任务未完成'));
  if (task?.has_children && task.subtree?.done !== task.subtree?.total) {
    checks.push(check('completion:children', false, '还有子项未完成'));
  }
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
  const diffs = currentArtifacts.filter(a => isCurrentDiff(a, context, reqHash));
  const latestDiff = diffs[0] || null;
  const acceptanceEvidence = [];
  const report = delivery ? acceptanceReport({items:policy?.acceptance_items || [], checks:acceptanceChecks,
    artifacts:currentArtifacts, diff:latestDiff, contextVersion:context?.version, note:acceptanceNote}) : [];
  for (const item of policy?.acceptance_items || []) {
    const confirmation = acceptanceChecks[item.id];
    const evidence = confirmation?.mode === 'evidence' && currentArtifacts.find(a =>
      a.id === confirmation.artifact_id && a.sha256 === confirmation.artifact_sha256 && a.check_state === 'checked');
    if (evidence) acceptanceEvidence.push(evidence.id);
    const row = report.find(r=>r.id===item.id);
    const covered = row ? satisfied(row.status) : confirmation?.mode === 'manual' || !!evidence;
    checks.push(check('acceptance:' + item.id, covered, covered ? '' : '待验收：' + item.id + ' ' + item.text + (row?.reason ? '（' + row.reason + '）' : '')));
  }
  const mapped = hasTestTargets(project);
  const isRecovery = !!latestDiff?.meta?.recovered_commits;
  const requireCabinetTest = isRecovery || mapped || policy?.require_cabinet_test === true;
  const command = selectedTestCommand(project, latestDiff?.meta?.workspace);
  const recordedTests = currentArtifacts.filter(a =>
    ['test', 'log'].includes(a.kind) && String(a.meta?.command || '').trim());
  const boundTests = latestDiff ? recordedTests.filter(a =>
    a.meta.diff_id === latestDiff.id && a.meta.diff_sha256 === latestDiff.sha256) : [];
  const currentTests = boundTests.filter(a => {
    if (a.meta.test_origin !== 'cabinet') return !requireCabinetTest;
    return !!command && a.meta.command === command && a.meta.execution?.project_id === project.id
      && (!mapped || (a.meta.execution?.workspace === latestDiff?.meta?.workspace && a.meta.execution?.cwd === latestDiff?.meta?.workspace));
  });
  const latestByCommand = new Map();
  for (const test of currentTests) {
    const key = String(test.meta.command).trim();
    if (!latestByCommand.has(key)) latestByCommand.set(key, test);
  }
  const tests = [...latestByCommand.values()].filter(a =>
    (a.meta.exitCode === 0 || a.meta.exitCode === '0')
    && (a.meta.test_origin !== 'cabinet' || (latestDiff?.meta?.after_worktree
      && a.meta.execution?.status === 'finished'
      && matchesDiffVersion(a.meta.execution, latestDiff))));
  const requireDiff = !policy || policy.require_diff !== false;
  const requireTest = requireCabinetTest || !policy || policy.require_test !== false;
  checks.push(check('evidence:diff', !requireDiff || diffs.length > 0,
    requireDiff && !diffs.length ? '缺少当前版本的已核验 Diff 证据' : ''));
  if (latestDiff?.meta?.after_worktree && (requireDiff || requireTest)) {
    const same = currentWorkspace && matchesDiffVersion(currentWorkspace, latestDiff);
    checks.push(check('evidence:workspace', same, same ? '' : '工作区版本已变化或无法核对。请重新登记变更并执行测试。'));
  }
  let testReason = '';
  if (requireTest && !tests.length) {
    testReason = '缺少绑定当前 Diff、带命令且 exitCode=0 的测试证据';
    if (currentTests.length) testReason = '当前 Diff 的测试未通过或未覆盖当前版本。请重跑测试。';
    else if (requireCabinetTest) testReason = '缺少由 Cabinet 执行、针对当前版本并通过的项目测试。';
    else if (boundTests.length) testReason = '当前 Diff 的 Cabinet 测试与项目现有配置不一致。请重跑项目测试或登记实际测试结果。';
    else if (latestDiff && recordedTests.length) testReason = '已有测试未绑定最新 Diff。请对最新改动重跑测试。';
  }
  if (mapped && !command) testReason = '未配置该仓库测试命令，或测试仓库路径已失效。请在项目设置中核对。';
  if (recoveryRequired && !isRecovery) {
    checks.push(check('evidence:recovered-manifest', false, '已有多仓库补录交付，请更新全部提交范围后重新验收'));
  }
  if (isRecovery) {
    checks.push(check('evidence:test', recovered?.testsOk, recovered?.error || (recovered?.testsOk ? '' : '所有补录仓库均须通过当前配置的隔离测试')));
    const reviewSatisfied = !!(recovered?.reviewOk || (acceptEnvironmentPending && recovered?.testsOk));
    checks.push(check('evidence:recovered-review', reviewSatisfied, reviewSatisfied ? '' : '缺少绑定全部提交及测试的实现审阅'));
  } else checks.push(check('evidence:test', !requireTest || tests.length > 0, testReason));
  if (reqHash && context && context.requirement_hash
    && context.requirement_hash !== reqHash) {
    checks.push(check('requirement', false, '当前共识不是这个需求版本'));
  }

  const maxRounds = policy ? Number(policy.max_rounds || 1) : 1;
  checks.push(check('budget:rounds', Number(rounds) < maxRounds,
    Number(rounds) >= maxRounds ? '已达到最大审理轮数' : ''));
  const maxMinutes = policy ? Number(policy.max_minutes || 120) : 120;
  const started = delivery ? now : (policy && policy.created_at ? Date.parse(policy.created_at) : now);
  checks.push(check('budget:time', now - started <= maxMinutes * 60000,
    now - started > maxMinutes * 60000 ? '超出审理时间预算' : ''));

  const ok = checks.every((c) => c.ok);
  return { ok, checks, acceptance, hasCurrentDiff: !!latestDiff,
    evidenceIds: [...new Set([...diffs, ...tests].map(a => a.id).concat(acceptanceEvidence, isRecovery ? [...(recovered?.tests || []).map(t=>t.test_id).filter(Boolean), recovered?.review_id].filter(Boolean) : []))] };
}

function reviewInputs(core, task, context = core.getTaskContext(task.id)) {
  const project = task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
  const artifacts = core.listArtifacts(task.id, { limit: 200 });
  const reqHash = project ? requirementHash(task, project, {
    filesDir: core.filesDir, imagesDir: core.imagesDir
  }) : '';
  const latest = artifacts.find(a => isCurrentDiff(a, context, reqHash));
  let currentWorkspace;
  if (latest?.meta?.workspace) {
    try { currentWorkspace = readWorkspaceVersion(latest.meta.workspace); }
    catch { /* 规则会明确提示无法核对 */ }
  }
  const recoveryRequired = core.listArtifacts(task.id,{kind:'diff',limit:200}).some(a=>a.meta?.recovered_commits);
  const recovered = latest?.meta?.recovered_commits ? recoveryReadiness(core,task,project,latest) : null;
  return { task, context, artifacts, currentWorkspace, project, requirementHash: reqHash, recovered, recoveryRequired };
}

function inspectApproval(core, inputs, review, policy, acceptanceNote = '', signedDelivery = false, acceptEnvironmentPending = false) {
  const hash = inputs.requirementHash;
  let conflict = '';
  if ((inputs.context?.version || 0) !== review.context_version) conflict = '共识版本已变化';
  else if (hash && review.requirement_hash && hash !== review.requirement_hash) conflict = '需求版本已变化';
  const evidenceIds = new Set(Object.values(review.acceptance_checks || {})
    .filter(item => item.mode === 'evidence').map(item => item.artifact_id));
  const artifacts = inputs.artifacts.filter(artifact => {
    if (!evidenceIds.has(artifact.id)) return true;
    try { readAcceptanceEvidence(core, review, artifact.id, inputs.context); return true; }
    catch { return false; }
  });
  const evaluation = evaluateReview({
    ...inputs, artifacts, policy, acceptanceChecks: review.acceptance_checks,
    rounds: Math.max(0, Number(review.rounds || 1) - 1),
    delivery: signedDelivery || !!review.usage?.autopilot, acceptanceNote, acceptEnvironmentPending
  });
  if ((review.evidence_ids || []).some(id => !artifacts.some(a => a.id === id && a.check_state === 'checked'))) {
    evaluation.checks.push(check('evidence:record', false, '审理引用的证据已不存在或未核验'));
  }
  const checks = Object.fromEntries(evaluation.checks.map(c => [c.name, c]));
  return {
    ok: !conflict && evaluation.checks.every(c => c.ok), conflict, checks,
    hasCurrentDiff: evaluation.hasCurrentDiff, evidenceIds: evaluation.evidenceIds
  };
}

export function reviewReadiness(core, task, cases, policies) {
  const active = cases.filter(r => ['waiting_decision', 'blocked', 'paused'].includes(r.status));
  if (!active.length) return {};
  const inputs = reviewInputs(core, task);
  return Object.fromEntries(active.map(r => {
    const policy = r.policy_id ? policies.find(p => p.id === r.policy_id) : policies[0];
    return [r.id, inspectApproval(core, inputs, r, policy)];
  }));
}

function readAcceptanceEvidence(core, review, artifactId, context) {
  const artifact = core.getArtifact(artifactId);
  const current = artifact && artifact.task_id === review.task_id && artifact.check_state === 'checked'
    && (!context || Date.parse(artifact.created_at) >= Date.parse(context.created_at));
  if (!current) throw new Error('请选择当前共识下本任务的已核验证据');
  const actual = crypto.createHash('sha256').update(fs.readFileSync(core.artifactPath(artifact.id))).digest('hex');
  if (actual !== artifact.sha256) throw new Error('验收证据内容已变化');
  return artifact;
}

// The delivery card and approval gate use identical per-item rules. An artifact
// offered here is eligible for human selection, not automatic proof of every item.
export function deliveryChecklist(core, task, review, items, diff) {
  if (!review || !diff) return { acceptance:items, proof_options:[] };
  const context = core.getTaskContext(task.id);
  const checks = review.acceptance_checks || {};
  const signed = review.status === 'closed';
  const artifacts = core.listArtifacts(task.id, {limit:200}).filter(a =>
    (a.kind === 'screenshot' && a.source_id === diff.source_id) ||
    (['test','log'].includes(a.kind) && a.meta?.diff_id === diff.id));
  const selected = new Set(Object.values(checks).map(c=>c.artifact_id).filter(Boolean));
  const intact = artifacts.filter(a=>{
    if (!selected.has(a.id)) return true;
    try { readAcceptanceEvidence(core,review,a.id,context); return true; }
    catch { return false; }
  });
  let current = signed || (task.delivery_id && context?.version === review.context_version
    && core.listArtifacts(task.id,{kind:'diff',limit:1})[0]?.id === diff.id);
  if (current && !signed && diff.meta?.workspace) {
    try { current = matchesDiffVersion(readWorkspaceVersion(diff.meta.workspace),diff); }
    catch { current = false; }
  }
  if (current && !signed && diff.meta?.recovered_commits) {
    const project = task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
    const proof = recoveryReadiness(core,task,project,diff);
    current = proof.testsOk && proof.reviewOk;
  }
  const acceptance = acceptanceReport({items,checks,artifacts:intact,diff:current ? diff : null,
    contextVersion:review.context_version, note:signed ? review.reason : ''});
  const proof_options = !current || signed ? [] : intact.filter(a =>
    latestProof(a,artifacts) && a.check_state === 'checked' && (a.kind === 'screenshot' ||
      (a.meta.diff_sha256 === diff.sha256 && String(a.meta.exitCode) === '0'
      && (!a.meta.execution || a.meta.execution.status === 'finished'))))
    .map(a=>({id:a.id, label:a.kind === 'screenshot' ? '截图 · ' + a.meta.name :
      (a.meta.test_origin === 'cabinet' ? '项目测试' : '登记测试') + ' · ' + String(a.meta.command || '未记录命令').slice(0,80) + ' · ' + a.created_at}));
  return {acceptance, proof_options, version_stale:!current};
}

export function setReviewAcceptance(core, id, { itemId, artifactId, mode, deliveryId, note = '' } = {}) {
  const review = core.getReviewCase(id);
  if (!review || !['waiting_decision', 'blocked'].includes(review.status)) throw new Error('当前审理不能更新验收项');
  const policy = core.listReviewPolicies(review.task_id).find(p => p.id === review.policy_id);
  if (!policy || policy.revoked_at || !policy.acceptance_items.some(item => item.id === itemId)) {
    throw new Error('验收项不存在或授权已撤销');
  }
  const task = core.getTask(review.task_id);
  if (!task || task.status === 'done' || task.runtime_state !== 'active') throw new Error('任务当前不能验收');
  const inputs = reviewInputs(core, task);
  if ((inputs.context?.version || 0) !== review.context_version
    || (inputs.requirementHash && review.requirement_hash !== inputs.requirementHash)) {
    throw new Error('审理依据已变化，请重新审理');
  }
  const delivery = !!review.usage?.autopilot;
  const diff = inputs.artifacts.find(a=>a.kind==='diff');
  if (delivery) {
    const sheet = inputs.artifacts.find(a=>a.kind==='delivery');
    if (!sheet || !deliveryId || deliveryId !== task.delivery_id || sheet.id !== deliveryId ||
        sheet.meta.review_id !== id || sheet.meta.diff_id !== diff?.id ||
        !['ready','changes_requested'].includes(sheet.meta.state)) throw new Error('交付单已变化，请重新核对');
    const versionCurrent = diff?.meta?.recovered_commits
      ? inputs.recovered?.testsOk && inputs.recovered?.reviewOk
      : inputs.currentWorkspace && matchesDiffVersion(inputs.currentWorkspace,diff);
    if (!diff || !isCurrentDiff(diff,inputs.context,inputs.requirementHash) || !versionCurrent) {
      throw new Error('当前改动已变化，请重新送审');
    }
  }
  const coverage = { ...review.acceptance_checks };
  if (mode === 'clear') delete coverage[itemId];
  else if (mode === 'manual' || mode === 'evidence' || (delivery && mode === 'waived')) {
    if (mode === 'waived' && !String(note || '').trim()) throw new Error('请填写豁免原因');
    const evidence = mode === 'evidence' ? readAcceptanceEvidence(core, review, artifactId, inputs.context) : null;
    coverage[itemId] = { mode, note: String(note || '').trim().slice(0, 1000),
      ...(delivery ? {diff_id:diff.id,diff_sha256:diff.sha256,context_version:review.context_version} : {}), confirmed_at: new Date().toISOString(),
      ...(evidence ? { artifact_id: evidence.id, artifact_sha256: evidence.sha256 } : {}) };
  } else throw new Error('请选择验收方式');
  if (delivery && mode !== 'clear') {
    const [row] = acceptanceReport({items:[{id:itemId}], checks:coverage, artifacts:inputs.artifacts,
      diff, contextVersion:review.context_version});
    if (!satisfied(row.status)) throw new Error(row.reason || '无法核验该证据');
  }
  const updated = core.updateReviewCase(id, { acceptanceChecks: coverage });
  if (mode !== 'clear' && policy.auto_close && !review.usage?.autopilot && inspectApproval(core, inputs, updated, policy).ok) {
    return decideReview(core, id, { decision: 'approve', note: '逐项验收与审理规则已通过' });
  }
  return updated;
}

export function startReview(core, taskId, opts = {}) {
  const task = core.getTask(taskId);
  if (!task) throw new Error('任务不存在: ' + taskId);
  if (task.status === 'done') throw new Error('任务已完成，重新开启任务后可以再次审理');
  const policy = opts.policyId
    ? core.listReviewPolicies(taskId).find((p) => p.id === opts.policyId)
    : core.latestReviewPolicy(taskId);
  const inputs = reviewInputs(core, task);
  const { context, requirementHash: ctxHash } = inputs;
  const latest = core.listReviewCases(taskId).find(review => review.policy_id === (policy?.id || null));
  const reusable = opts.delivery && latest?.usage?.autopilot && latest.status === 'waiting_decision'
    && latest.context_version === (context?.version || 0) && latest.requirement_hash === ctxHash;
  const rounds = opts.delivery ? 0 : Number(latest?.rounds || 0);
  const evaluation = evaluateReview({ ...inputs, policy, rounds, delivery: !!opts.delivery });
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
  } else if (policy.auto_close && !opts.delivery && !inputs.recoveryRequired) {
    status = 'closed';
    decision = 'approved';
    reason = '确定性规则通过且授权自动结案';
  } else {
    status = 'waiting_decision';
    reason = '确定性规则通过，需要人工确认';
  }

  return core.conn().tx(() => {
    const checks = Object.fromEntries(evaluation.checks.map(c => [c.name, c]));
    if (reusable) {
      const review = core.updateReviewCase(latest.id, {
        status, checks, evidenceIds: evaluation.evidenceIds, reason,
        ...(opts.delivery && inputs.recoveryRequired ? {usage:{...latest.usage,autopilot:true}} : {})
      });
      return { review, evaluation, policy, context };
    }
    const review = core.createReviewCase({
      taskId, policyId: policy ? policy.id : null, policyVersion: policy ? policy.version : 0,
      requirementHash: hash, contextVersion: context ? context.version : 0,
      status, checks,
      evidenceIds: evaluation.evidenceIds, acceptance: evaluation.acceptance,
      decision, reason, rounds: rounds + 1,
      startedAt: status === 'closed' ? new Date().toISOString() : null,
      closedAt: status === 'closed' ? new Date().toISOString() : null
    });
    if (opts.delivery) core.updateReviewCase(review.id, { usage: { autopilot: true } });
    if (status === 'closed') core.completeFromReview(review.id);
    return { review, evaluation, policy, context };
  });
}

export function signOffDelivery(core, id, note = '已确认交付单及验收标准', { acceptEnvironmentPending = false } = {}) {
  return core.conn().tx(() => {
    const review = core.getReviewCase(id);
    if (!review || review.status !== 'waiting_decision') throw new Error('当前交付单无法签字');
    // A signature never fabricates item confirmations. Recheck the saved choices inside this transaction.
    return decideReview(core, id, { decision: 'approve', note, signedDelivery: true, acceptEnvironmentPending });
  });
}

export function decideReview(core, id, { decision, note = '', signedDelivery = false, acceptEnvironmentPending = false } = {}) {
  const review = core.getReviewCase(id);
  if (!review) throw new Error('审理案例不存在: ' + id);
  if (['closed', 'cancelled', 'superseded'].includes(review.status)) {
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
  let approval;
  if (decision === 'approve') {
    if (signedDelivery && !policy?.acceptance_items?.length) throw new Error('缺少验收项，请重新生成交付单');
    if ((review.usage?.autopilot || reviewInputs(core, task, ctx).recoveryRequired) && !signedDelivery) throw new Error('请在交付批阅单确认验收');
    // 人工确认也不能把「点按钮的时刻」当成结案依据：重新算当前需求版本，
    // 再用当前证据跑一遍确定性规则。旧证据、失败日志或撤权都不能结案。
    approval = inspectApproval(core, reviewInputs(core, task, ctx), review, policy, note, signedDelivery, acceptEnvironmentPending);
    if (approval.conflict) {
      core.updateReviewCase(id, {
        status: 'superseded', decision: 'superseded', reason: approval.conflict
      });
      throw new Error('需求版本已变化，不能按旧案例结案');
    }
    if (!approval.ok) {
      const reason = Object.values(approval.checks).filter(c => !c.ok).map(c => c.reason).join('；');
      core.updateReviewCase(id, {
        status: 'waiting_decision',
        checks: approval.checks,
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
  return core.conn().tx(() => {
    const updated = core.updateReviewCase(id, {
      status, decision: final,
      reason: String(note || ''),
      checks: approval?.checks,
      evidenceIds: approval?.evidenceIds,
      closedAt: status === 'closed' ? new Date().toISOString() : null
    });
    if (status === 'closed') core.completeFromReview(id);
    return updated;
  });
}
