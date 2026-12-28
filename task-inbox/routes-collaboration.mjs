// routes-collaboration.mjs — Agent 会话/Turn、查证、证据、共识、交接、决策、审理与自动接力路由。
import crypto from 'node:crypto';
import path from 'node:path';
import { collaborationReport } from './collaboration-report.mjs';

export async function handleCollaborationRoutes(req, res, p, url, {
  core, runner, autopilot, queue, verifyQueue, summarizer, services,
  json, readBody, openListPage, serveFile, needRunner,
  currentVerification, materialFor, handoffDelivery, timelineFor,
  authSnapshotFor, requirementHash, sourceVersionHash, HttpError, runProjectTest,
  startReview, decideReview, reviewReadiness, setReviewAcceptance, buildDecisionInbox
}) {
      // ---------- Agent Session / Turn（阶段 1A） ----------
      //
      // 这里只做「参数归一 + 转发」。角色 / Agent / 工作目录的约束在 core，
      // Turn 的串行、超时、恢复在 agent.mjs —— 放在路由层，CLI 就绕过去了。
      {
        const sm = p.match(/^\/api\/tasks\/([^/]+)\/sessions$/);
        if (sm) {
          const taskId = decodeURIComponent(sm[1]);
          const t = core.getTask(taskId);
          if (!t) return json(res, 404, { error: '任务不存在' });
          // 连只读会话列表也不在没有 runner 时假装空：那会让「Agent 未启用」
          // 看起来像「这张卡还没挂会话」。
          needRunner();

          if (req.method === 'GET') {
            const sessions = core.listSessions(taskId);
            return json(res, 200, {
              sessions,
              review_options: autopilot?.planReviewOptions?.(t, sessions) || {},
              collaboration: collaborationReport(core.conn(), taskId),
            });
          }

          if (req.method === 'POST') {
            const b = await readBody(req);
            const project = t.project_id
              ? core.getProject(t.project_id)
              : core.findProject(t.project, { include_archived: true });
            if (project && project.archived_at) {
              throw new HttpError(400, '项目已归档，先恢复或换一个项目');
            }

            const role = String(b.role || 'dev').trim();
            const explicitAgent = b.agent ? String(b.agent).trim() : '';
            const roleDefaults = core.resolveRoleDefaults(project, role, explicitAgent);
            const agent = String(explicitAgent || roleDefaults.agent || 'opencode').trim();
            const model = b.model === undefined
              ? (roleDefaults.model || null)
              : (b.model ? String(b.model).trim() : null);
            const explicitModel = b.model !== undefined;
            const dirs = (project && Array.isArray(project.dirs)) ? project.dirs : [];
            const primary = dirs.find((x) => x.primary) || dirs[0];
            const workingDirectory = String(b.working_directory || (primary && primary.path) || '').trim();
            if (!workingDirectory) {
              throw new HttpError(400, '先给项目配一个工作目录，或者手动选一个');
            }

            const agents = await runner.listAgents();
            const hit = agents.find((a) => a.kind === agent);
            if (!hit) throw new HttpError(400, '这个 Agent 还没有接入: ' + agent);
            if (!hit.available) {
              throw new HttpError(400, (agent === 'opencode' ? 'OpenCode' : agent) + ' 不可用，先确认 CLI 装好');
            }

            const externalSessionId = b.external_session_id !== undefined
              ? b.external_session_id : b.externalSessionId;
            const timeoutMs = b.timeout_ms !== undefined ? b.timeout_ms : b.timeoutMs;
            const hasExternalId = String(externalSessionId == null ? '' : externalSessionId).trim() !== '';

            // 同一张卡的同一个角色 + Agent，默认复用最近那条会话。
            // 显式挂载外部会话 ID 或 force=true 时不走复用分支。
            // 但「手选了一个不同的模型」不能被旧会话静默吞掉：
            // 没跑过首轮就直接改模型；跑过了就新开一条，别污染旧上下文。
            if (b.force !== true && !hasExternalId) {
              const existing = core.listSessions(taskId)
                .filter((s) => s.role === role && s.agent === agent && s.status !== 'unknown')
                .sort((x, y) => String(y.updated_at).localeCompare(String(x.updated_at)))[0];
              if (existing) {
                const sameModel = !explicitModel || (model || null) === (existing.model || null);
                if (sameModel) return json(res, 200, { session: existing, created: false });
                if (Number(existing.turn_count || 0) === 0) {
                  const updated = core.updateSession(existing.id, { model });
                  return json(res, 200, { session: updated, created: false, model_updated: true });
                }
                // 已跑过首轮：继续往下创建新会话
              }
            }

            let session;
            try {
              session = core.createSession({
                taskId, role, agent, workingDirectory, model,
                ...(hasExternalId ? { externalSessionId } : {}),
                ...(timeoutMs !== undefined ? { timeoutMs } : {})
              });
            } catch (e) {
              const msg = String(e.message || e);
              if (/已挂载/.test(msg)) throw new HttpError(409, msg);
              if (/格式不正确|超时须为|非法|工作目录/.test(msg)) throw new HttpError(400, msg);
              throw e;
            }
            return json(res, 200, { session, created: true });
          }

          return json(res, 405, { error: '用 GET 或 POST' });
        }
      }

      {
        const sm = p.match(/^\/api\/sessions\/([^/]+)$/);
        if (sm) {
          const sessionId = decodeURIComponent(sm[1]);
          if (req.method === 'GET') {
            const st = needRunner().state(sessionId);
            if (!st) return json(res, 404, { error: '会话不存在' });
            return json(res, 200, st);
          }
          if (req.method === 'PATCH') {
            if (!core.getSession(sessionId)) return json(res, 404, { error: '会话不存在' });
            const b = await readBody(req);
            const fields = {};
            if (b.model !== undefined) fields.model = b.model;
            if (b.timeout_ms !== undefined) fields.timeout_ms = b.timeout_ms;
            if (b.timeoutMs !== undefined) fields.timeoutMs = b.timeoutMs;
            try {
              return json(res, 200, { session: core.updateSession(sessionId, fields) });
            } catch (e) {
              throw new HttpError(400, String(e.message || e));
            }
          }
          if (req.method === 'DELETE') {
            if (!core.getSession(sessionId)) return json(res, 404, { error: '会话不存在' });
            try {
              return json(res, 200, core.deleteSession(sessionId));
            } catch (e) {
              if (/还有一轮/.test(String(e.message || ''))) {
                throw new HttpError(409, e.message);
              }
              throw e;
            }
          }
          return json(res, 405, { error: '用 GET、PATCH 或 DELETE' });
        }
      }

      {
        const tm = p.match(/^\/api\/sessions\/([^/]+)\/turns$/);
        if (tm) {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          const sessionId = decodeURIComponent(tm[1]);
          const session = core.getSession(sessionId);
          if (!session) return json(res, 404, { error: '会话不存在' });
          const b = await readBody(req);
          const text = String(b.text || '').trim();
          if (!text) return json(res, 400, { error: '说点什么再发送' });
          return json(res, 202, { turn: services.sendToSession(session, text) });
        }
      }

      {
        const rm = p.match(/^\/api\/sessions\/([^/]+)\/reconcile$/);
        if (rm) {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          const sessionId = decodeURIComponent(rm[1]);
          if (!core.getSession(sessionId)) return json(res, 404, { error: '会话不存在' });
          // 导出失败是「核对不了」，不是服务端错误：200 + error 让 UI 原样显示
          return json(res, 200, await needRunner().reconcile(sessionId));
        }
      }

      {
        const sm = p.match(/^\/api\/turns\/([^/]+)\/summary$/);
        if (sm) {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          if (!summarizer) return json(res, 400, { error: '摘要未启用' });
          const turnId = decodeURIComponent(sm[1]);
          if (!core.getTurn(turnId)) return json(res, 404, { error: 'Turn 不存在' });
          const b = await readBody(req).catch(() => ({}));
          const turn = await summarizer.summarize(turnId, { force: b.force !== false });
          return json(res, 200, { turn });
        }
      }

      {
        const im = p.match(/^\/api\/turns\/([^/]+)\/interrupt$/);
        if (im) {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          const turn = needRunner().interrupt(decodeURIComponent(im[1]));
          if (!turn) return json(res, 404, { error: 'Turn 不存在' });
          return json(res, 200, { turn });
        }
      }

      // 需求查证（1B）：手动触发 / 历史列表
      {
        const vm = p.match(/^\/api\/tasks\/([^/]+)\/(verify|verifications)$/);
        if (vm) {
          const id = decodeURIComponent(vm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (!verifyQueue) return json(res, 400, { error: '查证未启用' });

          if (vm[2] === 'verifications' && req.method === 'GET') {
            return json(res, 200, {
              verification: core.latestVerification(id),
              verifications: core.listVerifications(id, 20)
            });
          }

          if (vm[2] === 'verify' && req.method === 'POST') {
            const b = await readBody(req);
            // 「开启本项目只读查证并查库」：老项目不动，由用户在这一张卡上显式开启。
            // 授权范围 = 项目现有全部源目录；项目没配目录就明确拒绝。
            if (b.enableProject === true) {
              const project = t.project_id
                ? core.getProject(t.project_id)
                : core.findProject(t.project);
              if (!project) return json(res, 400, { error: '任务还没有归属项目' });
              const dirs = (project.dirs || []).map((d) => d.path).filter(Boolean);
              if (!dirs.length) return json(res, 400, { error: '先给项目配一个源目录' });
              core.updateProject(project.id, {
                verify_enabled: true,
                verify_dirs: dirs,
                ...(b.verifyModel !== undefined ? { verify_model: b.verifyModel } : {})
              });
            }
            const r = verifyQueue.enqueue(id, { force: b.force === true, requestedBy: 'manual' });
            const { done, task, project, dirs, snapshot, auth, ...rest } = r;
            if (!r.skipped && done && typeof done.catch === 'function') {
              done.catch(() => { /* runOne 内部已经落 failed */ });
            }
            if (r.skipped && /未开启查证授权/.test(String(r.reason || ''))) {
              return json(res, 403, {
                error: r.reason, queued: false, verification: r.verification || null
              });
            }
            return json(res, r.skipped ? 200 : 202, {
              ...rest,
              queued: !r.skipped,
              verification: r.verification || core.latestVerification(id)
            });
          }
          return json(res, 405, { error: '用 GET /verifications 或 POST /verify' });
        }
      }

      // 1B-0：用户对未决业务取舍的决定。只有用户决定才改 dev_ready。
      {
        const dm = p.match(/^\/api\/verifications\/([^/]+)\/decision$/);
        if (dm && req.method === 'POST') {
          const b = await readBody(req);
          const id = decodeURIComponent(dm[1]);
          const v = core.getVerification(id);
          if (!v) return json(res, 404, { error: '查证不存在' });
          const task = core.getTask(v.task_id);
          if (!task) return json(res, 404, { error: '任务不存在' });
          const project = task.project_id
            ? core.getProject(task.project_id)
            : core.findProject(task.project);
          const auth = authSnapshotFor(core, project);
          const reqNow = project ? requirementHash(task, project, {
            filesDir: core.filesDir, imagesDir: core.imagesDir
          }) : '';
          const srcNow = project ? sourceVersionHash(auth.dirs) : '';
          if (!auth.enabled
            || v.authorization_hash !== auth.hash
            || v.requirement_hash !== reqNow
            || v.source_hash !== srcNow) {
            return json(res, 409, {
              error: '查证结果已过期（需求、工作区或授权已变化），不能据此改动开工状态',
              verification: v, task
            });
          }
          try {
            const r = core.setVerificationDecision(id, b.decision, b.note || '');
            return json(res, 200, r);
          } catch (e) {
            return json(res, 400, { error: e.message });
          }
        }
      }

      // 1B-2：结构化协作意图 / 角色材料预览 / 协作动态
      {
        const cm = p.match(/^\/api\/tasks\/([^/]+)\/(intents|materials|timeline)$/);
        if (cm) {
          const id = decodeURIComponent(cm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (cm[2] === 'intents' && req.method === 'GET') {
            return json(res, 200, { intents: core.listCollaborationIntents(id, 50) });
          }
          if (cm[2] === 'timeline' && req.method === 'GET') {
            return json(res, 200, { items: timelineFor(t) });
          }
          if (cm[2] === 'materials') {
            if (req.method === 'GET') {
              const role = url.searchParams.get('role');
              return json(res, 200, {
                preview: core.latestMaterialPreview(id, role),
                previews: core.listMaterialPreviews(id, 20)
              });
            }
            if (req.method === 'POST') {
              const b = await readBody(req);
              const role = String(b.role || '').trim();
              try {
                const preview = materialFor(t, role);
                const saved = core.saveMaterialPreview({
                  taskId: id, role, body: preview.body, refs: preview.refs, hash: preview.hash
                });
                return json(res, 200, { preview: saved, hash: saved.hash });
              } catch (e) {
                return json(res, 400, { error: e.message });
              }
            }
          }
          return json(res, 405, { error: '方法不支持' });
        }
      }

      // 2A：最小受控审理
      {
        const rm = p.match(/^\/api\/tasks\/([^/]+)\/(reviews|review\/start|review-policies)$/);
        if (rm) {
          const id = decodeURIComponent(rm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (rm[2] === 'reviews' && req.method === 'GET') {
            const cases = core.listReviewCases(id, 50);
            const selected = url.searchParams.get('selected');
            if (selected && !cases.some(r => r.id === selected)) {
              const review = core.getReviewCase(selected);
              if (review?.task_id === id) cases.push(review);
            }
            const policies = core.listReviewPolicies(id);
            return json(res, 200, {
              latest: cases[0] || null, cases, policies,
              readiness: reviewReadiness(core, t, cases, policies)
            });
          }
          if (rm[2] === 'review/start' && req.method === 'POST') {
            const b = await readBody(req);
            try { return json(res, 200, startReview(core, id, b || {})); }
            catch (e) { return json(res, 400, { error: e.message }); }
          }
          if (rm[2] === 'review-policies' && req.method === 'POST') {
            const b = await readBody(req);
            try {
              return json(res, 200, { policy: core.createReviewPolicy({
                taskId: id, autoClose: b.autoClose === true,
                maxRounds: b.maxRounds, maxMinutes: b.maxMinutes, maxCost: b.maxCost,
                requireDiff: b.requireDiff, requireTest: b.requireTest, requireCabinetTest: b.requireCabinetTest,
                acceptance: b.acceptance, acceptanceItems: b.acceptanceItems, allowedActions: b.allowedActions
              }) });
            } catch (e) { return json(res, 400, { error: e.message }); }
          }
          return json(res, 405, { error: '方法不支持' });
        }
        const rp = p.match(/^\/api\/review-policies\/([^/]+)\/revoke$/);
        if (rp && req.method === 'POST') {
          try { return json(res, 200, { policy: core.revokeReviewPolicy(decodeURIComponent(rp[1])) }); }
          catch (e) { return json(res, 400, { error: e.message }); }
        }
        const rd = p.match(/^\/api\/reviews\/([^/]+)\/decision$/);
        if (rd && req.method === 'POST') {
          const b = await readBody(req);
          try { return json(res, 200, { review: decideReview(core, decodeURIComponent(rd[1]), {
            decision: b.decision, note: b.note
          }) }); }
          catch (e) { return json(res, 400, { error: e.message }); }
        }
        const ra = p.match(/^\/api\/reviews\/([^/]+)\/acceptance$/);
        if (ra && req.method === 'POST') {
          const b = await readBody(req);
          return json(res, 200, { review: setReviewAcceptance(core, decodeURIComponent(ra[1]), b) });
        }
      }

      if (p === '/api/decisions/open' && req.method === 'GET') {
        return openListPage(res, 'items',
          buildDecisionInbox(core.listOpenDecisions(200, { all: true })), url);
      }
      if (p === '/api/reviews/open' && req.method === 'GET') {
        return openListPage(res, 'reviews',
          core.listOpenReviewCases(200, { all: true }), url);
      }

      // 2B：任务暂停 / 人工接管 / 恢复
      {
        const rm = p.match(/^\/api\/tasks\/([^/]+)\/runtime$/);
        if (rm && req.method === 'POST') {
          const id = decodeURIComponent(rm[1]);
          const b = await readBody(req);
          try {
            const task = core.setTaskRuntimeState(id, b.state, b.note || '');
            return json(res, 200, { task });
          } catch (e) { return json(res, 400, { error: e.message }); }
        }
      }
      {
        const rr = p.match(/^\/api\/reviews\/([^/]+)\/report$/);
        if (rr && req.method === 'POST') {
          const b = await readBody(req);
          try {
            return json(res, 200, { review: core.reportReviewCase(decodeURIComponent(rr[1]), b) });
          } catch (e) { return json(res, 400, { error: e.message }); }
        }
      }

      // 1C-2：决策卡生命周期与确认后续办
      {
        const dm = p.match(/^\/api\/tasks\/([^/]+)\/decisions$/);
        if (dm) {
          const id = decodeURIComponent(dm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (req.method === 'GET') {
            const decisions = core.listDecisions(id, 50);
            const selected = url.searchParams.get('selected');
            if (selected && !decisions.some(d => d.id === selected)) {
              const decision = core.getDecision(selected);
              if (decision?.task_id === id) decisions.push(decision);
            }
            return json(res, 200, {
              decisions: decisions.map((d) => ({
                ...d,
                handoff: d.handoff_id ? core.getHandoff(d.handoff_id) : null
              }))
            });
          }
          if (req.method === 'POST') {
            const b = await readBody(req);
            const project = t.project_id ? core.getProject(t.project_id) : core.findProject(t.project);
            const auth = project ? authSnapshotFor(core, project) : { enabled: false, hash: '' };
            const hash = project ? requirementHash(t, project, {
              filesDir: core.filesDir, imagesDir: core.imagesDir
            }) : '';
            try {
              const decision = core.createDecision({
                taskId: id, question: b.question, options: b.options,
                evidence: b.evidence || {}, recommendation: b.recommendation,
                targetSessionId: b.targetSessionId,
                requirementHash: hash,
                ...(auth.enabled ? {} : {})
              });
              return json(res, 200, { decision });
            } catch (e) {
              return json(res, e.code === 'ETASKDONE' ? 409 : 400, { error: e.message });
            }
          }
          return json(res, 405, { error: '用 GET 或 POST' });
        }
        const one = p.match(/^\/api\/decisions\/([^/]+)(?:\/(transition|resolve))?$/);
        if (one) {
          const id = decodeURIComponent(one[1]);
          const d = core.getDecision(id);
          if (!d) return json(res, 404, { error: '决策不存在' });
          const action = one[2] || '';
          if (!action && req.method === 'GET') {
            return json(res, 200, {
              decision: { ...d, handoff: d.handoff_id ? core.getHandoff(d.handoff_id) : null }
            });
          }
          if (action === 'transition' && req.method === 'POST') {
            const b = await readBody(req);
            try { return json(res, 200, { decision: core.transitionDecision(id, b.action, b.note) }); }
            catch (e) { return json(res, e.code === 'ETASKDONE' ? 409 : 400, { error: e.message }); }
          }
          if (action === 'resolve' && req.method === 'POST') {
            const b = await readBody(req);
            const result = services.resolveDecision(id, b);
            return json(res, result.status, result.body);
          }
        }
      }

      // 1C-1：固定材料交接（用户手动选择接收 Session）
      {
        const hm = p.match(/^\/api\/tasks\/([^/]+)\/handoffs$/);
        if (hm) {
          const id = decodeURIComponent(hm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (req.method === 'GET') {
            return json(res, 200, { handoffs: core.listHandoffs(id, 50) });
          }
          if (req.method === 'POST') {
            const b = await readBody(req);
            const target = core.getSession(String(b.targetSessionId || ''));
            if (!target) return json(res, 404, { error: '接收 Session 不存在' });
            if (target.task_id !== id) return json(res, 400, { error: '接收 Session 不属于这个任务' });
            if (!runner) return json(res, 400, { error: 'Agent 未启用' });

            let role;
            let body;
            let materialHash;
            let refs;
            let key;

            if (b.mode === 'relay') {
              body = String(b.text || '').trim();
              if (!body) return json(res, 400, { error: '转发内容不能为空' });
              if (core.openTurn(target.id)) {
                return json(res, 409, { error: '接收会话还有一轮没结束，请稍后再转发' });
              }
              if (autopilot?.busy(id)) {
                return json(res, 409, { error: '请等待当前自动接力完成，或先停止' });
              }
              role = target.role || 'dev';
              const sourceSessionId = String(b.sourceSessionId || b.source_session_id || '').trim() || null;
              const sourceTurnId = String(b.sourceTurnId || b.source_turn_id || '').trim() || null;
              materialHash = crypto.createHash('sha256').update(body).digest('hex');
              refs = {
                kind: 'relay',
                ...(sourceSessionId ? { sourceSessionId } : {}),
                ...(sourceTurnId ? { sourceTurnId } : {})
              };
              key = crypto.createHash('sha256').update([
                id, 'relay', target.id, sourceTurnId || '', materialHash
              ].join('|')).digest('hex');
            } else {
              role = String(b.role || 'review');
              // 交接只能发送用户实际预览并确认过的固定材料；缺预览或预览
              // 与当前依据不一致都不能发送，避免“看到的”和“发出去的”不同。
              if (!b.previewId) {
                return json(res, 400, { error: '发送固定材料前必须先生成并确认预览' });
              }
              const saved = core.getMaterialPreview(String(b.previewId));
              if (!saved || saved.task_id !== id) return json(res, 400, { error: '材料预览不存在' });
              if (saved.role !== role) return json(res, 400, { error: '材料角色不匹配' });
              const current = materialFor(t, role);
              if (current.hash !== saved.hash) {
                return json(res, 409, { error: '材料依据已变化，请重新预览再发送', preview: saved });
              }
              body = saved.body;
              materialHash = saved.hash;
              refs = saved.refs;
              key = crypto.createHash('sha256').update([
                id, role, target.id, target.agent, saved.hash
              ].join('|')).digest('hex');
            }

            const prior = core.getHandoffByKey(key);
            if (prior && prior.status !== 'failed') {
              return json(res, 200, { handoff: prior, queued: false, reason: 'same handoff already exists' });
            }
            const handoff = core.createHandoff({
              taskId: id, role, targetSessionId: target.id, targetAgent: target.agent,
              materialHash, body, refs,
              idempotencyKey: key, status: 'created'
            });
            if (!core.claimHandoff(handoff.id)) {
              return json(res, 409, {
                error: '交接正在发送或状态不确定，不能重复发送',
                handoff: core.getHandoff(handoff.id)
              });
            }
            try {
              const started = runner.start({ sessionId: target.id, text: body, raw: true });
              // turn_id 先落库：进程如果死在「已发送、未回执」窗口，重启才能核对。
              core.updateHandoff(handoff.id, { turnId: started.turn.id });
              Promise.resolve(started.done).then((turn) => {
                const delivery = handoffDelivery(turn);
                core.updateHandoff(handoff.id, {
                  status: delivery.status,
                  externalRef: turn && turn.external_ref || null,
                  receipt: delivery.receipt,
                  error: turn && turn.status !== 'completed' ? String(turn.error || '') : '',
                  deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null
                });
              }).catch((e) => {
                core.updateHandoff(handoff.id, {
                  status: 'unknown',
                  error: '投递后未拿到回执：' + String(e.message || e).slice(0, 1800)
                });
              });
              return json(res, 202, { handoff: core.getHandoff(handoff.id), queued: true });
            } catch (e) {
              core.releaseHandoff(handoff.id);
              core.updateHandoff(handoff.id, { status: 'failed', error: String(e.message || e).slice(0, 2000) });
              return json(res, 400, { error: e.message, handoff: core.getHandoff(handoff.id) });
            }
          }
          return json(res, 405, { error: '用 GET 或 POST' });
        }
      }

      // H4：只重试「确认未发送」的交接；sending/unknown/有 turn_id 的 failed 一律拒绝。
      {
        const rm = p.match(/^\/api\/handoffs\/([^/]+)\/retry$/);
        if (rm && req.method === 'POST') {
          const h = core.getHandoff(decodeURIComponent(rm[1]));
          if (!h) return json(res, 404, { error: '交接不存在' });
          if (h.status === 'delivered') return json(res, 200, { handoff: h, queued: false, reason: 'already delivered' });
          // 决策续办：任务结案或决策已失效后不能借交接重试把旧决定再发一次。
          // 审阅 / 自动接力等其它交接没有 decision_id，不受这条限制。
          if (h.refs && h.refs.decision_id) {
            const decision = core.getDecision(h.refs.decision_id);
            const task = core.getTask(h.task_id);
            if (task?.status === 'done') {
              return json(res, 409, {
                error: '任务已完成，不能重试续办旧决策；如需继续，请先重新打开任务',
                handoff: h
              });
            }
            if (!decision || decision.status !== 'resolved') {
              return json(res, 409, {
                error: '决策已失效，不能重试续办；请重新发起决策',
                handoff: h
              });
            }
          }
          if (h.status === 'sending' || h.status === 'unknown' || h.turn_id) {
            return json(res, 409, {
              error: '投递状态不确定，不能自动重发；请人工核对目标 Session',
              handoff: h
            });
          }
          if (!runner) return json(res, 400, { error: 'Agent 未启用' });
          const target = core.getSession(h.target_session_id);
          if (!target) return json(res, 404, { error: '接收 Session 不存在' });
          if (!core.claimHandoff(h.id)) {
            return json(res, 409, {
              error: '交接正在发送或状态不确定，不能重复发送',
              handoff: core.getHandoff(h.id)
            });
          }
          try {
            const started = runner.start({ sessionId: target.id, text: h.body, raw: true });
            core.updateHandoff(h.id, { turnId: started.turn.id, error: '' });
            Promise.resolve(started.done).then((turn) => {
              const delivery = handoffDelivery(turn);
              core.updateHandoff(h.id, {
                status: delivery.status,
                externalRef: turn && turn.external_ref || null,
                receipt: delivery.receipt,
                deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null
              });
            }).catch((e) => {
              core.updateHandoff(h.id, { status: 'unknown', error: String(e.message || e).slice(0, 2000) });
            });
            return json(res, 202, { handoff: core.getHandoff(h.id), queued: true });
          } catch (e) {
            core.releaseHandoff(h.id);
            core.updateHandoff(h.id, { status: 'failed', error: String(e.message || e).slice(0, 2000) });
            return json(res, 400, { error: e.message, handoff: core.getHandoff(h.id) });
          }
        }
      }

      // 真实测试证据：命令 + 退出码 + 日志，必须绑定当前已核验的 Diff。
      {
        const tm = p.match(/^\/api\/tasks\/([^/]+)\/(test-evidence|run-tests)$/);
        if (tm && req.method === 'POST') {
          const id = decodeURIComponent(tm[1]);
          const task = core.getTask(id);
          if (!task) return json(res, 404, { error: '任务不存在' });
          const project = task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
          const hash = project ? requirementHash(task, project, {
            filesDir: core.filesDir, imagesDir: core.imagesDir
          }) : '';
          const b = await readBody(req);
          try {
            if (tm[2] === 'run-tests') {
              if (!runner?.withWorkspaceTest) return json(res, 503, { error: '本地测试运行器未启用' });
              const artifact = await runProjectTest({
                core, runner, task, project, requirementHash: hash, diffId: b.diffArtifactId
              });
              return json(res, 200, { artifact });
            }
            const artifact = core.recordTestEvidence({
              taskId: id, command: b.command, exitCode: b.exitCode,
              log: b.log || b.content, note: b.note,
              diffArtifactId: b.diffArtifactId, requirementHash: hash
            });
            return json(res, 200, { artifact });
          } catch (e) {
            return json(res, 400, { error: e.message });
          }
        }
      }

      // 1B-1：证据列表 / 内容 / 版本化共识
      {
        const am = p.match(/^\/api\/tasks\/([^/]+)\/(artifacts|context)$/);
        if (am) {
          const id = decodeURIComponent(am[1]);
          if (!core.getTask(id)) return json(res, 404, { error: '任务不存在' });
          if (am[2] === 'artifacts' && req.method === 'GET') {
            return json(res, 200, { artifacts: core.listArtifacts(id) });
          }
          if (am[2] === 'context') {
            if (req.method === 'GET') {
              return json(res, 200, {
                context: core.getTaskContext(id),
                versions: core.listTaskContext(id, 50)
              });
            }
            if (req.method === 'POST' || req.method === 'PUT') {
              const b = await readBody(req);
              try {
                const context = core.saveTaskContext(id, {
                  body: b.body, structured: b.structured, source: b.source || 'manual',
                  requirementHash: b.requirement_hash || '', expectedVersion: b.expectedVersion
                });
                // 「需求共识」在界面上是一块：保存共识就同步需求说明，
                // 避免标题是 vN、正文却还是旧 brief。
                if (b.syncBrief !== false && String(context.body || '').trim()) {
                  core.setBrief(id, context.body, { source: 'user' });
                }
                return json(res, 200, { context });
              } catch (e) {
                if (e.code === 'ECONFLICT') return json(res, 409, { error: e.message });
                throw e;
              }
            }
          }
          return json(res, 405, { error: '方法不支持' });
        }
        const ar = p.match(/^\/api\/artifacts\/([^/]+)$/);
        if (ar && req.method === 'GET') {
          const a = core.getArtifact(decodeURIComponent(ar[1]));
          if (!a) return json(res, 404, { error: '证据不存在' });
          return serveFile(res, core.artifactPath(a.id), a.media_type);
        }
      }

      {
        const flow = p.match(/^\/api\/tasks\/([^/]+)\/(dispatch|review-plan|blind-plan|rework|confirm-delivery|preview-recovered-commits|register-recovered-commits|run-recovered-delivery|sign-off|uat|stop|delivery)$/);
        if (flow) {
          const id = decodeURIComponent(flow[1]);
          const action = flow[2];
          const task = core.getTask(id);
          if (!task) return json(res, 404, { error: '任务不存在' });
          if (!autopilot) return json(res, 503, { error: '自动接力服务未启用' });
          if (action === 'delivery' && req.method === 'GET') {
            return json(res, 200, { delivery: autopilot.delivery(id, { file: url.searchParams.get('file') }) });
          }
          if (action === 'delivery' || req.method !== 'POST') return json(res, 405, { error: '方法不支持' });
          if (action === 'stop') { autopilot.stop(id); return json(res, 200, { stopped: true }); }
          const b = await readBody(req);
          if (['preview-recovered-commits','register-recovered-commits','run-recovered-delivery'].includes(action)) {
            try {
              if (action === 'preview-recovered-commits') return json(res,200,autopilot.previewRecoveredCommits(id,b || {}));
              if (action === 'register-recovered-commits') return json(res,200,autopilot.registerRecoveredCommits(id,b || {}));
              autopilot.runRecoveredDelivery(id,b || {});
              return json(res,202,{queued:true});
            } catch(e) { return json(res,400,{error:e.message}); }
          }
          if (action === 'uat') return json(res, 200, autopilot.recordUat(id,b));
          if (action === 'sign-off') return json(res, 200, autopilot.signOff(id, b?.acknowledgedDeliveryId, b?.note, { acceptEnvironmentPending: b?.acceptEnvironmentPending === true }));
          if (action === 'review-plan') {
            try {
              autopilot.reviewPlan(id, b || {});
            } catch (e) {
              return json(res, 400, { error: e.message });
            }
          } else if (action === 'blind-plan') {
            try {
              autopilot.blindPlan(id, b || {});
            } catch (e) {
              return json(res, 400, { error: e.message });
            }
          } else if (action === 'confirm-delivery') {
            try {
              autopilot.confirmDelivery(id, b || {});
            } catch (e) {
              return json(res, 400, { error: e.message });
            }
          } else if (action === 'dispatch') {
            const classified = b.fastTrack === true && queue && task.classify_state !== 'done'
              ? () => queue.enqueue(id, { keepProject: true }) : () => queue?.pendingTask?.(id);
            autopilot.dispatch(id, { ...b, classified });
          } else autopilot.rework(id, b);
          return json(res, 202, { queued: true });
        }
      }

  return false;
}
