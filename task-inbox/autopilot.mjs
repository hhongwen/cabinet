import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseReviewResult, REVIEW_OUTPUT } from './collaboration.mjs';
import { matchesDiffVersion, readWorkspaceVersion, runProjectTest } from './project-tests.mjs';
import { signOffDelivery, startReview } from './review.mjs';
import { authorizationSnapshot, requirementHash } from './verification.mjs';

const message = err => String(err?.message || err || '').slice(0, 500);
const excerpt = (value, max = 800) => String(value || '').trim().slice(0, max);

function acceptanceItems(body) {
  const lines = String(body || '').split('\n');
  const header = lines.findIndex(line => /^#{1,6}\s*验收标准\s*[：:]?\s*$/.test(line.trim()));
  const items = [];
  for (const line of header === -1 ? [] : lines.slice(header + 1)) {
    if (/^\s*#+\s/.test(line)) break;
    const text = line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|\[[ xX]\]\s*)+/, '').trim();
    if (text) items.push(text.slice(0, 500));
    if (items.length === 30) break;
  }
  return items.length ? items : ['交付符合当前需求共识'];
}

function gitPath(label) {
  let value = label.replace(/\t$/, '');
  if (value.startsWith('"') && value.endsWith('"')) {
    const escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
    value = value.slice(1, -1).replace(/\\([0-7]{3}|[abtnvfr"\\])/g, (_, code) =>
      String.fromCharCode(escapes[code] ?? Number.parseInt(code, 8)));
    value = Buffer.from(value, 'latin1').toString('utf8');
  }
  return value.replace(/^[ab]\//, '');
}

function diffFiles(body) {
  const files = new Map();
  for (const section of body.split(/(?=^diff --git |^### (?:工作区|暂存区)内容$)/m)) {
    if (!section.startsWith('diff --git ')) continue;
    const firstHunk = section.search(/^@@/m);
    const header = firstHunk === -1 ? section : section.slice(0, firstHunk);
    const target = header.match(/^\+\+\+ ([^\n]+)/m)?.[1];
    const source = header.match(/^--- ([^\n]+)/m)?.[1];
    const firstLine = header.split('\n')[0];
    const label = (target && target !== '/dev/null' ? target : source)
      || firstLine.match(/ ("b\/.*")$/)?.[1] || firstLine.split(' b/').at(-1);
    const file = gitPath(label);
    const lines = firstHunk === -1 ? [] : section.slice(firstHunk).split('\n');
    const entry = files.get(file) || { file, additions: 0, deletions: 0, diff: '' };
    entry.additions += lines.filter(line => line.startsWith('+')).length;
    entry.deletions += lines.filter(line => line.startsWith('-')).length;
    entry.diff += section;
    files.set(file, entry);
  }
  return [...files.values()];
}

export function createAutopilot({ core, runner, verifyQueue, currentVerification, reviewMaterial }) {
  const live = new Map();
  const jobs = new Map();
  let revision = 0;
  let closed = false;

  function projectFor(task) {
    return task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
  }

  function hash(task, project) {
    return project ? requirementHash(task, project, { filesDir: core.filesDir, imagesDir: core.imagesDir }) : '';
  }

  function setLive(id, stage, text, files = []) {
    const previous = live.get(id);
    if (previous?.stage === stage && previous.text === text && previous.files.join('\0') === files.join('\0')) return;
    live.set(id, { stage, text, files, updated_at: new Date().toISOString() });
    revision++;
  }

  function clearLive(id) { if (live.delete(id)) revision++; }

  function checkTask(id) {
    const task = core.getTask(id);
    if (!task) throw new Error('任务不存在');
    if (task.archived_at || task.merged_into || task.status === 'done' || task.runtime_state !== 'active') {
      throw new Error('当前任务不能继续执行');
    }
    return task;
  }

  function begin(id, work) {
    if (closed || jobs.has(id)) throw new Error('任务已有后台操作正在执行');
    const controller = new AbortController();
    const job = { controller, turnId: null, chain: false };
    jobs.set(id, job);
    job.done = Promise.resolve().then(() => work(job)).catch(err => {
      if (!closed && !job.controller.signal.aborted) setLive(id, 'blocked', message(err));
    }).finally(() => { jobs.delete(id); });
    return job.done;
  }

  function checkJob(taskId, job, { chain = false } = {}) {
    job.controller.signal.throwIfAborted();
    const task = checkTask(taskId);
    if (chain && task.autopilot === false) throw new Error('此卡已关闭自动接力');
    return task;
  }

  function targetSession(task, project, role, { model, agent, readonly = false, dir } = {}) {
    const defaults = core.resolveRoleDefaults(project, role, agent);
    const kind = agent || defaults.agent || 'opencode';
    const defaultDir = project?.dirs?.find(item => item.primary) || project?.dirs?.[0];
    const workingDirectory = dir || defaultDir?.path;
    if (!workingDirectory || !path.isAbsolute(workingDirectory)) throw new Error('请先配置项目源目录');
    const pickedModel = model === undefined ? (defaults.model || null) : excerpt(model, 200) || null;
    const existing = core.listSessions(task.id).filter(session => session.role === role && session.agent === kind
      && session.working_directory === workingDirectory && session.model === pickedModel
      && (!readonly || session.read_only) && session.status !== 'unknown').at(-1);
    return existing || core.createSession({ taskId: task.id, role, agent: kind,
      workingDirectory, model: pickedModel, readOnly: readonly });
  }

  function startTurn(job, session, text, options = {}) {
    const started = runner.start({ sessionId: session.id, text, ...options });
    job.turnId = started.turn.id;
    started.done.catch(() => {});
    return started;
  }

  function dispatch(id, input = {}) {
    const task = checkTask(id);
    const role = input.role || 'dev';
    if (!['dev', 'plan'].includes(role)) throw new Error('交办角色必须是开发或规划');
    const project = projectFor(task);
    if (!project?.dirs?.length || project.archived_at) throw new Error('请先配置可用的项目源目录');
    if (task.blocked) throw new Error('请先完成前置任务');
    if (core.listSessions(id).some(session => core.openTurn(session.id))) throw new Error('任务已有会话正在执行');
    const answers = (Array.isArray(input.answers) ? input.answers : []).slice(0, 20).flatMap(item => {
      const question = excerpt(item?.question, 1200);
      const answer = excerpt(item?.answer, 1000);
      return question && answer ? [{ question, answer }] : [];
    });
    const note = excerpt(input.note, 5000);
    const planTurn = input.planTurnId ? core.getTurn(input.planTurnId) : null;
    if (input.planTurnId && (!planTurn || planTurn.status !== 'completed'
      || !core.listSessions(id).some(s => s.role === 'plan' && s.id === planTurn.session_id))) {
      throw new Error('请选择本任务已完成的规划');
    }
    const done = begin(id, async job => {
      await (typeof input.classified === 'function' ? input.classified() : input.classified);
      let current = checkJob(id, job);
      const verificationStatus = currentVerification(current);
      let verified = verificationStatus.valid;
      const inProgress = verificationStatus.verification;
      if (verifyQueue && !verified && authorizationSnapshot(projectFor(current)).enabled && current.verify_auto !== false
        && (input.fastTrack || ['pending', 'running'].includes(inProgress?.state))) {
        setLive(id, 'verifying', '查证仓库中');
        const verification = verifyQueue.enqueue(id);
        if (verification.done) await verification.done;
        current = checkJob(id, job);
        verified = currentVerification(current).valid;
        if (!verified) throw new Error(verification.reason || '查证未完成，请人工核对后重新交办');
      }
      const ctx = core.getTaskContext(id);
      const facts = (verified?.findings?.facts || []).map(f => '- ' + f.claim + '（' + f.path + '）');
      const body = [
        ctx?.body || current.brief || current.payload?.text || current.title,
        answers.length ? '## 已确认的澄清\n' + answers.map(item => '- ' + item.question + ' → ' + item.answer).join('\n') : '',
        note ? '## 补充说明\n' + note : '',
        facts.length && !planTurn ? '## 仓库查证\n' + facts.join('\n') : '',
        planTurn ? '## 已采纳的方案\n' + excerpt(planTurn.result_text || planTurn.summary, 12000) : ''
      ].filter(Boolean).join('\n\n');
      const currentProject = projectFor(current);
      const session = core.conn().tx(() => {
        const target = targetSession(current, currentProject, role, { model: input.model });
        if (verified && !verified.user_decision) {
          core.setVerificationDecision(verified.id, 'proceed', input.fastTrack ? '直通开发' : '已确认澄清并交办');
        }
        core.patch(id, { dev_ready: true, dev_gaps: [], verify_blocked: false, status: 'doing' });
        core.saveTaskContext(id, { body, expectedVersion: ctx?.version || 0, source: 'dispatch',
          requirementHash: hash(current, currentProject), structured: { answers, ...(planTurn ? { plan_turn_id: planTurn.id } : {}) } });
        core.setBrief(id, body, { source: 'user', force: true });
        return target;
      });
      setLive(id, role === 'plan' ? 'planning' : 'developing', role === 'plan' ? '正在制定方案' : '正在开始开发');
      return startTurn(job, session, role === 'plan'
        ? '依据当前需求共识和验收标准，给出可执行方案，等待人工采纳。'
        : '按当前需求共识和验收标准执行开发。完成后简述可验证的改动。').turn;
    });
    setLive(id, input.fastTrack ? 'classifying' : role === 'plan' ? 'planning' : 'developing',
      input.fastTrack ? '正在准备直通开发' : '正在交办任务');
    return { queued: true, done };
  }

  function latestDelivery(taskId, task = core.getTask(taskId)) {
    if (!task?.delivery_turn_id) return null;
    const artifact = core.listArtifacts(taskId, { kind: 'delivery', sourceId: task.delivery_turn_id, limit: 1 })[0];
    return artifact ? { ...artifact.meta, id: artifact.id, turn_id: artifact.source_id } : null;
  }

  function record(id, turn, details) {
    const relative = 'artifacts/' + turn.id + '.delivery.json';
    fs.mkdirSync(path.join(core.dataDir, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(core.dataDir, relative), JSON.stringify(details), 'utf8');
    core.addArtifact({ taskId: id, sourceKind: 'turn', sourceId: turn.id, kind: 'delivery',
      path: relative, mediaType: 'application/json', meta: details });
    clearLive(id);
  }

  function reviewTarget(task, project, devSession) {
    const fixed = core.getSession(task.auto_review_session_id);
    if (fixed?.task_id === task.id && fixed.role === 'review'
      && (fixed.agent === 'codex' || fixed.read_only) && fixed.status !== 'unknown') return fixed;
    const defaults = core.resolveRoleDefaults(project, 'review');
    if (!defaults.agent && !defaults.model) return null;
    return targetSession(task, project, 'review', {
      agent: defaults.agent || 'codex', model: defaults.model || null, readonly: true,
      dir: (project?.dirs?.find(d => d.primary) || project?.dirs?.[0])?.path || devSession.working_directory
    });
  }

  async function sendReview(job, task, devTurn, target) {
    const preview = reviewMaterial(task, devTurn.id);
    const body = preview.body + '\n\n' + REVIEW_OUTPUT;
    const materialHash = crypto.createHash('sha256').update(body).digest('hex');
    const key = 'autopilot-review:' + devTurn.id;
    const handoff = core.createHandoff({
      taskId: task.id, role: 'review', targetSessionId: target.id, targetAgent: target.agent,
      body, refs: preview.refs, materialHash, idempotencyKey: key
    });
    if (!core.claimHandoff(handoff.id)) throw new Error('审阅材料已发送，待核对该会话');
    try {
      const started = startTurn(job, target, body, { raw: true, readOnly: true });
      core.updateHandoff(handoff.id, { turnId: started.turn.id });
      const result = await started.done;
      core.updateHandoff(handoff.id, {
        status: result.status === 'completed' ? 'delivered' : 'failed',
        externalRef: result.external_ref,
        receipt: JSON.stringify({ turn_id: result.id, status: result.status }),
        deliveredAt: result.status === 'completed' ? new Date().toISOString() : null,
        error: result.status === 'completed' ? '' : result.error
      });
      if (result.status !== 'completed') throw new Error(result.error || '审阅未完成');
      return parseReviewResult(result.result_text);
    } catch (err) {
      core.updateHandoff(handoff.id, { status: 'failed', error: message(err) });
      throw err;
    }
  }

  function turnFinished({ turn, session, task }) {
    if (closed || !turn || !session || !task) return;
    if (session.role === 'review' && !jobs.has(task.id)) clearLive(task.id);
    if (!['plan', 'dev'].includes(session.role)) return;
    if (turn.status !== 'completed' || session.role === 'plan' || task.autopilot === false) {
      clearLive(task.id);
      return;
    }
    if (jobs.has(task.id) || ['paused', 'taken_over'].includes(task.runtime_state)
      || core.listArtifacts(task.id, { kind: 'delivery', sourceId: turn.id, limit: 1 }).length) return;
    const id = task.id;
    return begin(id, async job => {
      job.chain = true;
      let info = { state: 'blocked', context_version: core.getTaskContext(id)?.version || 0,
        dev_session_id: session.id, diff_id: null, test_id: null, review: null, review_id: null };
      try {
        let current = checkJob(id, job, { chain: true });
        const project = projectFor(current);
        const diff = core.listArtifacts(id, { kind: 'diff', sourceId: turn.id, limit: 1 })[0];
        info.diff_id = diff?.id || null;
        if (!diff?.meta?.worktree_changed || diff.check_state !== 'checked') throw new Error(turn.error || '这轮没有可验收的工作区改动');
        if (diff.meta.unattributed_paths?.length) throw new Error('本轮有归属待确认的改动，请人工核对');
        if (!Array.isArray(diff.meta.unattributed_paths) || diff.meta.context_version !== info.context_version
          || diff.meta.requirement_hash !== hash(current, project)
          || !matchesDiffVersion(readWorkspaceVersion(diff.meta.workspace), diff)) {
          throw new Error('需求、共识或工作区已变化，请人工核对');
        }
        if (project?.test_command) {
          setLive(id, 'testing', '自动运行项目测试');
          info.test_command = project.test_command;
          info.state = 'test_failed';
          const test = await runProjectTest({ core, runner, task: current, project, diffId: diff.id,
            requirementHash: hash(current, project), signal: job.controller.signal });
          info.test_id = test.id;
          current = checkJob(id, job, { chain: true });
          if (test.meta.exitCode !== 0 || test.meta.execution?.status !== 'finished') {
            throw new Error(test.check_note || '项目测试未通过');
          }
          info.state = 'blocked';
        }
        const target = reviewTarget(current, project, session);
        if (target) {
          setLive(id, 'reviewing', '自动只读审阅中');
          info.review = await sendReview(job, current, turn, target);
          current = checkJob(id, job, { chain: true });
        }
        if (diff.meta.context_version !== (core.getTaskContext(id)?.version || 0)
          || diff.meta.requirement_hash !== hash(current, projectFor(current))
          || !matchesDiffVersion(readWorkspaceVersion(diff.meta.workspace), diff)) {
          throw new Error('验收依据已变化，请人工核对');
        }
        const original = core.latestReviewPolicy(id);
        const policy = original && !original.revoked_at ? original : core.createReviewPolicy({
          taskId: id, acceptanceItems: acceptanceItems(core.getTaskContext(id)?.body || current.brief),
          maxRounds: 1, requireDiff: true, requireTest: !!project?.test_command, requireCabinetTest: !!project?.test_command
        });
        const { review, evaluation } = startReview(core, id, { policyId: policy.id, delivery: true });
        info.review_id = review.id;
        const blockers = evaluation.checks.filter(check => !check.ok && !check.name.startsWith('acceptance:'));
        if (blockers.length) throw new Error(blockers.map(check => check.reason).join('；'));
        info.state = info.review?.verdict === 'changes_requested' ? 'changes_requested' : 'ready';
      } catch (err) { info.message = message(err); }
      if (!closed && !job.controller.signal.aborted && core.getTask(id)) record(id, turn, info);
    });
  }

  function delivery(id, { file, task } = {}) {
    const latest = latestDelivery(id, task);
    if (!latest) return null;
    const turn = core.getTurn(latest.turn_id);
    const read = artifactId => artifactId && core.getArtifact(artifactId)
      ? fs.readFileSync(core.artifactPath(artifactId), 'utf8') : '';
    let files = [], testLog = '';
    try {
      files = diffFiles(read(latest.diff_id));
      testLog = read(latest.test_id).split('\n').slice(-15).join('\n').trim();
    } catch { /* 证据可能已被清理 */ }
    const review = core.getReviewCase(latest.review_id);
    const policy = review && core.listReviewPolicies(id).find(p => p.id === review.policy_id);
    return { ...latest, summary: turn?.summary || excerpt(turn?.result_text, 500),
      acceptance: policy?.acceptance_items || [],
      files: files.map(({ diff, ...entry }) => entry.file === file ? { ...entry, diff } : entry),
      test: core.getArtifact(latest.test_id)?.meta || null, test_log: testLog };
  }

  function rework(id, input = {}) {
    const task = checkTask(id);
    const sheet = delivery(id, { task });
    if (!sheet || !['test_failed', 'changes_requested'].includes(sheet.state)) throw new Error('当前没有可退回的交付问题');
    if (sheet.context_version !== (core.getTaskContext(id)?.version || 0)) throw new Error('共识已变化，请重新交办开发');
    const session = core.getSession(sheet.dev_session_id);
    if (!session || session.task_id !== id || session.role !== 'dev') throw new Error('找不到原开发会话');
    const items = new Set(Array.isArray(input.reviewItems) ? input.reviewItems : []);
    const review = (sheet.review?.items || []).filter(item => items.has(item.id));
    const test = input.includeTestFailure && sheet.state === 'test_failed'
      ? ['测试失败：' + (sheet.test?.command || sheet.test_command || ''), sheet.test_log || sheet.message].join('\n') : '';
    const text = [test, ...review.map(item => [item.file, item.summary].filter(Boolean).join('：')), excerpt(input.note, 3000)]
      .filter(Boolean).join('\n\n');
    if (!text) throw new Error('请选择需要修复的测试或审阅意见');
    const done = begin(id, job => {
      checkJob(id, job);
      return startTurn(job, session, '修复已确认的交付问题：\n\n' + text).turn;
    });
    setLive(id, 'developing', '正在交回原开发会话修复');
    return { queued: true, done };
  }

  function signOff(id, acknowledgedDeliveryId) {
    const task = checkTask(id);
    const sheet = latestDelivery(id, task);
    if (jobs.has(id) || ['developing', 'testing', 'reviewing'].includes(live.get(id)?.stage)
      || core.listSessions(id).some(s => core.openTurn(s.id))) throw new Error('请等待当前执行结束');
    if (!['ready', 'changes_requested'].includes(sheet?.state) || !sheet.review_id
      || sheet.context_version !== (core.getTaskContext(id)?.version || 0)
      || core.listArtifacts(id, { kind: 'diff', limit: 1 })[0]?.id !== sheet.diff_id || task.status !== 'doing') {
      throw new Error('请核对当前的交付单');
    }
    if (acknowledgedDeliveryId !== undefined && acknowledgedDeliveryId !== sheet.id) {
      throw new Error('交付单已变化，请重新核对');
    }
    const hasFindings = sheet.state === 'changes_requested';
    if (hasFindings && !acknowledgedDeliveryId) throw new Error('请先确认已知悉当前交付单的审阅意见');
    const command = projectFor(task)?.test_command;
    if (command && core.getArtifact(sheet.test_id)?.meta?.command !== command) {
      throw new Error('项目测试命令已更新，请重新核对交付');
    }
    return signOffDelivery(core, sheet.review_id, hasFindings ? '已知悉审阅意见并确认交付单及验收标准' : undefined);
  }

  function agentProgress({ session, event, files }) {
    const id = session.task_id;
    const stage = session.role === 'dev' ? 'developing' : session.role === 'plan' ? 'planning' : 'reviewing';
    if (!['dev', 'plan', 'review'].includes(session.role)) return;
    const file = files.at(-1);
    const text = file ? '正在处理 ' + file + '（已改 ' + files.length + ' 个文件）'
      : event?.item?.type === 'command_execution' ? '正在执行项目命令'
      : stage === 'reviewing' ? '正在读取审阅材料' : stage === 'planning' ? '正在分析方案' : '正在处理工作区';
    setLive(id, stage, text, files.slice(0, 100));
  }

  function stop(id) {
    const job = jobs.get(id);
    job?.controller.abort();
    verifyQueue?.cancelTask?.(id);
    for (const turn of core.openTurnsForTask(id)) runner.interrupt(turn.id);
    clearLive(id);
  }

  function stopChain(id) {
    const job = jobs.get(id);
    if (job?.chain) {
      job.controller.abort();
      if (job.turnId) runner.interrupt(job.turnId);
      clearLive(id);
    }
  }

  function close() {
    closed = true;
    for (const id of jobs.keys()) stop(id);
  }

  return { dispatch, rework, signOff, stop, stopChain, close, turnFinished, agentProgress, delivery,
    liveState: id => live.get(id) || null, busy: id => jobs.has(id), get revision() { return revision; } };
}
