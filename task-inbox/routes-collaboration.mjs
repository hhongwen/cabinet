// routes-collaboration.mjs — Agent 会话/Turn、查证、证据、共识、交接、决策、审理与自动接力路由。
import crypto from 'node:crypto';
import { collaborationReport } from './collaboration-report.mjs';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export async function handleCollaborationRoutes(req, res, p, url, {
  core, runner, autopilot, queue, verifyQueue, summarizer, services,
  json, readBody, openListPage, serveFile, needRunner,
  currentVerification, materialFor, handoffDelivery, timelineFor,
  authSnapshotFor, requirementHash, sourceVersionHash, HttpError, runProjectTest,
  startReview, decideReview, reviewReadiness, setReviewAcceptance, buildDecisionInbox
}) {
  const fail = (status, msg) => { throw new HttpError(status, msg); };
  const ok = (body, status = 200) => json(res, status, body);
  const needTask = (id) => core.getTask(id) || fail(404, '任务不存在');
  const needSession = (id) => core.getSession(id) || fail(404, '会话不存在');
  const projectFor = (t, opts) => (t.project_id ? core.getProject(t.project_id) : core.findProject(t.project, opts));
  const reqHash = (t, project) => (project
    ? requirementHash(t, project, { filesDir: core.filesDir, imagesDir: core.imagesDir })
    : '');
  const withSelected = (list, taskId, getter) => {
    const selected = url.searchParams.get('selected');
    if (selected && !list.some((x) => x.id === selected)) {
      const item = getter(selected);
      if (item?.task_id === taskId) list.push(item);
    }
    return list;
  };
  const mapConflict = (fn, test) => {
    try { return fn(); } catch (e) {
      if (test(e)) fail(409, e.message);
      throw e;
    }
  };
  const dispatchHandoff = (handoff, target, { clearError = false, trackError = false, catchPrefix = '' } = {}) => {
    if (!core.claimHandoff(handoff.id)) {
      return ok({ error: '交接正在发送或状态不确定，不能重复发送', handoff: core.getHandoff(handoff.id) }, 409);
    }
    try {
      const started = runner.start({ sessionId: target.id, text: handoff.body, raw: true });
      core.updateHandoff(handoff.id, { turnId: started.turn.id, ...(clearError ? { error: '' } : {}) });
      Promise.resolve(started.done).then((turn) => {
        const delivery = handoffDelivery(turn);
        core.updateHandoff(handoff.id, {
          status: delivery.status,
          externalRef: turn?.external_ref || null,
          receipt: delivery.receipt,
          ...(trackError ? { error: turn && turn.status !== 'completed' ? String(turn.error || '') : '' } : {}),
          deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null
        });
      }).catch((e) => {
        core.updateHandoff(handoff.id, {
          status: 'unknown',
          error: catchPrefix + String(e.message || e).slice(0, catchPrefix ? 1800 : 2000)
        });
      });
      return ok({ handoff: core.getHandoff(handoff.id), queued: true }, 202);
    } catch (e) {
      core.releaseHandoff(handoff.id);
      core.updateHandoff(handoff.id, { status: 'failed', error: String(e.message || e).slice(0, 2000) });
      return ok({ error: e.message, handoff: core.getHandoff(handoff.id) }, 400);
    }
  };

  let m;

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/sessions$/))) {
    const taskId = decodeURIComponent(m[1]);
    const t = needTask(taskId);
    needRunner();
    if (req.method === 'GET') {
      const sessions = core.listSessions(taskId);
      return ok({
        sessions,
        review_options: autopilot?.planReviewOptions?.(t, sessions) || {},
        collaboration: collaborationReport(core.conn(), taskId)
      });
    }
    if (req.method !== 'POST') fail(405, '用 GET 或 POST');
    const b = await readBody(req);
    const project = projectFor(t, { include_archived: true });
    if (project?.archived_at) fail(400, '项目已归档，先恢复或换一个项目');

    const role = String(b.role || 'dev').trim();
    const explicitAgent = b.agent ? String(b.agent).trim() : '';
    const roleDefaults = core.resolveRoleDefaults(project, role, explicitAgent);
    const agent = String(explicitAgent || roleDefaults.agent || 'opencode').trim();
    const explicitModel = b.model !== undefined;
    const model = explicitModel ? (b.model ? String(b.model).trim() : null) : (roleDefaults.model || null);
    const dirs = Array.isArray(project?.dirs) ? project.dirs : [];
    const workingDirectory = String(b.working_directory || (dirs.find((x) => x.primary) || dirs[0])?.path || '').trim();
    if (!workingDirectory) fail(400, '先给项目配一个工作目录，或者手动选一个');

    const hit = (await runner.listAgents()).find((a) => a.kind === agent);
    if (!hit) fail(400, '这个 Agent 还没有接入: ' + agent);
    if (!hit.available) fail(400, (agent === 'opencode' ? 'OpenCode' : agent) + ' 不可用，先确认 CLI 装好');

    const externalSessionId = b.external_session_id ?? b.externalSessionId;
    const timeoutMs = b.timeout_ms ?? b.timeoutMs;
    const hasExternalId = String(externalSessionId ?? '').trim() !== '';

    if (b.force !== true && !hasExternalId) {
      const existing = core.listSessions(taskId)
        .filter((s) => s.role === role && s.agent === agent && s.status !== 'unknown')
        .sort((x, y) => String(y.updated_at).localeCompare(String(x.updated_at)))[0];
      if (existing) {
        if (!explicitModel || (model || null) === (existing.model || null)) return ok({ session: existing, created: false });
        if (Number(existing.turn_count || 0) === 0) {
          return ok({ session: core.updateSession(existing.id, { model }), created: false, model_updated: true });
        }
      }
    }
    const session = mapConflict(() => core.createSession({
      taskId, role, agent, workingDirectory, model,
      ...(hasExternalId ? { externalSessionId } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    }), (e) => /已挂载/.test(String(e.message || e)));
    return ok({ session, created: true });
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)$/))) {
    const sessionId = decodeURIComponent(m[1]);
    if (req.method === 'GET') return ok(needRunner().state(sessionId) || fail(404, '会话不存在'));
    needSession(sessionId);
    if (req.method === 'PATCH') {
      const b = await readBody(req);
      const fields = Object.fromEntries(['model', 'timeout_ms', 'timeoutMs'].filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));
      return ok({ session: core.updateSession(sessionId, fields) });
    }
    if (req.method === 'DELETE') {
      return ok(mapConflict(() => core.deleteSession(sessionId), (e) => /还有一轮/.test(String(e.message || ''))));
    }
    fail(405, '用 GET、PATCH 或 DELETE');
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/(turns|reconcile)$/))) {
    if (req.method !== 'POST') fail(405, '用 POST');
    const session = needSession(decodeURIComponent(m[1]));
    if (m[2] === 'reconcile') return ok(await needRunner().reconcile(session.id));
    const text = String((await readBody(req)).text || '').trim();
    if (!text) fail(400, '说点什么再发送');
    return ok({ turn: services.sendToSession(session, text) }, 202);
  }

  if ((m = p.match(/^\/api\/turns\/([^/]+)\/(summary|interrupt)$/))) {
    if (req.method !== 'POST') fail(405, '用 POST');
    const turnId = decodeURIComponent(m[1]);
    if (m[2] === 'interrupt') return ok({ turn: needRunner().interrupt(turnId) || fail(404, 'Turn 不存在') });
    if (!summarizer) fail(400, '摘要未启用');
    if (!core.getTurn(turnId)) fail(404, 'Turn 不存在');
    const b = await readBody(req).catch(() => ({}));
    return ok({ turn: await summarizer.summarize(turnId, { force: b.force !== false }) });
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/(verify|verifications)$/))) {
    const id = decodeURIComponent(m[1]);
    const t = needTask(id);
    if (!verifyQueue) fail(400, '查证未启用');
    if (m[2] === 'verifications' && req.method === 'GET') {
      return ok({ verification: core.latestVerification(id), verifications: core.listVerifications(id, 20) });
    }
    if (m[2] !== 'verify' || req.method !== 'POST') fail(405, '用 GET /verifications 或 POST /verify');
    const b = await readBody(req);
    if (b.enableProject === true) {
      const project = projectFor(t) || fail(400, '任务还没有归属项目');
      const dirs = (project.dirs || []).map((d) => d.path).filter(Boolean);
      if (!dirs.length) fail(400, '先给项目配一个源目录');
      core.updateProject(project.id, {
        verify_enabled: true, verify_dirs: dirs,
        ...(b.verifyModel !== undefined ? { verify_model: b.verifyModel } : {})
      });
    }
    const r = verifyQueue.enqueue(id, { force: b.force === true, requestedBy: 'manual' });
    const { done, task, project, dirs, snapshot, auth, ...rest } = r;
    if (!r.skipped && typeof done?.catch === 'function') done.catch(() => {});
    if (r.skipped && /未开启查证授权/.test(String(r.reason || ''))) {
      return ok({ error: r.reason, queued: false, verification: r.verification || null }, 403);
    }
    return ok({ ...rest, queued: !r.skipped, verification: r.verification || core.latestVerification(id) }, r.skipped ? 200 : 202);
  }

  if ((m = p.match(/^\/api\/verifications\/([^/]+)\/decision$/)) && req.method === 'POST') {
    const b = await readBody(req);
    const id = decodeURIComponent(m[1]);
    const v = core.getVerification(id) || fail(404, '查证不存在');
    const task = needTask(v.task_id);
    const project = projectFor(task);
    const auth = authSnapshotFor(core, project);
    const srcNow = project ? sourceVersionHash(auth.dirs) : '';
    if (!auth.enabled || v.authorization_hash !== auth.hash || v.requirement_hash !== reqHash(task, project) || v.source_hash !== srcNow) {
      return ok({ error: '查证结果已过期（需求、工作区或授权已变化），不能据此改动开工状态', verification: v, task }, 409);
    }
    return ok(core.setVerificationDecision(id, b.decision, b.note || ''));
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/(intents|materials|timeline)$/))) {
    const id = decodeURIComponent(m[1]);
    const t = needTask(id);
    if (m[2] === 'intents' && req.method === 'GET') return ok({ intents: core.listCollaborationIntents(id, 50) });
    if (m[2] === 'timeline' && req.method === 'GET') return ok({ items: timelineFor(t) });
    if (m[2] === 'materials') {
      if (req.method === 'GET') {
        return ok({ preview: core.latestMaterialPreview(id, url.searchParams.get('role')), previews: core.listMaterialPreviews(id, 20) });
      }
      if (req.method === 'POST') {
        const role = String((await readBody(req)).role || '').trim();
        const preview = materialFor(t, role);
        const saved = core.saveMaterialPreview({ taskId: id, role, body: preview.body, refs: preview.refs, hash: preview.hash });
        return ok({ preview: saved, hash: saved.hash });
      }
    }
    fail(405, '方法不支持');
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/(reviews|review\/start|review-policies)$/))) {
    const id = decodeURIComponent(m[1]);
    const t = needTask(id);
    if (m[2] === 'reviews' && req.method === 'GET') {
      const cases = withSelected(core.listReviewCases(id, 50), id, (s) => core.getReviewCase(s));
      const policies = core.listReviewPolicies(id);
      return ok({ latest: cases[0] || null, cases, policies, readiness: reviewReadiness(core, t, cases, policies) });
    }
    if (req.method !== 'POST') fail(405, '方法不支持');
    const b = await readBody(req);
    if (m[2] === 'review/start') return ok(startReview(core, id, b || {}));
    return ok({
      policy: core.createReviewPolicy({
        taskId: id, autoClose: b.autoClose === true,
        maxRounds: b.maxRounds, maxMinutes: b.maxMinutes, maxCost: b.maxCost,
        requireDiff: b.requireDiff, requireTest: b.requireTest, requireCabinetTest: b.requireCabinetTest,
        acceptance: b.acceptance, acceptanceItems: b.acceptanceItems, allowedActions: b.allowedActions
      })
    });
  }

  if ((m = p.match(/^\/api\/review-policies\/([^/]+)\/revoke$/)) && req.method === 'POST') {
    return ok({ policy: core.revokeReviewPolicy(decodeURIComponent(m[1])) });
  }

  if ((m = p.match(/^\/api\/reviews\/([^/]+)\/(decision|acceptance|report)$/)) && req.method === 'POST') {
    const id = decodeURIComponent(m[1]);
    const b = await readBody(req);
    if (m[2] === 'acceptance') return ok({ review: setReviewAcceptance(core, id, b) });
    if (m[2] === 'decision') return ok({ review: decideReview(core, id, { decision: b.decision, note: b.note }) });
    return ok({ review: core.reportReviewCase(id, b) });
  }

  if (p === '/api/decisions/open' && req.method === 'GET') {
    return openListPage(res, 'items', buildDecisionInbox(core.listOpenDecisions(200, { all: true })), url);
  }
  if (p === '/api/reviews/open' && req.method === 'GET') {
    return openListPage(res, 'reviews', core.listOpenReviewCases(200, { all: true }), url);
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/runtime$/)) && req.method === 'POST') {
    const b = await readBody(req);
    return ok({ task: core.setTaskRuntimeState(decodeURIComponent(m[1]), b.state, b.note || '') });
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/decisions$/))) {
    const id = decodeURIComponent(m[1]);
    const t = needTask(id);
    if (req.method === 'GET') {
      const decisions = withSelected(core.listDecisions(id, 50), id, (s) => core.getDecision(s));
      return ok({ decisions: decisions.map((d) => ({ ...d, handoff: d.handoff_id ? core.getHandoff(d.handoff_id) : null })) });
    }
    if (req.method !== 'POST') fail(405, '用 GET 或 POST');
    const b = await readBody(req);
    return ok({
      decision: mapConflict(() => core.createDecision({
        taskId: id, question: b.question, options: b.options, evidence: b.evidence || {},
        recommendation: b.recommendation, targetSessionId: b.targetSessionId, requirementHash: reqHash(t, projectFor(t))
      }), (e) => e.code === 'ETASKDONE')
    });
  }

  if ((m = p.match(/^\/api\/decisions\/([^/]+)(?:\/(transition|resolve))?$/))) {
    const id = decodeURIComponent(m[1]);
    const d = core.getDecision(id) || fail(404, '决策不存在');
    const action = m[2] || '';
    if (!action && req.method === 'GET') return ok({ decision: { ...d, handoff: d.handoff_id ? core.getHandoff(d.handoff_id) : null } });
    if (action === 'transition' && req.method === 'POST') {
      const b = await readBody(req);
      return ok({ decision: mapConflict(() => core.transitionDecision(id, b.action, b.note), (e) => e.code === 'ETASKDONE') });
    }
    if (action === 'resolve' && req.method === 'POST') {
      const result = services.resolveDecision(id, await readBody(req));
      return ok(result.body, result.status);
    }
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/handoffs$/))) {
    const id = decodeURIComponent(m[1]);
    const t = needTask(id);
    if (req.method === 'GET') return ok({ handoffs: core.listHandoffs(id, 50) });
    if (req.method !== 'POST') fail(405, '用 GET 或 POST');
    const b = await readBody(req);
    const target = core.getSession(String(b.targetSessionId || '')) || fail(404, '接收 Session 不存在');
    if (target.task_id !== id) fail(400, '接收 Session 不属于这个任务');
    needRunner();

    let role, body, materialHash, refs, key;
    if (b.mode === 'relay') {
      body = String(b.text || '').trim();
      if (!body) fail(400, '转发内容不能为空');
      if (core.openTurn(target.id)) fail(409, '接收会话还有一轮没结束，请稍后再转发');
      if (autopilot?.busy(id)) fail(409, '请等待当前自动接力完成，或先停止');
      role = target.role || 'dev';
      const sourceSessionId = String(b.sourceSessionId || b.source_session_id || '').trim() || null;
      const sourceTurnId = String(b.sourceTurnId || b.source_turn_id || '').trim() || null;
      materialHash = sha256(body);
      refs = { kind: 'relay', ...(sourceSessionId ? { sourceSessionId } : {}), ...(sourceTurnId ? { sourceTurnId } : {}) };
      key = sha256([id, 'relay', target.id, sourceTurnId || '', materialHash].join('|'));
    } else {
      role = String(b.role || 'review');
      if (!b.previewId) fail(400, '发送固定材料前必须先生成并确认预览');
      const saved = core.getMaterialPreview(String(b.previewId));
      if (!saved || saved.task_id !== id) fail(400, '材料预览不存在');
      if (saved.role !== role) fail(400, '材料角色不匹配');
      if (materialFor(t, role).hash !== saved.hash) return ok({ error: '材料依据已变化，请重新预览再发送', preview: saved }, 409);
      ({ body, hash: materialHash, refs } = saved);
      key = sha256([id, role, target.id, target.agent, saved.hash].join('|'));
    }

    const prior = core.getHandoffByKey(key);
    if (prior && prior.status !== 'failed') return ok({ handoff: prior, queued: false, reason: 'same handoff already exists' });
    const handoff = core.createHandoff({
      taskId: id, role, targetSessionId: target.id, targetAgent: target.agent,
      materialHash, body, refs, idempotencyKey: key, status: 'created'
    });
    return dispatchHandoff(handoff, target, { trackError: true, catchPrefix: '投递后未拿到回执：' });
  }

  if ((m = p.match(/^\/api\/handoffs\/([^/]+)\/retry$/)) && req.method === 'POST') {
    const h = core.getHandoff(decodeURIComponent(m[1])) || fail(404, '交接不存在');
    if (h.status === 'delivered') return ok({ handoff: h, queued: false, reason: 'already delivered' });
    if (h.refs?.decision_id) {
      const decision = core.getDecision(h.refs.decision_id);
      if (core.getTask(h.task_id)?.status === 'done') {
        return ok({ error: '任务已完成，不能重试续办旧决策；如需继续，请先重新打开任务', handoff: h }, 409);
      }
      if (!decision || decision.status !== 'resolved') {
        return ok({ error: '决策已失效，不能重试续办；请重新发起决策', handoff: h }, 409);
      }
    }
    if (h.status === 'sending' || h.status === 'unknown' || h.turn_id) {
      return ok({ error: '投递状态不确定，不能自动重发；请人工核对目标 Session', handoff: h }, 409);
    }
    needRunner();
    const target = core.getSession(h.target_session_id) || fail(404, '接收 Session 不存在');
    return dispatchHandoff(h, target, { clearError: true });
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/(test-evidence|run-tests)$/)) && req.method === 'POST') {
    const id = decodeURIComponent(m[1]);
    const task = needTask(id);
    const project = projectFor(task);
    const hash = reqHash(task, project);
    const b = await readBody(req);
    if (m[2] === 'run-tests') {
      if (!runner?.withWorkspaceTest) fail(503, '本地测试运行器未启用');
      return ok({ artifact: await runProjectTest({ core, runner, task, project, requirementHash: hash, diffId: b.diffArtifactId }) });
    }
    return ok({
      artifact: core.recordTestEvidence({
        taskId: id, command: b.command, exitCode: b.exitCode,
        log: b.log || b.content, note: b.note, diffArtifactId: b.diffArtifactId, requirementHash: hash
      })
    });
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/(artifacts|context)$/))) {
    const id = decodeURIComponent(m[1]);
    needTask(id);
    if (m[2] === 'artifacts' && req.method === 'GET') return ok({ artifacts: core.listArtifacts(id) });
    if (m[2] === 'context') {
      if (req.method === 'GET') return ok({ context: core.getTaskContext(id), versions: core.listTaskContext(id, 50) });
      if (req.method === 'POST' || req.method === 'PUT') {
        const b = await readBody(req);
        const context = mapConflict(() => core.saveTaskContext(id, {
          body: b.body, structured: b.structured, source: b.source || 'manual',
          requirementHash: b.requirement_hash || '', expectedVersion: b.expectedVersion
        }), (e) => e.code === 'ECONFLICT');
        if (b.syncBrief !== false && String(context.body || '').trim()) core.setBrief(id, context.body, { source: 'user' });
        return ok({ context });
      }
    }
    fail(405, '方法不支持');
  }

  if ((m = p.match(/^\/api\/artifacts\/([^/]+)$/)) && req.method === 'GET') {
    const a = core.getArtifact(decodeURIComponent(m[1])) || fail(404, '证据不存在');
    return serveFile(res, core.artifactPath(a.id), a.media_type);
  }

  if ((m = p.match(/^\/api\/tasks\/([^/]+)\/(dispatch|review-plan|blind-plan|rework|confirm-delivery|preview-recovered-commits|register-recovered-commits|run-recovered-delivery|sign-off|uat|stop|delivery)$/))) {
    const id = decodeURIComponent(m[1]);
    const action = m[2];
    const task = needTask(id);
    if (!autopilot) fail(503, '自动接力服务未启用');
    if (action === 'delivery' && req.method === 'GET') return ok({ delivery: autopilot.delivery(id, { file: url.searchParams.get('file') }) });
    if (action === 'delivery' || req.method !== 'POST') fail(405, '方法不支持');
    if (action === 'stop') { autopilot.stop(id); return ok({ stopped: true }); }
    const b = await readBody(req);
    if (action === 'preview-recovered-commits') return ok(autopilot.previewRecoveredCommits(id, b || {}));
    if (action === 'register-recovered-commits') return ok(autopilot.registerRecoveredCommits(id, b || {}));
    if (action === 'uat') return ok(autopilot.recordUat(id, b));
    if (action === 'sign-off') {
      return ok(autopilot.signOff(id, b?.acknowledgedDeliveryId, b?.note, { acceptEnvironmentPending: b?.acceptEnvironmentPending === true }));
    }
    const queued = { 'review-plan': 'reviewPlan', 'blind-plan': 'blindPlan', 'confirm-delivery': 'confirmDelivery', 'run-recovered-delivery': 'runRecoveredDelivery' };
    if (queued[action]) autopilot[queued[action]](id, b || {});
    else if (action === 'dispatch') {
      const classified = b.fastTrack === true && queue && task.classify_state !== 'done'
        ? () => queue.enqueue(id, { keepProject: true }) : () => queue?.pendingTask?.(id);
      autopilot.dispatch(id, { ...b, classified });
    } else autopilot.rework(id, b);
    return ok({ queued: true }, 202);
  }

  return false;
}
