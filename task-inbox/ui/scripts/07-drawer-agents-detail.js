/* ---------- Agent 会话（阶段 1A） ----------
   和上面的 Cabinet 对话分开两块：
     Cabinet 对话 = 模型返回结构化补丁，直接改这张卡；
     Agent 会话   = 外部 CLI 的持久会话，真正去写代码 / 跑命令。
   混在一起会让人分不清「改成 P1」是改任务还是改代码。 */

const AGENT_TIMEOUT_PRESETS = [
  ['', '默认（30 分钟）'],
  [String(2 * 3600000), '2 小时'],
  [String(6 * 3600000), '6 小时'],
  [String(12 * 3600000), '12 小时'],
  ['0', '不限时（手动停止）']
];

function formatTimeoutLabel(ms) {
  if (ms === 0) return '不限时';
  if (ms > 0) {
    return ms % 3600000 === 0 ? (ms / 3600000) + ' 小时' : Math.max(1, Math.round(ms / 60000)) + ' 分钟';
  }
  return '默认';
}

function timeoutOptionsHTML(currentMs) {
  const cur = currentMs == null ? '' : String(currentMs);
  const opts = AGENT_TIMEOUT_PRESETS.slice();
  if (cur !== '' && !opts.some(([v]) => v === cur)) {
    opts.push([cur, formatTimeoutLabel(Number(cur))]);
  }
  return opts.map(([v, label]) => '<option value="' + esc(v) + '"'
    + (v === cur ? ' selected' : '') + '>' + esc(label) + '</option>').join('');
}

function formatElapsed(iso) {
  if (!iso) return '';
  const diffMs = Math.max(0, Date.now() - Date.parse(iso));
  if (!Number.isFinite(diffMs)) return '';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return '不到 1 分钟';
  if (mins < 60) return mins + ' 分钟';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? (h + ' 小时 ' + m + ' 分') : (h + ' 小时');
}

function shortExtId(id) {
  const s = String(id || '').trim();
  return s.length > 18 ? s.slice(0, 14) + '…' : s;
}

function extractRelayBlock(text) {
  const raw = String(text || '');
  const re = /```[^\n]*\n([\s\S]*?)```/g;
  let last = '';
  let m;
  while ((m = re.exec(raw)) !== null) {
    const inner = String(m[1] || '').trim();
    if (inner) last = inner;
  }
  return last;
}

function agentSessionBusy(s) {
  return !!(s && (s.running || s.status === 'busy'));
}

function agentStatusText(s) {
  if (!s) return '';
  if (s.status === 'unavailable') return '不可用';
  if (agentSessionBusy(s)) return '执行中';
  if (s.status === 'unknown') return '待核对';
  const last = s.last_turn;
  if (!last) return '空闲';
  return TURN_STATUS_LABEL[last.status] || '空闲';
}

function sessionLabel(s){
  const agent = { opencode:'OpenCode', codex:'Codex' }[s.agent] || s.agent;
  return agent + ' · ' + (s.role === 'review' && (s.agent === 'codex' || s.read_only)
    ? '只读审阅' : AGENT_ROLE_LABEL[s.role] || s.role);
}

function agentSectionHTML(t) {
  if (drSessions.unavailable) {
    return '<div class="agent-error" role="alert">会话列表加载失败：' + esc(drSessions.error || '服务暂不可用') + '</div>'
      + '<div class="agent-act"><button type="button" class="mini-btn primary" data-agent-reload="1">重试加载会话</button></div>'
      + '<div class="agent-hint">为避免重复创建会话，请先重试确认已有会话状态。</div>';
  }
  if (drSessions.loading) {
    return '<span class="agent-empty">正在加载会话…</span>';
  }
  const list = drSessions.sessions || [];
  if (!list.length) {
    return '<span class="agent-empty">还没有 Agent 会话。创建会话后可以在这里发送消息。</span>';
  }
  const isUnusedEmpty = s => !s.turn_count && !s.external_session_id && !agentSessionBusy(s) && (s.status || 'idle') === 'idle';
  const primaryList = list.filter(s => !isUnusedEmpty(s));
  const active = list.find(s => s.id === drActiveSessionId) || primaryList[0] || list[0];
  const renderRow = s => {
    const busy = agentSessionBusy(s);
    const st = busy ? 'busy' : (s.status || 'idle');
    const model = s.model ? ' · ' + s.model : '';
    const turns = s.turn_count ? ' · ' + s.turn_count + ' 轮' : '';
    const attached = s.external_session_id && !s.turn_count ? ' · 已挂载' : '';
    const tout = s.timeout_ms != null ? ' · 超时 ' + formatTimeoutLabel(s.timeout_ms) : '';
    return '<div class="agent-row' + (active && active.id === s.id ? ' open' : '') + '">'
      + '<span class="agent-dot ' + esc(st) + '"></span>'
      + '<div class="agent-main">'
      + '<div class="agent-name">' + esc(sessionLabel(s) + model) + '</div>'
      + '<div class="agent-sub">' + esc(agentStatusText(s) + turns + attached + tout) + '</div>'
      + '</div>'
      + (active && active.id === s.id ? '' :
        '<button type="button" class="mini-btn" data-agent-open="' + esc(s.id) + '">打开</button>')
      + '</div>';
  };
  const visible = primaryList.length
    ? list.filter(s => !isUnusedEmpty(s) || (active && active.id === s.id))
    : list;
  const hiddenEmpty = primaryList.length
    ? list.filter(s => isUnusedEmpty(s) && (!active || active.id !== s.id))
    : [];
  const rows = visible.map(renderRow).join('');
  const emptyFold = hiddenEmpty.length
    ? '<details class="flow-adv"><summary>未使用的空会话（' + hiddenEmpty.length + '）</summary>'
      + '<div class="agent-list">' + hiddenEmpty.map(renderRow).join('') + '</div></details>'
    : '';
  return '<div class="agent-list">' + rows + '</div>' + emptyFold + (active ? agentActiveHTML(active, !!t.merged_into) : '');
}

function agentActiveHTML(s, readOnly) {
  const busy = agentSessionBusy(s);
  const last = s.running || s.last_turn;
  const out = [];
  if (last) {
    out.push('<div class="agent-body">');
    let meta = TURN_STATUS_LABEL[last.status] || last.status || '';
    if (busy) {
      const elapsed = formatElapsed(last.started_at || last.created_at);
      if (elapsed) meta += ' · 已运行 ' + elapsed;
      if (s.last_event_at) meta += ' · 距上次事件 ' + formatElapsed(s.last_event_at);
      const effTout = s.effective_timeout_ms != null ? s.effective_timeout_ms : s.timeout_ms;
      if (effTout != null) meta += ' · 超时 ' + formatTimeoutLabel(effTout);
    } else if (last.started_at) {
      meta += ' · ' + ago(last.started_at);
    }
    out.push('<div class="agent-sub">' + esc(meta) + '</div>');
    if (last.summary) {
      out.push('<div class="agent-summary"><div class="ver-h">这一轮摘要</div>'
        + '<div class="agent-summary-body">' + mdToHtml(last.summary) + '</div></div>');
    } else if (last.summary_state === 'running') {
      out.push('<div class="agent-hint">正在整理这一轮摘要…</div>');
    } else if (last.summary_state === 'failed') {
      out.push('<div class="agent-error">摘要失败：' + esc(last.summary_error || '未知原因') + '</div>');
    }
    if (last.result_text) out.push('<details><summary>原始回复</summary><pre class="agent-result">'
      + esc(last.result_text) + '</pre></details>');
    else if (busy) out.push('<div class="agent-hint">' + (s.agent === 'opencode'
      ? '执行中…OpenCode 长耗时命令在结束前不会上报中间事件。'
      : '执行中…结果会在这一块出现。') + '</div>');
    if (last.error) out.push('<div class="agent-error">' + esc(last.error) + '</div>');
    out.push('</div>');
  }
  if (readOnly) return out.join('');
  out.push('<div class="agent-act">');
  if (busy) {
    const turnId = (s.running && s.running.id) || (last && last.id) || '';
    out.push('<button type="button" class="mini-btn" data-agent-stop="' + esc(turnId) + '">停止</button>');
  }
  const canRelay = !busy && last && last.result_text && (drSessions.sessions || []).length >= 2;
  if (canRelay) {
    out.push('<button type="button" class="mini-btn primary" data-agent-relay="' + esc(s.id)
      + '" data-turn-id="' + esc(last.id || '') + '">转发到其他会话</button>');
  }
  out.push('<button type="button" class="mini-btn" data-agent-reconcile="' + esc(s.id) + '">核对状态</button>');
  if (!busy && last && last.summary_state !== 'done') {
    out.push('<button type="button" class="mini-btn" data-agent-summary="' + esc(last.id) + '">'
      + (last.summary_state === 'failed' ? '重试摘要' : '生成摘要') + '</button>');
  }
  out.push('<select class="sel-native" data-sel="inline" data-agent-timeout="' + esc(s.id)
    + '" aria-label="单轮超时"' + (busy ? ' disabled' : '') + '>'
    + timeoutOptionsHTML(s.timeout_ms) + '</select>');
  if (!busy) {
    out.push('<button type="button" class="mini-btn" data-agent-del="' + esc(s.id) + '">删除会话</button>');
  }
  out.push('</div>');
  out.push('<div class="agent-hint">' + (s.status === 'unknown'
    ? '外部会话待核对。核对失败时，可以新建会话继续，旧会话保留供回查。'
    : '在抽屉底部的输入框发消息。') + '</div>');
  out.push('<div class="agent-hint">' + (s.context_seeded_at
    ? '任务需求已随某一轮发送；这里只发你这一轮写的内容。'
    : '下一条消息会自动带上任务需求（标题 / 原文 / 需求说明）。')
    + '</div>');
  if (s.external_session_id) {
    out.push('<div class="agent-hint">外部会话 <code title="' + esc(s.external_session_id) + '">'
      + esc(shortExtId(s.external_session_id)) + '</code></div>');
  }
  out.push('<div class="agent-hint">' + (s.read_only ? '只读审阅范围 ' : '工作目录 ')
    + '<code>' + esc(s.working_directory || '') + '</code></div>');
  return out.join('');
}

function applySessionState(st) {
  if (!st || !st.session) return;
  const next = {
    ...st.session,
    running: st.running || null,
    last_event_at: st.last_event_at ?? null,
    effective_timeout_ms: st.effective_timeout_ms ?? null
  };
  const list = drSessions.sessions || (drSessions.sessions = []);
  const i = list.findIndex(s => s.id === next.id);
  if (i >= 0) list[i] = { ...list[i], ...next };
  else list.push(next);
  if (!drActiveSessionId) drActiveSessionId = next.id;
}

async function refreshAgentSession(id) {
  const taskId = drTaskId;
  const st = await api('GET', '/api/sessions/' + encodeURIComponent(id));
  if (drTaskId === taskId) applySessionState(st);
  return st;
}

async function drReloadSessions() {
  if (!drTaskId) return;
  const id = drTaskId;
  drSessions = { sessions: [], loading: true };
  drRenderAgents();
  try {
    const sessions = await api('GET', '/api/tasks/' + encodeURIComponent(id) + '/sessions');
    if (drTaskId !== id) return;
    drSessions = sessions;
    if (!drActiveSessionId && drSessions.sessions?.length) {
      drActiveSessionId = drSessions.sessions[0].id;
    }
    drRenderAgents();
    if (drTask) drRenderOverview(drTask);
    drRenderTabs();
    drSyncTabs();
    const busy = (drSessions.sessions || []).find(agentSessionBusy);
    if (busy) pollAgentSession(busy.id);
  } catch (err) {
    if (drTaskId !== id) return;
    drSessions = { sessions: [], unavailable: true, error: err?.message || '会话服务暂时不可用' };
    drRenderAgents();
    if (drTask) drRenderOverview(drTask);
    drRenderTabs();
  }
}

async function drReloadReviews() {
  if (!drTaskId) return;
  const id = drTaskId;
  const target = drTarget;
  drReviews = { latest: null, cases: [], policies: [], loading: true };
  if (drTask) drRenderDetail(drTask);
  try {
    const reviews = await api('GET', '/api/tasks/' + encodeURIComponent(id) + '/reviews'
      + (target?.section === 'review' ? '?selected=' + encodeURIComponent(target.record) : ''));
    if (drTaskId !== id) return;
    drReviews = reviews || { latest: null, cases: [], policies: [] };
    if (drTask) drRenderDetail(drTask);
    drSyncTabs();
  } catch (err) {
    if (drTaskId !== id) return;
    drReviews = { latest: null, cases: [], policies: [], unavailable: true, error: err?.message || '审阅服务暂时不可用' };
    if (drTask) drRenderDetail(drTask);
    drSyncTabs();
  }
}

/* 只重绘 Agent 区，不重绘整个抽屉：否则轮询会把用户正在打的字清掉。 */
function drRenderAgents() {
  if (!drTask) return;
  const host = $('#drAgents');
  if (!host) return;
  const list = $('#agentList') || host;
  const n = (drSessions.sessions || []).length;
  const blockedNew = !!drSessions.unavailable;
  list.innerHTML = '<div class="sect dr-agents-top"><div class="sect-h">'
    + '<span>Agent 会话' + (n ? ' ' + n : '') + '</span><span class="spacer"></span>'
    + (drTask.merged_into ? '' : '<button type="button" class="mini-btn" data-agent-new="1"'
      + (blockedNew ? ' disabled' : '')
      + ' title="自定义 Agent、角色与工作目录">自定义新建…</button>')
    + '</div></div>'
    + '<div id="agentBody">' + agentSectionHTML(drTask) + '</div>';
  initAgentQuick();
  const quickGo = $('#agentQuickGo');
  if (quickGo) quickGo.disabled = blockedNew;
  const newBtn = list.querySelector('[data-agent-new]');
  if (newBtn) newBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    drStartAgent(drTask);
  });
  bindAgentEvents(drTask);
  drRenderTabs();
  drFootSync();
}

/* 会话页顶部的快捷启动条：[角色] [模型] [启动/打开]。
   项目已配主目录时一键即开；没配目录才退回完整弹窗去选目录。 */
let agentQuickCombo = null;
let agentQuickReady = false;

function initAgentQuick(){
  if (agentQuickReady) return;
  const host = $('#agentQuick');
  if (!host) return;
  agentQuickReady = true;
  const roles = ['plan', 'dev', 'review', 'test'];
  host.innerHTML = '<select class="agent-quick-role sel-native" data-sel="inline" aria-label="会话角色">'
    + roles.map(r => '<option value="' + r + '"' + (r === 'dev' ? ' selected' : '') + '>'
      + esc(AGENT_ROLE_LABEL[r] || r) + '</option>').join('')
    + '</select>'
    + comboMarkup('agentQuickModel', '角色默认模型')
    + '<button type="button" class="mini-btn primary" id="agentQuickGo">启动 / 打开会话</button>';
  host.querySelector('#agentQuickModel').setAttribute('aria-label', '会话模型');
  buildSels(host);
  selSync();
  const roleSel = host.querySelector('.agent-quick-role');
  agentQuickCombo = comboFrom('agentQuickModel', () => agentForTaskRole(roleSel?.value || 'dev'));
  agentQuickCombo.refresh();
  const applyRoleModel = () => {
    const role = roleSel?.value || 'dev';
    agentQuickCombo.setValue(modelForTaskRole(role, agentForTaskRole(role)));
    agentQuickCombo.refresh();
  };
  roleSel?.addEventListener('change', applyRoleModel);
  ensureRoleDefaults().then(() => {
    applyRoleModel();
    ensureModelCatalogue().then(() => agentQuickCombo.refresh());
  });
  host.querySelector('#agentQuickGo')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget;
    if (drTask?.merged_into || drTask?.archived_at) { toast('只读任务不能启动会话'); return; }
    const role = host.querySelector('.agent-quick-role')?.value || 'dev';
    const model = agentQuickCombo ? agentQuickCombo.value() : '';
    const project = projectForTask(drTask);
    const primary = ((project && project.dirs) || []).find(x => x.primary)
      || ((project && project.dirs) || [])[0];
    if (!primary) { drStartAgent(drTask, role); return; }
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/sessions', {
        role, working_directory: primary.path, ...(model ? { model } : {})
      });
      drActiveSessionId = r.session.id;
      await drLoad();
      toast(r.created ? '已启动' + (AGENT_ROLE_LABEL[role] || role) + '会话' : '已打开已有会话');
    } catch (err) {
      toast('启动失败：' + err.message);
    } finally {
      btn.disabled = false;
    }
  });
}

function drRenderAgent() {
  drRenderAgents();
  if (drTask) drRenderOverview(drTask);
}

function drRenderTabs() {
  const host = $('#drTabs');
  if (!host) return;
  host.querySelectorAll('[data-dr-tab]').forEach(b => {
    const active = b.dataset.drTab === drTab;
    b.classList.toggle('on', active);
    b.setAttribute('aria-pressed', String(active));
  });
  const n = (drSessions.sessions || []).length;
  const cnt = $('#drAgentsCnt');
  if (cnt) {
    cnt.textContent = drSessions.unavailable ? '!' : (n ? String(n) : '');
    cnt.title = drSessions.unavailable ? '会话加载失败' : '';
  }
  const dot = $('#drAgentDot');
  if (dot) {
    dot.style.display = (drSessions.sessions || [])
      .some(s => s.status === 'busy' || s.running) ? 'inline-block' : 'none';
  }
}

function drSyncTabs() {
  $('#drTabBody').dataset.tab = drTab;
  const agents = drTab === 'agents';
  $('#drDetail').hidden = agents;
  $('#drOverview').hidden = drTab !== 'req';
  $('#drManage').hidden = drTab !== 'materials' || !drTask
    || !drTask.has_merge || !!drTask.merged_into;
  $('#drAgents').hidden = !agents;
  $('#drFoot').hidden = !(agents || (drTab === 'req' && drFlowAi)) || !!drTask?.merged_into;
  $('#drBack').hidden = drTab !== 'action';
  for (const section of $('#drSections').children) {
    section.hidden = drTab === 'action' ? section.dataset.k !== drTarget?.section
      : !section.dataset.view.split(' ').includes(drTab);
  }
  drRenderTabs();
  drFootSync();
}

function drShow(view, section = '', record = ''){
  const rerender = !!drTarget || view === 'action' || drDecisions.length > 0;
  drTarget = view === 'action' ? { section, record } : null;
  drTab = view;
  $('#drMore').open = false;
  if (view === 'agents' && record) {
    drActiveSessionId = record;
    drRenderAgents();
  }
  if (rerender && drTask) drRenderDetail(drTask);
  else drSyncTabs();
  if (section === 'manage') {
    const manage = $('#drManage');
    if (manage && !manage.hidden) {
      manage.scrollIntoView({ block:'nearest' });
      const focusEl = $('#drUnmerge');
      if (focusEl && !focusEl.hidden) focusEl.focus({ preventScroll:true });
      return;
    }
    const rel = $('#drSections .sect[data-k="rel"]');
    if (rel && !rel.hidden) {
      rel.scrollIntoView({ block:'nearest' });
      rel.querySelector('.sect-toggle')?.focus({ preventScroll:true });
      return;
    }
  }
  if (section) {
    const node = $('#drSections .sect[data-k="' + CSS.escape(section) + '"]');
    const toggle = node?.querySelector('.sect-toggle');
    if (node && !node.hidden) {
      node.classList.add('open');
      toggle?.setAttribute('aria-expanded', 'true');
      toggle?.focus({ preventScroll: true });
      node.scrollIntoView({ block:'nearest' });
      return;
    }
  }
  $('#drDetail').scrollTop = 0;
  const tab = $('#drTabs [data-dr-tab="' + CSS.escape(view) + '"]');
  (tab || $('#drBack')).focus({ preventScroll: true });
}

function drFootSync() {
  const foot = $('#drFoot');
  const input = $('#drInput');
  if (!foot || !input) return;
  const mode = drTab === 'agents' ? 'agent' : 'chat';
  const composer = mode === 'agent' ? drActiveSessionId : null;
  if (drFootMode !== mode || drComposerSession !== composer) {
    if (drFootMode === 'chat') {
      if (drTaskId) {
        if (input.value) drChatDrafts.set(drTaskId, input.value);
        else drChatDrafts.delete(drTaskId);
      }
    } else if (drComposerSession) {
      if (input.value) drAgentDrafts.set(drComposerSession, input.value);
      else drAgentDrafts.delete(drComposerSession);
    }
    input.value = mode === 'chat'
      ? (drTaskId ? drChatDrafts.get(drTaskId) || '' : '')
      : (composer ? drAgentDrafts.get(composer) || '' : '');
    drFootMode = mode;
    drComposerSession = composer;
  }
  const active = (drSessions.sessions || []).find(s => s.id === drActiveSessionId);
  const recipient = mode === 'agent' ? (active ? sessionLabel(active) : 'Agent 会话') : 'Cabinet · 快捷澄清';
  foot.dataset.mode = mode;
  const chTag = $('#drChannelTag');
  if (chTag) chTag.textContent = mode === 'agent' ? '发给当前 Agent' : '发给 Cabinet';
  $('#drRecipient').textContent = recipient;
  const chNote = $('#drChannelNote');
  if (chNote) {
    chNote.textContent = mode === 'agent'
      ? (active ? '直接向该会话发送本轮指令' : '请先在上方选择或新建 Agent 会话')
      : '仅讨论与整理需求，不直接发给执行中的 Agent';
  }
  input.placeholder = mode === 'agent'
    ? (active ? '给 ' + recipient + ' 发消息…' : '先在上方新建 Agent 会话')
    : '补充澄清 / 改标题·项目·优先级…';
  const attach = $('#drAttachBtn');
  if (attach) attach.style.display = mode === 'agent' ? 'none' : '';
  const clear = $('#drClear');
  if (clear) clear.style.display = mode === 'agent' ? 'none' : '';
  const thumbs = $('#drThumbs');
  if (thumbs) thumbs.style.display = mode === 'agent' ? 'none' : '';
  const hint = foot.querySelector('.dr-row .hint');
  if (hint) {
    hint.textContent = mode === 'agent'
      ? 'Ctrl+Enter 发送 · 只发这一轮的内容'
      : 'Enter 发送 · Shift+Enter 换行 · 可贴图 / 拖文件';
  }
  input.disabled = mode === 'agent' && (!active || ['paused', 'taken_over'].includes(drTask?.runtime_state));
  $('#drSend').disabled = input.disabled || (mode === 'agent' ? agentSessionBusy(active) : drBusy);
  autoGrow();
}

function drFootSend() {
  if (drTab === 'agents') {
    if (!drActiveSessionId) { toast('先挂一个 Agent 会话'); return; }
    drSendAgent(drActiveSessionId, $('#drInput').value);
    return;
  }
  drSend();
}

function bindAgentEvents(t) {
  const host = $('#agentBody');
  if (!host) return;
  host.querySelectorAll('[data-agent-open]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      drActiveSessionId = btn.dataset.agentOpen;
      drRenderAgent();
      drFootSync();
    });
  });
  const stop = host.querySelector('[data-agent-stop]');
  if (stop) {
    stop.addEventListener('click', (e) => {
      e.stopPropagation();
      drStopAgent(stop.dataset.agentStop);
    });
  }
  const sum = host.querySelector('[data-agent-summary]');
  if (sum) {
    sum.addEventListener('click', async (e) => {
      e.stopPropagation();
      sum.disabled = true;
      sum.textContent = '整理中…';
      try {
        const r = await api('POST', '/api/turns/' + encodeURIComponent(sum.dataset.agentSummary) + '/summary', { force: true });
        const cur = (drSessions.sessions || []).find(x => x.id === drActiveSessionId);
        if (cur && r.turn) cur.last_turn = r.turn;
        drRenderAgent();
        toast('摘要已更新');
      } catch (err) {
        toast('摘要失败：' + err.message);
        sum.disabled = false;
        sum.textContent = '重试摘要';
      }
    });
  }
  const rec = host.querySelector('[data-agent-reconcile]');
  if (rec) {
    rec.addEventListener('click', (e) => {
      e.stopPropagation();
      drReconcileAgent(rec.dataset.agentReconcile);
    });
  }
  const timeoutSel = host.querySelector('[data-agent-timeout]');
  if (timeoutSel) {
    buildSels(host);
    selSync();
    timeoutSel.addEventListener('change', async (e) => {
      e.stopPropagation();
      const sid = timeoutSel.dataset.agentTimeout;
      const raw = timeoutSel.value;
      const val = raw === '' ? null : Number(raw);
      timeoutSel.disabled = true;
      try {
        const r = await api('PATCH', '/api/sessions/' + encodeURIComponent(sid), { timeout_ms: val });
        const cur = (drSessions.sessions || []).find(x => x.id === sid);
        if (cur && r.session) cur.timeout_ms = r.session.timeout_ms;
        drRenderAgent();
        toast('单轮超时已更新（下一轮生效）');
      } catch (err) {
        toast('更新超时失败：' + err.message);
        drRenderAgent();
      }
    });
  }
  const relayBtn = host.querySelector('[data-agent-relay]');
  if (relayBtn) {
    relayBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sid = relayBtn.dataset.agentRelay;
      const turnId = relayBtn.dataset.turnId || '';
      const src = (drSessions.sessions || []).find(x => x.id === sid);
      if (src) openRelayDialog(src, turnId);
    });
  }
  const del = host.querySelector('[data-agent-del]');
  if (del) {
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!await askConfirm('删除这个 Agent 会话？', '历史轮次和事件文件会一起删除。', '删除会话')) return;
      try {
        await api('DELETE', '/api/sessions/' + encodeURIComponent(del.dataset.agentDel));
        drActiveSessionId = null;
        await drLoad();
        toast('会话已删除');
      } catch (err) {
        toast('删除失败：' + err.message);
      }
    });
  }
}

async function drSendAgent(sessionId, text) {
  const clean = String(text || '').trim();
  if (!clean) { toast('说点什么再发送'); return; }
  if (!sessionId) { toast('先挂一个 Agent 会话'); return; }
  const s = (drSessions.sessions || []).find(x => x.id === sessionId);
  if (!s) { toast('会话不存在，刷新后再试'); return; }
  const taskId = drTaskId;
  try {
    const r = await api('POST', '/api/sessions/' + encodeURIComponent(sessionId) + '/turns', { text: clean });
    if (drTaskId !== taskId) return;
    s.running = r.turn;
    s.status = 'busy';
    s.last_turn = { ...(s.last_turn || {}), ...r.turn };
    const input = $('#drInput');
    if (input && drComposerSession === sessionId && input.value.trim() === clean) input.value = '';
    if (drAgentDrafts.get(sessionId)?.trim() === clean) drAgentDrafts.delete(sessionId);
    drRenderAgent();
    drFootSync();
    pollAgentSession(sessionId);
  } catch (e) {
    toast('发送失败：' + e.message);
  }
}

async function drStopAgent(turnId) {
  if (!turnId) { toast('这一轮还没拿到 Turn ID，稍等一下再试'); return; }
  const s = (drSessions.sessions || []).find(x =>
    (x.running && x.running.id === turnId) || (x.last_turn && x.last_turn.id === turnId));
  try {
    await api('POST', '/api/turns/' + encodeURIComponent(turnId) + '/interrupt');
    if (s) pollAgentSession(s.id);
    drRenderAgent();
  } catch (e) {
    toast('停止失败：' + e.message);
  }
}

async function drReconcileAgent(sessionId) {
  try {
    const r = await api('POST', '/api/sessions/' + encodeURIComponent(sessionId) + '/reconcile');
    const last = r.session && r.session.last_turn;
    const busy = !!(r.session && (r.session.status === 'busy'
      || (r.turn && ['queued', 'running'].includes(r.turn.status))
      || (last && ['queued', 'running'].includes(last.status))));
    applySessionState({ session: r.session, running: busy ? (r.turn || last) : null });
    drRenderAgent();
    if (r.error) toast('核对失败：' + r.error);
    else if (busy) {
      // 核对完还在跑：不能停轮询，否则结果又不会自己出现
      pollAgentSession(sessionId);
      toast('仍在执行，继续刷新');
    } else toast('已核对');
  } catch (e) {
    toast('核对失败：' + e.message);
  }
}

function pollAgentSession(id) {
  clearInterval(drAgentTimer);
  drAgentFailures = 0;
  const taskId = drTaskId;
  const tick = async () => {
    if (drTaskId !== taskId) { clearInterval(drAgentTimer); drAgentTimer = null; return; }
    try {
      const st = await refreshAgentSession(id);
      drAgentFailures = 0;
      if (drTaskId === taskId) drRenderAgent();
      if (!st.running && st.session.status !== 'busy') {
        clearInterval(drAgentTimer);
        drAgentTimer = null;
      }
    } catch {
      drAgentFailures++;
      if (drAgentFailures >= 3) {
        clearInterval(drAgentTimer);
        drAgentTimer = null;
        toast('状态刷新失败，点核对重试');
      }
    }
  };
  tick();
  drAgentTimer = setInterval(tick, 2000);
}

function openRelayDialog(sourceSession, turnId) {
  const others = (drSessions.sessions || []).filter(x => x.id !== sourceSession.id);
  if (!others.length) { toast('请先在这张任务卡下再建一个会话'); return; }
  const rawText = String((sourceSession.last_turn && sourceSession.last_turn.result_text) || '').trim();
  if (!rawText) { toast('上一轮没有可转发的正文'); return; }
  const block = extractRelayBlock(rawText);
  const hasToggle = Boolean(block && block !== rawText);
  let mode = hasToggle ? 'block' : 'full';
  const targetOpts = others.map(x => '<option value="' + esc(x.id) + '">'
    + esc(sessionLabel(x) + (x.model ? ' · ' + x.model : '') + (agentSessionBusy(x) ? '（忙碌）' : ''))
    + '</option>').join('');

  const dlg = relDialog({
    title: '转发到其他会话',
    hint: '确认后直接发送到目标会话，并记入协作交接记录（不走固定审阅模板）。',
    submitLabel: '确认发送',
    wide: true,
    bodyHTML: '<div class="agent-form">'
      + '<label><span>目标会话</span><select class="relay-target sel-native" data-sel="field">'
      + targetOpts + '</select></label>'
      + '<div class="agent-act">'
      + '<span class="agent-hint">' + (hasToggle ? '已自动提取最后一个代码块，可直接编辑。' : '已填入整条回复，可直接编辑。') + '</span>'
      + (hasToggle ? '<button type="button" class="mini-btn" data-relay-toggle="1">改为全文</button>' : '')
      + '</div>'
      + '<textarea class="rel-split relay-text" rows="12" aria-label="转发内容"></textarea>'
      + '</div>',
    onSubmit: async () => {
      const targetSessionId = dlg.querySelector('.relay-target').value;
      const text = dlg.querySelector('.relay-text').value.trim();
      if (!targetSessionId) throw new Error('请选择目标会话');
      if (!text) throw new Error('转发内容不能为空');
      const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/handoffs', {
        mode: 'relay',
        targetSessionId,
        sourceSessionId: sourceSession.id,
        sourceTurnId: turnId || undefined,
        text
      });
      drActiveSessionId = targetSessionId;
      await drLoad();
      if (r.queued) {
        pollAgentSession(targetSessionId);
        toast('已转发并开始执行');
      } else {
        toast('该内容已转发过，未重复发送');
      }
    }
  });
  buildSels(dlg);
  selSync();
  const ta = dlg.querySelector('.relay-text');
  if (ta) ta.value = hasToggle ? block : rawText;
  const toggleBtn = dlg.querySelector('[data-relay-toggle]');
  if (toggleBtn && ta) {
    toggleBtn.addEventListener('click', () => {
      mode = mode === 'block' ? 'full' : 'block';
      ta.value = mode === 'block' ? block : rawText;
      toggleBtn.textContent = mode === 'block' ? '改为全文' : '仅取代码块';
    });
  }
}

/* 新建会话：复用关系弹窗的壳，不另造一套 modal。 */
async function drStartAgent(t, preselectRole = 'dev') {
  if (!t) return;
  await ensureModelCatalogue();
  let info = { agents: [], roles: [] };
  try { info = await api('GET', '/api/agents'); } catch { /* 降级成只有 OpenCode */ }
  const project = (store.projects || []).find(p => p.id === t.project_id)
    || (store.projects || []).find(p => p.name === t.project);
  const dirs = (project && project.dirs) || [];
  const primary = dirs.find(d => d.primary) || dirs[0];
  const roles = (info.roles && info.roles.length) ? info.roles : ['dev'];
  const roleOpts = roles.map(r => '<option value="' + esc(r) + '"'
    + (r === preselectRole ? ' selected' : '') + '>' + esc(AGENT_ROLE_LABEL[r] || r) + '</option>').join('');
  const opencode = (info.agents || []).find(a => a.kind === 'opencode');
  const codex = (info.agents || []).find(a => a.kind === 'codex');
  const agentOpts = '<option value="opencode"' + (opencode && opencode.available ? '' : ' disabled') + '>'
    + 'OpenCode' + (opencode && opencode.available ? '' : '（不可用）') + '</option>'
    + '<option value="codex"' + (codex && codex.available ? '' : ' disabled') + '>'
    + 'Codex（审阅）' + (codex && codex.available ? '' : '（不可用）') + '</option>';

  const dlg = relDialog({
    title: '新建 Agent 会话',
    hint: '首轮发送会自动带上任务需求；已有会话下一条补一次。会话建立后工作目录不能改，Agent 会在这个目录直接执行命令（自动批准权限）。',
    submitLabel: '创建会话',
    wide: true,
    bodyHTML: '<div class="agent-form">'
      + '<label><span>角色</span><select class="agent-role sel-native" data-sel="field">' + roleOpts + '</select></label>'
      + '<label><span>Agent</span><select class="agent-agent sel-native" data-sel="field">' + agentOpts + '</select></label>'
      + '<label><span>工作目录</span><div class="agent-dir-row">'
      + '<input class="agent-dir" value="' + esc((primary && primary.path) || '') + '" placeholder="D:\\WorkFiles\\code\\...">'
      + '<button type="button" class="mini-btn" data-pick-dir="1">选目录</button>'
      + '</div></label>'
      + '<div><label for="agent-model">模型</label>'
      + comboMarkup('agent-model', '留空 = 用 Agent 默认模型') + '</div>'
      + '<label><span>已有外部会话 ID（选填）</span>'
      + '<input class="agent-ext-id" placeholder="ses_... 或 codex://threads/...">'
      + '</label>'
      + '<div class="agent-hint">挂载已有会话后默认不重复注入任务背景。如 Codex Desktop 正打开该线程，发送可能因占锁失败。</div>'
      + '<label><span>单轮超时</span>'
      + '<select class="agent-timeout sel-native" data-sel="field">' + timeoutOptionsHTML(null) + '</select>'
      + '</label>'
      + '</div>',
    onSubmit: async () => {
      const role = dlg.querySelector('.agent-role').value;
      const agent = dlg.querySelector('.agent-agent').value;
      const dir = dlg.querySelector('.agent-dir').value.trim();
      const model = dlg.querySelector('#agent-model').value.trim();
      const extId = dlg.querySelector('.agent-ext-id').value.trim();
      const toutRaw = dlg.querySelector('.agent-timeout').value;
      if (!dir) throw new Error('工作目录不能为空');
      const r = await api('POST', '/api/tasks/' + encodeURIComponent(t.id) + '/sessions', {
        role, agent, working_directory: dir,
        model: model || undefined,
        ...(extId ? { external_session_id: extId } : {}),
        ...(toutRaw !== '' ? { timeout_ms: Number(toutRaw) } : {})
      });
      drActiveSessionId = r.session.id;
      await drLoad();
      toast(extId ? '已挂载外部会话' : (r.created ? '已创建 Agent 会话' : '已打开已有会话'));
    }
  });

  // relDialog 是动态插进来的，两个 select 要在这里套自定义下拉壳；
  // 只套壳不回填会让按钮空白，所以 selSync 也得跟一次。
  buildSels(dlg);
  selSync();

  // 模型：按角色默认 / 项目默认预填，候选随 Agent 切换。
  // 服务端仍会按「手选 > 项目 > 角色默认 > CLI」再解析一次，
  // 这里预填只是让人看见将要用的东西。
  let roleDefaults = {};
  try { roleDefaults = (await api('GET', '/api/settings')).role_defaults || {}; } catch { /* 用空默认 */ }
  appRoleDefaults = roleDefaults;
  const modelCombo = comboFrom('agent-model', () => dlg.querySelector('.agent-agent').value);
  modelCombo.refresh();
  const agentSel = dlg.querySelector('.agent-agent');
  const roleSel = dlg.querySelector('.agent-role');
  const applyRoleDefaults = () => {
    const role = roleSel.value;
    const wantAgent = agentForTaskRole(role);
    if ([...agentSel.options].some(o => o.value === wantAgent && !o.disabled)) agentSel.value = wantAgent;
    selSync();
    modelCombo.setValue(modelForTaskRole(role, wantAgent));
    modelCombo.refresh();
  };
  applyRoleDefaults();
  roleSel.addEventListener('change', applyRoleDefaults);
  // 手换 Agent 时，模型跟着换成该 Agent 形状的默认值，避免把 magpie/... 塞给 Codex。
  agentSel.addEventListener('change', () => {
    modelCombo.setValue(modelForTaskRole(roleSel.value, agentSel.value));
    modelCombo.refresh();
  });

  dlg.querySelector('[data-pick-dir]')?.addEventListener('click', async () => {
    const input = dlg.querySelector('.agent-dir');
    try {
      const r = await pickDirectory(input.value);
      if (r.path) input.value = r.path;
    } catch (e) {
      toast('选目录失败：' + e.message);
    }
  });
}

let drTask = null;

function drRenderDetail(t){
  drTask = t;
  drRenderOverview(t);
  const host = $('#drSections');
  const secs = buildSections(t);
  const gaps = gapsSection(t);
  if (gaps) secs.unshift(gaps);
  if (drTab === 'action' && !secs.some(sec => sec.key === drTarget.section)) {
    secs.push({ key: drTarget.section, title:'记录不可用', body:'请返回概览并刷新任务。' });
  }

  const opened = new Set([...host.querySelectorAll('.sect.open')].map(e => e.dataset.k));
  if (!host.childElementCount) {
    for (const key of ['raw', 'brief', 'gaps']) opened.add(key);
  }

  host.innerHTML = secs.map(sec => {
    if (sec.heading) return '<h3 class="sect-group-h" data-view="materials">' + esc(sec.heading) + '</h3>';
    const open = opened.has(sec.key) || sec.key === drTarget?.section;
    const view = sec.key === 'gaps' ? (t.runtime_state === 'active' && !t.archived_at && !t.merged_into && t.status !== 'done' ? 'materials' : 'req')
      : 'materials';
    return '<section class="sect' + (open ? ' open' : '') + '" data-k="' + sec.key + '" data-view="' + view + '">'
      + '<div class="sect-h"><button type="button" class="sect-toggle" aria-expanded="' + open + '" aria-controls="dr-sec-' + sec.key + '">'
      + '<span class="arw" aria-hidden="true">▶</span><span>' + esc(sec.title) + '</span></button>'
      + '<span class="spacer"></span>' + (t.merged_into ? '' : sec.action || '') + '</div>'
      + '<div class="sect-b" id="dr-sec-' + sec.key + '">' + sec.body + '</div></section>';
  }).join('');
  buildSels(host);
  selSync();

  // 折叠
  host.querySelectorAll('.sect-h').forEach(h => {
    h.addEventListener('click', (e) => {
      if (e.target.closest('button:not(.sect-toggle)')) return;
      const open = h.parentElement.classList.toggle('open');
      h.querySelector('.sect-toggle').setAttribute('aria-expanded', String(open));
    });
  });

  // 原文就地编辑：「编辑」把正文换成 textarea，保存走 PATCH payload.text
  const rawBtn = host.querySelector('[data-raw-edit]');
  if (rawBtn) rawBtn.addEventListener('click', (e) => { e.stopPropagation(); drEditRaw(); });

  // 关系区的两个动作。挂在这里而不是 document 委托，因为它们只在这一屏幕里存在，
  // 而且要拿 drTask（当前这张卡的完整数据）去拼请求。
  const mergeBtn = host.querySelector('[data-merge]');
  if (mergeBtn) {
    mergeBtn.addEventListener('click', (e) => { e.stopPropagation(); drStartMerge(drTask); });
  }
  const splitBtn = host.querySelector('[data-split]');
  if (splitBtn) {
    splitBtn.addEventListener('click', (e) => { e.stopPropagation(); drStartSplit(drTask); });
  }
  // 关系行：点一下跳到对端那张卡。卡片徽章的浮层里有这套绑定了，
  // 抽屉里这份是另一处 DOM，不绑就点不动（第一版漏了，点上去像没反应）。
  host.querySelectorAll('.rel-row[data-goto]').forEach(row => {
    const go = (e) => {
      // 行尾的「取消」按钮有自己的行为，别让它顺手把对端那张卡打开
      if (e.target.closest('[data-dep-del]') || e.target.closest('[data-parent-del]')) return;
      e.stopPropagation();
      drOpen(row.dataset.goto);
    };
    row.addEventListener('click', go);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(e); }
    });
  });

  // 依赖：加前置 / 取消前置 / 清掉断链警告
  const depBtn = host.querySelector('[data-add-dep]');
  if (depBtn) {
    depBtn.addEventListener('click', (e) => { e.stopPropagation(); drAddDep(drTask); });
  }
  host.querySelectorAll('[data-dep-del]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!await askConfirm('取消这条前置？', '已完成的状态不受影响。', '取消前置')) return;
      try {
        await api('DELETE', '/api/links/' + encodeURIComponent(btn.dataset.depDel));
        await drLoad();
        await refresh();
        toast('已取消这条前置');
      } catch (err) { toast('取消失败：' + err.message); }
    });
  });
  // 层级：挂到父卡下 / 解除上下级
  const parentBtn = host.querySelector('[data-set-parent]');
  if (parentBtn) {
    parentBtn.addEventListener('click', (e) => { e.stopPropagation(); drSetParent(drTask); });
  }
  host.querySelectorAll('[data-parent-del]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!await askConfirm('解除这条上下级？', '任务会保留，状态将按剩余子项重新计算。', '解除关系')) return;
      try {
        await api('DELETE', '/api/links/' + encodeURIComponent(btn.dataset.parentDel));
        await drLoad();
        await refresh();
        toast('已解除上下级');
      } catch (err) { toast('解除失败：' + err.message); }
    });
  });
  const warnClear = host.querySelector('[data-warn-clear]');
  if (warnClear) {
    warnClear.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api('PATCH', '/api/tasks/' + encodeURIComponent(drTask.id), { link_warn: '' });
        await drLoad();
        await refresh();
      } catch (err) { toast('清不掉：' + err.message); }
    });
  }

  // 1B：手动查证 / 重新查证。自动触发只覆盖开发、运维类任务；
  // 这里是用户对任何有项目目录的卡强制跑一次的入口。
  const verifyBtn = host.querySelector('[data-verify]');
  const verifyEnable = host.querySelector('[data-verify-enable]');
  const verifyAuto = host.querySelector('[data-verify-auto]');
  if (verifyEnable) {
    verifyEnable.addEventListener('click', async (e) => {
      e.stopPropagation();
      verifyEnable.disabled = true;
      verifyEnable.textContent = '开启中…';
      try {
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/verify',
          { enableProject: true, force: true });
        await drLoad();
        await refresh();
        if (r.verification) watchVerify(drTaskId);
        toast(r.queued ? '已开启项目只读查证并开始查库' : (r.reason || '查证已提交'));
      } catch (err) {
        toast('开启失败：' + err.message);
        verifyEnable.disabled = false;
        verifyEnable.textContent = '开启本项目只读查证并查库';
      }
    });
  }
  if (verifyAuto) verifyAuto.addEventListener('change', () =>
    drQuick({ verify_auto: verifyAuto.value ? verifyAuto.value === 'on' : null }));
  if (verifyBtn) {
    verifyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const old = verifyBtn.textContent;
      verifyBtn.textContent = '排队中…';
      verifyBtn.disabled = true;
      try {
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/verify',
          { force: true });
        if (r.error) throw new Error(r.error);
        await drLoad();
        if (r.verification) watchVerify(drTaskId);
        toast(r.queued ? '已提交查证' : (r.reason || '已有查证结果'));
      } catch (err) {
        toast('查证失败：' + err.message);
        verifyBtn.textContent = old;
        verifyBtn.disabled = false;
      }
    });
  }

  // 1B-0：未决业务取舍的决定。只有用户点这里才改 dev_ready。
  host.querySelectorAll('[data-verify-decision]').forEach(dec => {
    dec.addEventListener('click', async (e) => {
      e.stopPropagation();
      const decision = dec.dataset.verifyDecision;
      const needNote = decision === 'skip';
      const note = needNote ? await askText('跳过查证待确认项的依据', '会记录在决定里，之后仍可回查。') : '';
      if (note === null) return;
      if (needNote && !note.trim()) { toast('跳过需要写一句依据'); return; }
      try {
        const r = await api('POST', '/api/verifications/' + encodeURIComponent(drTask.verification.id) + '/decision',
          { decision, note });
        drTask = r.task;
        drTask.verification = r.verification;
        drTask.verification_current = true;
        await drLoad();
        await refresh();
        toast(decision === 'blocked' ? '已转为待澄清' : '已记录你的开工决定');
      } catch (err) { toast('记录决定失败：' + err.message); }
    });
  });

  // 1C-1：用户确认后把固定材料交给选中的审阅 Session。
  const handoffBtn = host.querySelector('[data-handoff-send]');
  if (handoffBtn) {
    handoffBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const target = host.querySelector('.handoff-target');
      if (!target || !target.value) { toast('先选择一个审阅 Session'); return; }
      handoffBtn.disabled = true;
      handoffBtn.textContent = '发送中…';
      try {
        if (!drMaterial || !drMaterial.id) { toast('先预览材料再发送'); return; }
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/handoffs', {
          role: drMaterial.role, targetSessionId: target.value, previewId: drMaterial.id
        });
        drMaterialStale = null;
        toast(r.queued ? '已交给审阅 Session' : (r.reason || '这条材料已经交接过'));
        await drLoad();
        await refresh();
      } catch (err) {
        const isStale = err?.status === 409 || /材料依据已变化|重新预览/.test(String(err?.message || ''));
        if (isStale && drMaterial) {
          drMaterialStale = {
            previewId: drMaterial.id,
            role: drMaterial.role,
            message: err.message || '材料依据已变化，请刷新最新预览后再发送'
          };
          drRenderDetail(drTask);
          toast('材料依据已变化，请先点「刷新最新预览」确认后再发');
          return;
        }
        toast('交接失败：' + err.message);
        handoffBtn.disabled = false;
        handoffBtn.textContent = '发送固定材料';
      }
    });
  }

  const refreshMatBtn = host.querySelector('[data-material-refresh]');
  if (refreshMatBtn) {
    refreshMatBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const role = (drMaterial && drMaterial.role) || drMaterialStale?.role || 'review';
      refreshMatBtn.disabled = true;
      refreshMatBtn.textContent = '刷新中…';
      try {
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/materials', { role });
        drMaterial = r.preview;
        drMaterials = [r.preview, ...(drMaterials || [])];
        drMaterialStale = null;
        drRenderDetail(drTask);
        toast('已刷新最新材料预览（hash ' + String(r.preview?.hash || '').slice(0, 8) + '），请确认后发送');
      } catch (err) {
        toast('刷新预览失败：' + err.message);
        refreshMatBtn.disabled = false;
        refreshMatBtn.textContent = '刷新最新预览';
      }
    });
  }

  // 1B-2：材料预览只生成固定 hash 的内容，不发送。
  const matBtn = host.querySelector('[data-material-preview]');
  if (matBtn) {
    matBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const roleEl = host.querySelector('.mat-role');
      const role = roleEl ? roleEl.value : 'dev';
      matBtn.disabled = true;
      matBtn.textContent = '生成中…';
      try {
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/materials', { role });
        drMaterial = r.preview;
        drMaterials = [r.preview, ...(drMaterials || [])];
        drMaterialStale = null;
        drRenderDetail(drTask);
        toast('材料预览已生成');
      } catch (err) {
        toast('生成失败：' + err.message);
        matBtn.disabled = false;
        matBtn.textContent = '生成预览';
      }
    });
  }

  // 2B：任务暂停 / 人工接管 / 恢复
  // 2A：受控审理
  const reviewStart = host.querySelector('[data-review-start]');
  if (reviewStart) {
    reviewStart.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = drTaskId;
      try {
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(id) + '/review/start', {});
        if (drTaskId === id) {
          if (drTab === 'action') drTarget = { section: 'review', record: r.review.id };
          await drLoad();
        }
        await syncAfterDecision();
        toast('审理已更新');
      } catch (err) { toast('审理失败：' + err.message); }
    });
  }
  const autoReviewSave = host.querySelector('[data-auto-review-save]');
  if (autoReviewSave) {
    autoReviewSave.addEventListener('click', async (e) => {
      e.stopPropagation();
      const sel = host.querySelector('.auto-review-target');
      const value = sel ? String(sel.value || '') : '';
      try {
        await api('PATCH', '/api/tasks/' + encodeURIComponent(drTaskId), {
          auto_review_session_id: value || null
        });
        await drLoad();
        toast(value ? '已启用固定自动送审' : '已关闭自动送审');
      } catch (err) { toast('保存失败：' + err.message); }
    });
  }

  const reviewPolicy = host.querySelector('[data-review-policy]');
  if (reviewPolicy) {
    reviewPolicy.addEventListener('click', async (e) => {
      e.stopPropagation();
      const previous = drReviews.policies?.[0];
      const form = await askFields({
        title: previous ? '更新审理授权' : '创建审理授权',
        hint: '每行是一项验收标准。全部验收并通过审理规则后，才可以结案。',
        fields: [
          { name: 'acceptance', label: '验收标准（每行一项）', type: 'textarea', rows: 3,
            value: previous?.acceptance || extractAcceptanceItems(
              drEvidence.context?.body || drTask.brief || ''
            ).join('\n') },
          { name: 'auto', label: '规则和验收项通过时自动结案', type: 'checkbox', value: previous?.auto_close || false },
          { name: 'cabinetTest', label: '要求由 Cabinet 执行项目测试', type: 'checkbox', value: previous?.require_cabinet_test || false }
        ]
      });
      if (!form) return;
      const acceptance = String(form.acceptance || '').trim();
      if (!acceptance) { toast('验收标准不能为空'); return; }
      try {
        await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/review-policies', {
          acceptanceItems: acceptance.split(/\r?\n/).map(row => row.trim()).filter(Boolean),
          autoClose: !!form.auto, maxRounds: 2, requireDiff: true, requireTest: true,
          requireCabinetTest: !!form.cabinetTest
        });
        await drLoad();
        await syncAfterDecision();
        toast('审理授权已创建');
      } catch (err) { toast('授权失败：' + err.message); }
    });
  }
  host.querySelectorAll('[data-review-action]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = drTaskId;
      const note = await askText('人工决定依据（可选）', '会记录在这次审理决定里。');
      if (note === null) return;
      try {
        await api('POST', '/api/reviews/' + encodeURIComponent(btn.dataset.reviewId) + '/decision',
          { decision: btn.dataset.reviewAction, note });
        if (drTaskId === id) await drLoad();
        await syncAfterDecision();
        toast('审理决定已记录');
      } catch (err) {
        if (drTaskId === id) await drLoad();
        await syncAfterDecision();
        toast('决定失败：' + err.message);
      }
    });
  });

  // 1C-2：把查证问题转成决策卡。没有会话也能建 —— 先只写共识，
  // 后面再决定投给已有会话还是新建一个。
  host.querySelectorAll('[data-decision-question]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.decisionQuestion);
      const q = (drTask.verification?.findings?.questions || [])[idx];
      if (!q) return;
      const recent = (drSessions.sessions || [])
        .filter(s => ['plan', 'dev'].includes(s.role))
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
      try {
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/decisions', {
          question: q.question,
          options: (q.options?.length ? q.options : ['按建议推进', '暂缓并重新确认'])
            .map((x, i) => ({ id: 'o' + (i + 1), label: x })),
          evidence: {
            verification_id: drTask.verification?.id || null,
            ...(q.id ? { verification_question_id: q.id } : {})
          },
          recommendation: q.impact || '',
          ...(recent ? { targetSessionId: recent.id } : {})
        });
        drDecisions = [r.decision, ...drDecisions];
        await drLoad();
        await syncAfterDecision();
        toast('决策卡已创建');
      } catch (err) { toast('创建失败：' + err.message); }
    });
  });

  bindDecisionHandlers(host);

  // 1B-1：保存共识；expectedVersion 防止两个窗口互相覆盖。
  const ctxBtn = host.querySelector('[data-context-save]');
  if (ctxBtn) {
    ctxBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const body = host.querySelector('.ctx-body')?.value || '';
      const expectedVersion = drEvidence.context ? drEvidence.context.version : 0;
      try {
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/context', {
          body, expectedVersion, source: 'manual'
        });
        drEvidence.context = r.context;
        drEvidence.versions = [r.context, ...(drEvidence.versions || [])];
        // 服务端已同步 brief；重新拉一次，让概览的「需求共识」正文和版本一起变。
        if (drTask) drTask.brief = body;
        await drLoad();
        await refresh();
        toast('共识已保存 v' + r.context.version);
      } catch (err) {
        toast('保存失败：' + err.message);
      }
    });
  }

  // 生成 / 重新生成
  const btn = host.querySelector('[data-brief]');
  if (btn) {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const old = btn.textContent;
      btn.textContent = '整理中…';
      btn.disabled = true;
      try {
        const r = await api('POST', '/api/brief', { taskId: drTaskId, force: true });
        if (r.error) throw new Error(r.error);
        await drLoad();
        await refresh();
        drDocRender();      // 预览栏开着的时候跟着刷新，别让两边说的不是一份
        host.querySelector('.sect[data-k="brief"]')?.classList.add('open');
        toast('需求已整理');
      } catch (err) {
        toast('失败：' + err.message);
        btn.textContent = old;
        btn.disabled = false;
      }
    });
  }

  drSyncTabs();
}

function drRenderHead(t){
  const locked = !!t.merged_into;         // 被合并的卡：历史记录，只读
  const into = locked ? (store.tasks || []).find(x => x.id === t.merged_into) : null;
  const titleEl = $('#drTitle');
  const toggle = $('#drAutopilotToggle');
  toggle.hidden = locked || !!t.archived_at || t.status === 'done';
  toggle.textContent = t.autopilot === false ? '开启自动接力' : '关闭自动接力';
  titleEl.textContent = t.title || '（无标题）';
  const noEl = $('#drNo');
  noEl.textContent = t.no || '';
  noEl.hidden = !t.no;
  // 点标题进编辑态：只换 input，不用 contenteditable（那东西会把换行、
  // 粘贴富文本、IME 组合一堆行为一起放进来，收不住）
  // 被合并的卡不给这个入口 —— 后端也会拒，这里只是别让人白点一次。
  if (locked) {
    titleEl.dataset.edit = '';
    titleEl.style.cursor = 'default';
    titleEl.onclick = null;
  } else {
    titleEl.dataset.edit = '1';
    titleEl.onclick = () => drEditTitle(t);
  }
  titleEl.tabIndex = locked ? -1 : 0;
  titleEl.onkeydown = locked ? null : e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); drEditTitle(t); }
  };

  // 被合并的卡：一行灰字说明归属。这里用「已被合并进「xxx」，只读」这个说法 ——
  // 用户在卡片上看到的是【合】，点进来得能对上那句话。
  const lockEl = $('#drLock');
  if (lockEl) {
    lockEl.textContent = locked
      ? '已被合并进「' + (into?.title || t.merged_into) + '」，只读'
      : '';
  }

  $('#drUnmerge').hidden = !t.has_merge || locked;
  $('#drDelete').hidden = locked;

  // 快速改字段。项目条目后面带任务数 —— 重名时靠这个才分得清。
  // 任务所属项目已经归档时，store.projects 里没有它；补一个 selected + disabled
  // 的选项，否则下拉会默认落到第一项「默认」，看起来像任务被挪进了收件筐。
  const knownProject = (store.projects || []).some(p => p.name === t.project);
  const archivedOpt = (!knownProject && t.project)
    ? '<option value="' + esc(t.project) + '" selected disabled>'
      + esc(t.project) + '（已归档）</option>'
    : '';
  const opts = archivedOpt + (store.projects || []).map(p => {
    const n = Number(p.taskCount || 0);
    const label = isInbox(p.name) ? '未分配（' + n + '）' : p.name + '（' + n + '）';
    return '<option value="' + esc(p.name) + '"' + (p.name === t.project ? ' selected' : '') + '>'
      + esc(label) + '</option>';
  }).join('');
  const fields = $('#drFields');
  const focused = document.activeElement;
  const focusedSelect = fields.contains(focused)
    ? focused.closest('.sel')?.nextElementSibling || focused : null;
  fields.innerHTML =
    '<select id="drPri" class="sel-native" aria-label="优先级" data-sel="inline"' + (locked ? ' disabled' : '') + '>'
      + ['p0','p1','p2','p3','p4'].map(k =>
          '<option value="' + k + '"' + (k === t.priority ? ' selected' : '') + '>'
          + PRI_LABEL[k] + '</option>').join('')
    + '</select>'
    + '<select id="drProj" class="sel-native" aria-label="所属项目" data-sel="inline"' + (locked ? ' disabled' : '') + '>'
      + opts + '</select>'
    // 状态下拉：被合并的卡禁用（它已经是历史，改状态等于改历史 —— 后端也会拒）
    // 有子项时状态是派生的，下拉禁用 —— 后端也会拒，这里只是别让人白点
    + '<select id="drStatus" class="sel-native" aria-label="任务状态" data-sel="inline"'
      + ((locked || t.has_children) ? ' disabled' : '') + '>'
      + [['todo','未开始'],['doing','进行中'],['done','已完成']].map(([k,l]) =>
          '<option value="' + k + '"' + (k === t.status ? ' selected' : '') + '>' + l + '</option>').join('')
    + '</select>'
    + (t.classify_state === 'failed' || t.classify_state === 'pending'
      ? '<button type="button" class="tag-retry" data-reclassify="1" title="' + esc(t.classify_reason || '') + '">'
        + (t.classify_state === 'pending' ? '判断中…' : '未判断 · 重试') + '</button>' : '');

  // 派生的状态要说明为什么点不动，否则就是个"坏掉的下拉"
  if (t.has_children) {
    const note = document.createElement('div');
    note.className = 'dr-lock';
    const st = t.subtree || { total: 0, done: 0 };
    note.textContent = '状态由 ' + (t.child_count || 0) + ' 个子项决定（' + st.done + '/' + st.total + ' 已完成）';
    fields.appendChild(note);
  }

  // 这三个是动态插进来的，得再包一次自定义下拉（buildSels 幂等，不会重复包）
  buildSels(fields);
  // buildSels 只负责"套壳"，不回填显示值 —— 不调 selSync 三个下拉就都是空白，
  // 得等用户随便碰一个下拉（pickSel → selSync）才一起亮起来。
  selSync();
  if (focusedSelect?.matches('select')) {
    const select = document.getElementById(focusedSelect.id);
    (select.previousElementSibling?.querySelector('.sel-btn') || select).focus({ preventScroll: true });
  }

  $('#drPri').onchange = () => drQuick({ priority: $('#drPri').value });
  // 换项目要**名字和 id 一起发**。只发名字时后端得自己按名字找项目，
  // 早先那个版本会拿旧 project_id 把名字又套回去（200 但值没变）。
  // 前端本来就手握着 store.projects 里的 id，没有理由让它多猜一次。
  $('#drProj').onchange = () => {
    const name = $('#drProj').value;
    const p = (store.projects || []).find(x => x.name === name);
    drQuick(p ? { project: name, project_id: p.id } : { project: name });
  };
  $('#drStatus').onchange = () => drQuick({ status: $('#drStatus').value });

  // 「未判断 · 重试」按钮
  const retry = $('#drMeta [data-reclassify]');
  if (retry) {
    retry.addEventListener('click', async () => {
      retry.disabled = true;
      retry.textContent = '提交中…';
      try {
        const r = await api('POST', '/api/tasks/' + encodeURIComponent(t.id) + '/reclassify');
        if (r.queued === false) {
          toast('已经在判断了，稍等');
          await drLoad();
          return;
        }
        // 后端改成 pending 是异步的，轮询会把它带回来；这里主动刷一下先显示「判断中…」
        await drLoad();
        toast('已重新提交判断');
        // 等着看结果，完成或失败都会自己刷新
        watchClassify(t.id).then(() => { if (drTaskId === t.id) drLoad(); });
      } catch (e) {
        toast('提交失败：' + e.message);
        retry.disabled = false;
        retry.textContent = '未判断 · 重试';
      }
    });
  }
}

async function drQuick(patch){
  const id = drTaskId;
  if (!id) return;
  try {
    await updateTaskStatus('PATCH', '/api/tasks/' + encodeURIComponent(id), patch);
    if (drTaskId === id) await drLoad();
    await syncAfterDecision();
  } catch (e) { toast('改不了：' + e.message); }
}

/* 对话附件：形状跟 tasks.payload 的 images/files 一样，
   所以图片能用 imgUrl()、文件能用 /files/<name> —— 不必另造一套。 */
function attsHTML(att){
  if (!att) return '';
  const imgs = (att.images || []).map(src =>
    '<img src="' + esc(imgUrl(src)) + '" alt="" loading="lazy">').join('');
  const links = (att.files || []).map(f => {
    const name = String(f).split(/[\\/]/).pop();
    return '<a href="' + esc(fileHref(name)) + '"' + fileAttrs(name) + '>'
      + esc(name) + '</a>';
  }).join('');
  return (imgs || links) ? '<div class="atts">' + imgs + links + '</div>' : '';
}

/* ---------- 抽屉里的待发附件 ----------
   独立一份状态，不跟底栏共用 images / files：底栏那批是「随手记新任务」的，
   抽屉这批是「给这条任务补话」的，共用一个数组会串（贴一张图到抽屉，
   底栏的「存下」按钮就自己亮了）。 */
let drImages = [];
let drFiles = [];

function drRenderThumbs(){
  const host = $('#drThumbs');
  if (!host) return;
  const parts = [];
  drImages.forEach((im, k) => {
    parts.push('<div class="thumb"><img src="' + esc(im.url) + '" alt="">'
      + '<button data-k="img" data-i="' + k + '" title="移除">✕</button></div>');
  });
  drFiles.forEach((f, k) => {
    const ext = (f.original || f.name || '').split('.').pop()?.slice(0, 4) || 'FILE';
    parts.push('<div class="thumb file" title="' + esc(f.original || f.name) + '">'
      + '<span class="fext">' + esc(ext) + '</span>'
      + '<small>' + esc(humanSize(f.size || 0)) + '</small>'
      + '<button data-k="file" data-i="' + k + '" title="移除">✕</button></div>');
  });
  host.innerHTML = parts.join('');
  host.querySelectorAll('button').forEach(b => {
    b.addEventListener('click', () => {
      if (b.dataset.k === 'img') drImages.splice(+b.dataset.i, 1);
      else drFiles.splice(+b.dataset.i, 1);
      drRenderThumbs();
    });
  });
}

// 跟底栏 uploadFile 同一套流程，但落到 drImages / drFiles。
// 没有直接复用它：那个函数把结果 push 进底栏的 images/files，是它的一部分语义。
async function drUpload(f){
  try {
    const dataUrl = await readAsDataUrl(f);
    const isImage = f.type.startsWith('image/');
    const body = isImage ? { dataUrl } : { dataUrl, filename: f.name };
    const d = await api('POST', '/api/upload', body);
    if (isImage) drImages.push({ path: d.path, url: d.url, name: f.name });
    else drFiles.push({ path: d.path, name: d.name, original: d.original || d.name, size: d.size || f.size });
    drRenderThumbs();
    return true;
  } catch (e) {
    toast('上传失败：' + e.message);
    return false;
  }
}

async function drSend(){
  const input = $('#drInput');
  const text = input.value.trim();
  const imgs = drImages.map(i => i.path);
  const fls = drFiles.map(f => f.path);
  // 三者全空才算"什么都没说"：纯文件、纯图片也要能发出去
  if ((!text && !imgs.length && !fls.length) || drBusy || !drTaskId) return;
  const taskId = drTaskId;

  drBusy = true;
  $('#drSend').disabled = true;
  input.value = '';
  drChatDrafts.delete(taskId);
  input.style.height = 'auto';
  const pendingImgs = imgs.slice();
  const pendingFiles = fls.slice();
  drImages = [];
  drFiles = [];
  drRenderThumbs();

  try {
    const r = await api('POST', '/api/chat',
      { taskId: drTaskId, text, images: pendingImgs, files: pendingFiles });
    if (taskId !== drTaskId) return;
    // 重新拉一次：缺口可能被模型消掉了，概览里的「快捷澄清」要跟着变。
    await drLoad();
    await refresh();
    if (r.clarify_points?.length) toast('还需要确认：' + r.clarify_points.join('；'));
  } catch (e) {
    // 失败时把用户刚打的字放回输入框，并明确提示；附件也回到待发送区。
    toast('发送失败：' + e.message);
    if (input && !input.value.trim()) {
      input.value = text;
      drChatDrafts.set(taskId, text);
      autoGrow();
    }
    pendingImgs.forEach(p => drImages.push({ path: p, url: imgUrl(p), name: '' }));
    pendingFiles.forEach(p => drFiles.push({ path: p, name: p, original: String(p).split(/[\\/]/).pop(), size: 0 }));
    drRenderThumbs();
  } finally {
    drBusy = false;
    drFootSync();
    input.focus();
  }
}

/* ---------- 标题 / 原文就地编辑 ---------- */

/* 标题：点 b 变 input。Enter 提交、Esc 取消（值回滚、不发请求）、失焦提交。
   空标题前端就拦掉 —— 后端也拦，但让用户等一个来回才知道不行是没必要的。 */
function drEditTitle(t){
  const titleEl = $('#drTitle');
  if (!titleEl || titleEl._editing) return;
  const before = t.title || '';
  const input = document.createElement('input');
  input.className = 'dr-title-in';
  input.value = before;
  input.setAttribute('aria-label', '任务标题');
  titleEl._editing = true;
  titleEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const restore = () => {
    titleEl._editing = false;
    input.replaceWith(titleEl);
  };
  const cancel = () => {
    if (done) return;
    done = true;
    restore();
  };
  const commit = async () => {
    if (done) return;
    const next = input.value.trim();
    // 没改就什么都不发：点一下标题再点别处不应该产生 PATCH
    if (next === before) { cancel(); return; }
    if (!next) { toast('标题不能为空'); input.focus(); return; }
    done = true;
    try {
      const r = await api('PATCH', '/api/tasks/' + encodeURIComponent(t.id), { title: next });
      restore();
      drRenderHead(r);
      // 就地更新那条任务再重绘，不整页刷新 —— 卡片的滚动位置和展开态都留着
      const hit = (store.tasks || []).find(x => x.id === t.id);
      if (hit) hit.title = r.title;
      render();
      toast('标题已改');
    } catch (e) {
      toast('改不了：' + e.message);
      done = false;
      input.focus();
    }
  };

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
  });
  input.addEventListener('blur', () => { commit(); });
}

/* 原文：把「原始描述」的正文换成 textarea。
   保存走 PATCH { payload: { text } } —— core.patch 是深合并，images/files 原样留着。 */
function drEditRaw(){
  const host = $('#drDetail');
  const sect = host?.querySelector('.sect[data-k="raw"]');
  if (!sect || !drTask) return;
  const bodyEl = sect.querySelector('.sect-b');
  if (!bodyEl || bodyEl.querySelector('.sect-edit')) return;

  const before = String(drTask.payload?.text || '');
  bodyEl.innerHTML = '<textarea class="sect-edit" aria-label="原始描述"></textarea>'
    + '<div class="dr-row" style="margin-top:7px">'
    + '<span class="hint">保存只改原文，不动图片和附件</span>'
    + '<button type="button" data-raw-cancel="1">取消</button>'
    + '<button type="button" class="primary" data-raw-save="1">保存</button>'
    + '</div>';
  const ta = bodyEl.querySelector('.sect-edit');
  ta.value = before;
  sect.classList.add('open');
  // 高度自适应内容：先归零再读 scrollHeight，否则只会越来越矮
  const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, 420) + 'px'; };
  fit();
  ta.addEventListener('input', fit);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  const cancel = () => drRenderDetail(drTask);
  bodyEl.querySelector('[data-raw-cancel]').addEventListener('click', cancel);
  bodyEl.querySelector('[data-raw-save]').addEventListener('click', async () => {
    const next = ta.value;
    if (next === before) { cancel(); return; }
    try {
      const r = await api('PATCH', '/api/tasks/' + encodeURIComponent(drTaskId),
        { payload: { text: next } });
      drTask = r;
      drRenderDetail(r);
      drDocRender();          // 预览栏的「原始描述」页签跟着变，别让两边说的不是一份
      const hit = (store.tasks || []).find(x => x.id === r.id);
      if (hit) hit.payload = r.payload;
      toast('原文已保存');
    } catch (e) { toast('保存失败：' + e.message); }
  });
  ta.addEventListener('keydown', e => {
    // Ctrl/Cmd+Enter 保存：Enter 本身要留给换行（原文是多行的）
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      bodyEl.querySelector('[data-raw-save]').click();
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation(); cancel();
    }
  });
}

/* 「确认可以开工」：这是流水线上的放行闸门。
   放行后落哪一列由后端已有的项目决定，前端只负责把结果说清楚 ——
   不然用户点完看不出任务去哪了（可能直接进了未分配筐，看板上没有）。 */
async function drConfirmReady(t){
  const btn = $('#drReady');
  if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
  try {
    const r = await api('PATCH', '/api/tasks/' + encodeURIComponent(t.id), { dev_ready: true });
    drRenderHead(r);
    drRenderDetail(r);
    await refresh();
    const inbox = isInbox(r.project);
    toast(inbox ? '已进未分配（点侧栏「默认」筐分项目）' : '已进看板');
  } catch (e) {
    toast('操作失败：' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = '确认可以开工'; }
  }
}

async function drUnarchive(t){
  try {
    await api('PATCH', '/api/tasks/' + encodeURIComponent(t.id), { archived_at: null });
    await refresh();
    // 取回后它就不在当前（归档）视图里了，留着抽屉看一条已经不在这儿的任务没意义
    drClose();
    toast('已取回，回到已完成列');
  } catch (e) { toast('取回失败：' + e.message); }
}

