/* ---------- Agent 会话 ---------- */
const AGENT_TIMEOUT_PRESETS = [
  ['', '默认（30 分钟）'], [String(2 * 3600000), '2 小时'],
  [String(6 * 3600000), '6 小时'], [String(12 * 3600000), '12 小时'], ['0', '不限时（手动停止）']
];

function formatTimeoutLabel(ms){
  if (ms === 0) return '不限时';
  if (ms > 0) return ms % 3600000 === 0 ? (ms / 3600000) + ' 小时' : Math.max(1, Math.round(ms / 60000)) + ' 分钟';
  return '默认';
}

function timeoutOptionsHTML(currentMs){
  const cur = currentMs == null ? '' : String(currentMs), opts = AGENT_TIMEOUT_PRESETS.slice();
  if (cur !== '' && !opts.some(([v]) => v === cur)) opts.push([cur, formatTimeoutLabel(Number(cur))]);
  return optsHtml(opts, cur);
}

function formatElapsed(iso){
  if (!iso) return '';
  const diffMs = Math.max(0, Date.now() - Date.parse(iso));
  if (!Number.isFinite(diffMs)) return '';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return '不到 1 分钟';
  if (mins < 60) return mins + ' 分钟';
  const h = Math.floor(mins / 60), m = mins % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

const shortExtId = id => { const s = String(id || '').trim(); return s.length > 18 ? s.slice(0, 14) + '…' : s; };

function extractRelayBlock(text){
  const re = /```[^\n]*\n([\s\S]*?)```/g;
  let last = '', m;
  while ((m = re.exec(String(text || ''))) !== null) { const inner = String(m[1] || '').trim(); if (inner) last = inner; }
  return last;
}

const agentSessionBusy = s => !!(s && (s.running || s.status === 'busy'));

function agentStatusText(s){
  if (!s) return '';
  if (s.status === 'unavailable') return '不可用';
  if (agentSessionBusy(s)) return '执行中';
  if (s.status === 'unknown') return '待核对';
  return s.last_turn ? (TURN_STATUS_LABEL[s.last_turn.status] || '空闲') : '空闲';
}

function sessionLabel(s){
  const agent = { opencode:'OpenCode', codex:'Codex' }[s.agent] || s.agent;
  return agent + ' · ' + (s.role === 'review' && (s.agent === 'codex' || s.read_only) ? '只读审阅' : AGENT_ROLE_LABEL[s.role] || s.role);
}

function agentSectionHTML(t){
  if (drSessions.unavailable) {
    return `<div class="agent-error" role="alert">会话列表加载失败：${esc(drSessions.error || '服务暂不可用')}</div><div class="agent-act"><button type="button" class="mini-btn primary" data-agent-reload="1">重试加载会话</button></div><div class="agent-hint">为避免重复创建会话，请先重试确认已有会话状态。</div>`;
  }
  if (drSessions.loading) return '<span class="agent-empty">正在加载会话…</span>';
  const list = drSessions.sessions || [];
  if (!list.length) return '<span class="agent-empty">还没有 Agent 会话。创建会话后可以在这里发送消息。</span>';
  const isUnused = s => !s.turn_count && !s.external_session_id && !agentSessionBusy(s) && (s.status || 'idle') === 'idle';
  const primaryList = list.filter(s => !isUnused(s)), active = list.find(s => s.id === drActiveSessionId) || primaryList[0] || list[0];
  const renderRow = s => {
    const st = agentSessionBusy(s) ? 'busy' : (s.status || 'idle');
    const sub = [agentStatusText(s), s.turn_count && s.turn_count + ' 轮', s.external_session_id && !s.turn_count && '已挂载', s.timeout_ms != null && '超时 ' + formatTimeoutLabel(s.timeout_ms)].filter(Boolean).join(' · ');
    return `<div class="agent-row${active?.id === s.id ? ' open' : ''}"><span class="agent-dot ${esc(st)}"></span><div class="agent-main"><div class="agent-name">${esc(sessionLabel(s) + (s.model ? ' · ' + s.model : ''))}</div><div class="agent-sub">${esc(sub)}</div></div>${active?.id === s.id ? '' : `<button type="button" class="mini-btn" data-agent-open="${esc(s.id)}">打开</button>`}</div>`;
  };
  const visible = primaryList.length ? list.filter(s => !isUnused(s) || active?.id === s.id) : list;
  const hiddenEmpty = primaryList.length ? list.filter(s => isUnused(s) && active?.id !== s.id) : [];
  const emptyFold = hiddenEmpty.length ? `<details class="flow-adv"><summary>未使用的空会话（${hiddenEmpty.length}）</summary><div class="agent-list">${hiddenEmpty.map(renderRow).join('')}</div></details>` : '';
  return `<div class="agent-list">${visible.map(renderRow).join('')}</div>${emptyFold}${active ? agentActiveHTML(active, !!t.merged_into) : ''}`;
}

function agentActiveHTML(s, readOnly){
  const busy = agentSessionBusy(s), last = s.running || s.last_turn, out = [];
  if (last) {
    const effTout = s.effective_timeout_ms ?? s.timeout_ms;
    const meta = [
      TURN_STATUS_LABEL[last.status] || last.status || '',
      busy && formatElapsed(last.started_at || last.created_at) && '已运行 ' + formatElapsed(last.started_at || last.created_at),
      busy && s.last_event_at && '距上次事件 ' + formatElapsed(s.last_event_at),
      busy && effTout != null && '超时 ' + formatTimeoutLabel(effTout),
      !busy && last.started_at && ago(last.started_at)
    ].filter(Boolean).join(' · ');
    out.push(`<div class="agent-body"><div class="agent-sub">${esc(meta)}</div>`
      + (last.summary ? `<div class="agent-summary"><div class="ver-h">这一轮摘要</div><div class="agent-summary-body">${mdToHtml(last.summary)}</div></div>`
        : last.summary_state === 'running' ? '<div class="agent-hint">正在整理这一轮摘要…</div>'
        : last.summary_state === 'failed' ? `<div class="agent-error">摘要失败：${esc(last.summary_error || '未知原因')}</div>` : '')
      + (last.result_text ? `<details><summary>原始回复</summary><pre class="agent-result">${esc(last.result_text)}</pre></details>`
        : busy ? `<div class="agent-hint">${s.agent === 'opencode' ? '执行中…OpenCode 长耗时命令在结束前不会上报中间事件。' : '执行中…结果会在这一块出现。'}</div>` : '')
      + (last.error ? `<div class="agent-error">${esc(last.error)}</div>` : '') + '</div>');
  }
  if (readOnly) return out.join('');
  const canRelay = !busy && last?.result_text && (drSessions.sessions || []).length >= 2;
  out.push('<div class="agent-act">'
    + (busy ? `<button type="button" class="mini-btn" data-agent-stop="${esc(s.running?.id || last?.id || '')}">停止</button>` : '')
    + (canRelay ? `<button type="button" class="mini-btn primary" data-agent-relay="${esc(s.id)}" data-turn-id="${esc(last.id || '')}">转发到其他会话</button>` : '')
    + `<button type="button" class="mini-btn" data-agent-reconcile="${esc(s.id)}">核对状态</button>`
    + (!busy && last && last.summary_state !== 'done' ? `<button type="button" class="mini-btn" data-agent-summary="${esc(last.id)}">${last.summary_state === 'failed' ? '重试摘要' : '生成摘要'}</button>` : '')
    + `<select class="sel-native" data-sel="inline" data-agent-timeout="${esc(s.id)}" aria-label="单轮超时"${busy ? ' disabled' : ''}>${timeoutOptionsHTML(s.timeout_ms)}</select>`
    + (busy ? '' : `<button type="button" class="mini-btn" data-agent-del="${esc(s.id)}">删除会话</button>`) + '</div>'
    + `<div class="agent-hint">${s.status === 'unknown' ? '外部会话待核对。核对失败时，可以新建会话继续，旧会话保留供回查。' : '在抽屉底部的输入框发消息。'}</div>`
    + `<div class="agent-hint">${s.context_seeded_at ? '任务需求已随某一轮发送；这里只发你这一轮写的内容。' : '下一条消息会自动带上任务需求（标题 / 原文 / 需求说明）。'}</div>`
    + (s.external_session_id ? `<div class="agent-hint">外部会话 <code title="${esc(s.external_session_id)}">${esc(shortExtId(s.external_session_id))}</code></div>` : '')
    + `<div class="agent-hint">${s.read_only ? '只读审阅范围 ' : '工作目录 '}<code>${esc(s.working_directory || '')}</code></div>`);
  return out.join('');
}

function applySessionState(st){
  if (!st?.session) return;
  const next = { ...st.session, running: st.running || null, last_event_at: st.last_event_at ?? null, effective_timeout_ms: st.effective_timeout_ms ?? null };
  const list = drSessions.sessions || (drSessions.sessions = []), i = list.findIndex(s => s.id === next.id);
  if (i >= 0) list[i] = { ...list[i], ...next }; else list.push(next);
  if (!drActiveSessionId) drActiveSessionId = next.id;
}

async function refreshAgentSession(id){
  const taskId = drTaskId, st = await api('GET', '/api/sessions/' + enc(id));
  if (drTaskId === taskId) applySessionState(st);
  return st;
}

async function drReloadSessions(){
  if (!drTaskId) return;
  const id = drTaskId;
  drSessions = { sessions: [], loading: true }; drRenderAgents();
  try {
    const sessions = await api('GET', '/api/tasks/' + enc(id) + '/sessions');
    if (drTaskId !== id) return;
    drSessions = sessions;
    if (!drActiveSessionId && drSessions.sessions?.length) drActiveSessionId = drSessions.sessions[0].id;
    drRenderAgents(); if (drTask) drRenderOverview(drTask); drRenderTabs(); drSyncTabs();
    const busy = (drSessions.sessions || []).find(agentSessionBusy);
    if (busy) pollAgentSession(busy.id);
  } catch (err) {
    if (drTaskId !== id) return;
    drSessions = { sessions: [], unavailable: true, error: err?.message || '会话服务暂时不可用' };
    drRenderAgents(); if (drTask) drRenderOverview(drTask); drRenderTabs();
  }
}

async function drReloadReviews(){
  if (!drTaskId) return;
  const id = drTaskId, target = drTarget;
  drReviews = { latest: null, cases: [], policies: [], loading: true };
  if (drTask) drRenderDetail(drTask);
  try {
    const reviews = await api('GET', '/api/tasks/' + enc(id) + '/reviews' + (target?.section === 'review' ? '?selected=' + enc(target.record) : ''));
    if (drTaskId !== id) return;
    drReviews = reviews || { latest: null, cases: [], policies: [] };
  } catch (err) {
    if (drTaskId !== id) return;
    drReviews = { latest: null, cases: [], policies: [], unavailable: true, error: err?.message || '审阅服务暂时不可用' };
  }
  if (drTask) drRenderDetail(drTask); drSyncTabs();
}

function drRenderAgents(){
  if (!drTask) return;
  const host = $('#drAgents');
  if (!host) return;
  const list = $('#agentList') || host, n = (drSessions.sessions || []).length, blockedNew = !!drSessions.unavailable;
  list.innerHTML = `<div class="sect dr-agents-top"><div class="sect-h"><span>Agent 会话${n ? ' ' + n : ''}</span><span class="spacer"></span>${drTask.merged_into ? '' : `<button type="button" class="mini-btn" data-agent-new="1"${blockedNew ? ' disabled' : ''} title="自定义 Agent、角色与工作目录">自定义新建…</button>`}</div></div><div id="agentBody">${agentSectionHTML(drTask)}</div>`;
  initAgentQuick();
  if ($('#agentQuickGo')) $('#agentQuickGo').disabled = blockedNew;
  list.querySelector('[data-agent-new]')?.addEventListener('click', e => { e.stopPropagation(); drStartAgent(drTask); });
  bindAgentEvents(drTask); drRenderTabs(); drFootSync();
}

let agentQuickCombo = null, agentQuickReady = false;
function initAgentQuick(){
  if (agentQuickReady) return;
  const host = $('#agentQuick');
  if (!host) return;
  agentQuickReady = true;
  host.innerHTML = `<select class="agent-quick-role sel-native" data-sel="inline" aria-label="会话角色">${optsHtml(['plan', 'dev', 'review', 'test'].map(r => [r, AGENT_ROLE_LABEL[r] || r]), 'dev')}</select>${comboMarkup('agentQuickModel', '角色默认模型')}<button type="button" class="mini-btn primary" id="agentQuickGo">启动 / 打开会话</button>`;
  host.querySelector('#agentQuickModel').setAttribute('aria-label', '会话模型');
  buildSels(host); selSync();
  const roleSel = host.querySelector('.agent-quick-role');
  agentQuickCombo = comboFrom('agentQuickModel', () => agentForTaskRole(roleSel?.value || 'dev'));
  agentQuickCombo.refresh();
  const applyRoleModel = () => { const r = roleSel?.value || 'dev'; agentQuickCombo.setValue(modelForTaskRole(r, agentForTaskRole(r))); agentQuickCombo.refresh(); };
  roleSel?.addEventListener('change', applyRoleModel);
  ensureRoleDefaults().then(() => { applyRoleModel(); ensureModelCatalogue().then(() => agentQuickCombo.refresh()); });
  host.querySelector('#agentQuickGo')?.addEventListener('click', async e => {
    e.stopPropagation();
    const btn = e.currentTarget;
    if (drTask?.merged_into || drTask?.archived_at) { toast('只读任务不能启动会话'); return; }
    const role = roleSel?.value || 'dev', model = agentQuickCombo?.value() || '', dirs = projectForTask(drTask)?.dirs || [];
    const primary = dirs.find(x => x.primary) || dirs[0];
    if (!primary) { drStartAgent(drTask, role); return; }
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/sessions', { role, working_directory: primary.path, ...(model ? { model } : {}) });
      drActiveSessionId = r.session.id; await drLoad();
      toast(r.created ? '已启动' + (AGENT_ROLE_LABEL[role] || role) + '会话' : '已打开已有会话');
    } catch (err) { toast('启动失败：' + err.message); }
    finally { btn.disabled = false; }
  });
}

function drRenderAgent(){ drRenderAgents(); if (drTask) drRenderOverview(drTask); }

function drRenderTabs(){
  const host = $('#drTabs');
  if (!host) return;
  host.querySelectorAll('[data-dr-tab]').forEach(b => {
    const active = b.dataset.drTab === drTab;
    b.classList.toggle('on', active); b.setAttribute('aria-pressed', String(active));
  });
  const n = (drSessions.sessions || []).length, cnt = $('#drAgentsCnt'), dot = $('#drAgentDot');
  if (cnt) { cnt.textContent = drSessions.unavailable ? '!' : (n ? String(n) : ''); cnt.title = drSessions.unavailable ? '会话加载失败' : ''; }
  if (dot) dot.style.display = (drSessions.sessions || []).some(s => s.status === 'busy' || s.running) ? 'inline-block' : 'none';
}

function drSyncTabs(){
  $('#drTabBody').dataset.tab = drTab;
  const agents = drTab === 'agents';
  $('#drDetail').hidden = agents; $('#drOverview').hidden = drTab !== 'req';
  $('#drManage').hidden = drTab !== 'materials' || !drTask?.has_merge || !!drTask.merged_into;
  $('#drAgents').hidden = !agents;
  $('#drFoot').hidden = !(agents || (drTab === 'req' && drFlowAi)) || !!drTask?.merged_into;
  $('#drBack').hidden = drTab !== 'action';
  for (const s of $('#drSections').children) {
    s.hidden = drTab === 'action' ? s.dataset.k !== drTarget?.section : !s.dataset.view.split(' ').includes(drTab);
  }
  drRenderTabs(); drFootSync();
}

function drShow(view, section = '', record = ''){
  const rerender = !!drTarget || view === 'action' || drDecisions.length > 0;
  drTarget = view === 'action' ? { section, record } : null;
  drTab = view; $('#drMore').open = false;
  if (view === 'agents' && record) { drActiveSessionId = record; drRenderAgents(); }
  if (rerender && drTask) drRenderDetail(drTask); else drSyncTabs();
  if (section === 'manage') {
    const manage = $('#drManage'), rel = $('#drSections .sect[data-k="rel"]');
    if (manage && !manage.hidden) { manage.scrollIntoView({ block: 'nearest' }); if (!$('#drUnmerge')?.hidden) $('#drUnmerge').focus({ preventScroll: true }); return; }
    if (rel && !rel.hidden) { rel.scrollIntoView({ block: 'nearest' }); rel.querySelector('.sect-toggle')?.focus({ preventScroll: true }); return; }
  }
  if (section) {
    const node = $('#drSections .sect[data-k="' + CSS.escape(section) + '"]'), toggle = node?.querySelector('.sect-toggle');
    if (node && !node.hidden) { node.classList.add('open'); toggle?.setAttribute('aria-expanded', 'true'); toggle?.focus({ preventScroll: true }); node.scrollIntoView({ block: 'nearest' }); return; }
  }
  $('#drDetail').scrollTop = 0;
  ($('#drTabs [data-dr-tab="' + CSS.escape(view) + '"]') || $('#drBack')).focus({ preventScroll: true });
}

function drFootSync(){
  const foot = $('#drFoot'), input = $('#drInput');
  if (!foot || !input) return;
  const mode = drTab === 'agents' ? 'agent' : 'chat', composer = mode === 'agent' ? drActiveSessionId : null;
  if (drFootMode !== mode || drComposerSession !== composer) {
    const oldMap = drFootMode === 'chat' ? drChatDrafts : drAgentDrafts, oldKey = drFootMode === 'chat' ? drTaskId : drComposerSession;
    if (oldKey) input.value ? oldMap.set(oldKey, input.value) : oldMap.delete(oldKey);
    input.value = (mode === 'chat' ? (drTaskId && drChatDrafts.get(drTaskId)) : (composer && drAgentDrafts.get(composer))) || '';
    drFootMode = mode; drComposerSession = composer;
  }
  const active = (drSessions.sessions || []).find(s => s.id === drActiveSessionId);
  const recipient = mode === 'agent' ? (active ? sessionLabel(active) : 'Agent 会话') : 'Cabinet · 快捷澄清';
  foot.dataset.mode = mode;
  if ($('#drChannelTag')) $('#drChannelTag').textContent = mode === 'agent' ? '发给当前 Agent' : '发给 Cabinet';
  $('#drRecipient').textContent = recipient;
  if ($('#drChannelNote')) $('#drChannelNote').textContent = mode === 'agent' ? (active ? '直接向该会话发送本轮指令' : '请先在上方选择或新建 Agent 会话') : '仅讨论与整理需求，不直接发给执行中的 Agent';
  input.placeholder = mode === 'agent' ? (active ? `给 ${recipient} 发消息…` : '先在上方新建 Agent 会话') : '补充澄清 / 改标题·项目·优先级…';
  for (const sel of ['#drAttachBtn', '#drClear', '#drThumbs']) if ($(sel)) $(sel).style.display = mode === 'agent' ? 'none' : '';
  const hint = foot.querySelector('.dr-row .hint');
  if (hint) hint.textContent = mode === 'agent' ? 'Ctrl+Enter 发送 · 只发这一轮的内容' : 'Enter 发送 · Shift+Enter 换行 · 可贴图 / 拖文件';
  input.disabled = mode === 'agent' && (!active || ['paused', 'taken_over'].includes(drTask?.runtime_state));
  $('#drSend').disabled = input.disabled || (mode === 'agent' ? agentSessionBusy(active) : drBusy);
  autoGrow();
}

function drFootSend(){
  if (drTab === 'agents') { if (!drActiveSessionId) toast('先挂一个 Agent 会话'); else drSendAgent(drActiveSessionId, $('#drInput').value); return; }
  drSend();
}

function bindAgentEvents(t){
  const host = $('#agentBody');
  if (!host) return;
  host.querySelectorAll('[data-agent-open]').forEach(btn => btn.addEventListener('click', e => { e.stopPropagation(); drActiveSessionId = btn.dataset.agentOpen; drRenderAgent(); drFootSync(); }));
  host.querySelector('[data-agent-stop]')?.addEventListener('click', e => { e.stopPropagation(); drStopAgent(e.currentTarget.dataset.agentStop); });
  host.querySelector('[data-agent-summary]')?.addEventListener('click', e => {
    e.stopPropagation();
    const sum = e.currentTarget;
    withBtn(sum, '整理中…', async () => {
      const r = await api('POST', '/api/turns/' + enc(sum.dataset.agentSummary) + '/summary', { force: true });
      const cur = (drSessions.sessions || []).find(x => x.id === drActiveSessionId);
      if (cur && r.turn) cur.last_turn = r.turn;
      drRenderAgent(); toast('摘要已更新');
    }, '摘要失败：').then(() => { if (!sum.isConnected) return; if (!sum.disabled) sum.textContent = '重试摘要'; });
  });
  host.querySelector('[data-agent-reconcile]')?.addEventListener('click', e => { e.stopPropagation(); drReconcileAgent(e.currentTarget.dataset.agentReconcile); });
  const timeoutSel = host.querySelector('[data-agent-timeout]');
  if (timeoutSel) {
    buildSels(host); selSync();
    timeoutSel.addEventListener('change', async e => {
      e.stopPropagation();
      const sid = timeoutSel.dataset.agentTimeout, val = timeoutSel.value === '' ? null : Number(timeoutSel.value);
      timeoutSel.disabled = true;
      try {
        const r = await api('PATCH', '/api/sessions/' + enc(sid), { timeout_ms: val });
        const cur = (drSessions.sessions || []).find(x => x.id === sid);
        if (cur && r.session) cur.timeout_ms = r.session.timeout_ms;
        drRenderAgent(); toast('单轮超时已更新（下一轮生效）');
      } catch (err) { toast('更新超时失败：' + err.message); drRenderAgent(); }
    });
  }
  host.querySelector('[data-agent-relay]')?.addEventListener('click', e => {
    e.stopPropagation();
    const src = (drSessions.sessions || []).find(x => x.id === e.currentTarget.dataset.agentRelay);
    if (src) openRelayDialog(src, e.currentTarget.dataset.turnId || '');
  });
  host.querySelector('[data-agent-del]')?.addEventListener('click', async e => {
    e.stopPropagation();
    if (!await askConfirm('删除这个 Agent 会话？', '历史轮次和事件文件会一起删除。', '删除会话')) return;
    try { await api('DELETE', '/api/sessions/' + enc(e.currentTarget.dataset.agentDel)); drActiveSessionId = null; await drLoad(); toast('会话已删除'); }
    catch (err) { toast('删除失败：' + err.message); }
  });
}

async function drSendAgent(sessionId, text){
  const clean = String(text || '').trim();
  if (!clean) { toast('说点什么再发送'); return; }
  const s = sessionId && (drSessions.sessions || []).find(x => x.id === sessionId);
  if (!s) { toast(sessionId ? '会话不存在，刷新后再试' : '先挂一个 Agent 会话'); return; }
  const taskId = drTaskId;
  try {
    const r = await api('POST', '/api/sessions/' + enc(sessionId) + '/turns', { text: clean });
    if (drTaskId !== taskId) return;
    s.running = r.turn; s.status = 'busy'; s.last_turn = { ...(s.last_turn || {}), ...r.turn };
    const input = $('#drInput');
    if (input && drComposerSession === sessionId && input.value.trim() === clean) input.value = '';
    if (drAgentDrafts.get(sessionId)?.trim() === clean) drAgentDrafts.delete(sessionId);
    drRenderAgent(); drFootSync(); pollAgentSession(sessionId);
  } catch (e) { toast('发送失败：' + e.message); }
}

async function drStopAgent(turnId){
  if (!turnId) { toast('这一轮还没拿到 Turn ID，稍等一下再试'); return; }
  const s = (drSessions.sessions || []).find(x => x.running?.id === turnId || x.last_turn?.id === turnId);
  try { await api('POST', '/api/turns/' + enc(turnId) + '/interrupt'); if (s) pollAgentSession(s.id); drRenderAgent(); }
  catch (e) { toast('停止失败：' + e.message); }
}

async function drReconcileAgent(sessionId){
  try {
    const r = await api('POST', '/api/sessions/' + enc(sessionId) + '/reconcile'), last = r.session?.last_turn;
    const busy = !!(r.session && (r.session.status === 'busy' || ['queued', 'running'].includes(r.turn?.status) || ['queued', 'running'].includes(last?.status)));
    applySessionState({ session: r.session, running: busy ? (r.turn || last) : null });
    drRenderAgent();
    if (r.error) toast('核对失败：' + r.error);
    else if (busy) { pollAgentSession(sessionId); toast('仍在执行，继续刷新'); }
    else toast('已核对');
  } catch (e) { toast('核对失败：' + e.message); }
}

function pollAgentSession(id){
  clearInterval(drAgentTimer); drAgentFailures = 0;
  const taskId = drTaskId;
  const tick = async () => {
    if (drTaskId !== taskId) { clearInterval(drAgentTimer); drAgentTimer = null; return; }
    try {
      const st = await refreshAgentSession(id); drAgentFailures = 0;
      if (drTaskId === taskId) drRenderAgent();
      if (!st.running && st.session.status !== 'busy') { clearInterval(drAgentTimer); drAgentTimer = null; }
    } catch {
      if (++drAgentFailures >= 3) { clearInterval(drAgentTimer); drAgentTimer = null; toast('状态刷新失败，点核对重试'); }
    }
  };
  tick(); drAgentTimer = setInterval(tick, 2000);
}

function openRelayDialog(sourceSession, turnId){
  const others = (drSessions.sessions || []).filter(x => x.id !== sourceSession.id);
  if (!others.length) { toast('请先在这张任务卡下再建一个会话'); return; }
  const rawText = String(sourceSession.last_turn?.result_text || '').trim();
  if (!rawText) { toast('上一轮没有可转发的正文'); return; }
  const block = extractRelayBlock(rawText), hasToggle = Boolean(block && block !== rawText);
  let mode = hasToggle ? 'block' : 'full';
  const targetOpts = optsHtml(others.map(x => [x.id, sessionLabel(x) + (x.model ? ' · ' + x.model : '') + (agentSessionBusy(x) ? '（忙碌）' : '')]), '');
  const dlg = relDialog({
    title: '转发到其他会话', hint: '确认后直接发送到目标会话，并记入协作交接记录（不走固定审阅模板）。', submitLabel: '确认发送', wide: true,
    bodyHTML: `<div class="agent-form"><label><span>目标会话</span><select class="relay-target sel-native" data-sel="field">${targetOpts}</select></label><div class="agent-act"><span class="agent-hint">${hasToggle ? '已自动提取最后一个代码块，可直接编辑。' : '已填入整条回复，可直接编辑。'}</span>${hasToggle ? '<button type="button" class="mini-btn" data-relay-toggle="1">改为全文</button>' : ''}</div><textarea class="rel-split relay-text" rows="12" aria-label="转发内容"></textarea></div>`,
    onSubmit: async () => {
      const targetSessionId = dlg.querySelector('.relay-target').value, text = dlg.querySelector('.relay-text').value.trim();
      if (!targetSessionId) throw new Error('请选择目标会话');
      if (!text) throw new Error('转发内容不能为空');
      const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/handoffs', { mode: 'relay', targetSessionId, sourceSessionId: sourceSession.id, sourceTurnId: turnId || undefined, text });
      drActiveSessionId = targetSessionId; await drLoad();
      if (r.queued) { pollAgentSession(targetSessionId); toast('已转发并开始执行'); } else toast('该内容已转发过，未重复发送');
    }
  });
  buildSels(dlg); selSync();
  const ta = dlg.querySelector('.relay-text'), toggleBtn = dlg.querySelector('[data-relay-toggle]');
  if (ta) ta.value = hasToggle ? block : rawText;
  toggleBtn?.addEventListener('click', () => {
    mode = mode === 'block' ? 'full' : 'block';
    ta.value = mode === 'block' ? block : rawText;
    toggleBtn.textContent = mode === 'block' ? '改为全文' : '仅取代码块';
  });
}

async function drStartAgent(t, preselectRole = 'dev'){
  if (!t) return;
  await ensureModelCatalogue();
  let info = { agents: [], roles: [] };
  try { info = await api('GET', '/api/agents'); } catch {}
  const dirs = projectForTask(t)?.dirs || [], primary = dirs.find(d => d.primary) || dirs[0];
  const roles = info.roles?.length ? info.roles : ['dev'];
  const opencode = (info.agents || []).find(a => a.kind === 'opencode'), codex = (info.agents || []).find(a => a.kind === 'codex');
  const agentOpts = `<option value="opencode"${opencode?.available ? '' : ' disabled'}>OpenCode${opencode?.available ? '' : '（不可用）'}</option><option value="codex"${codex?.available ? '' : ' disabled'}>Codex（审阅）${codex?.available ? '' : '（不可用）'}</option>`;
  const dlg = relDialog({
    title: '新建 Agent 会话', hint: '首轮发送会自动带上任务需求；已有会话下一条补一次。会话建立后工作目录不能改，Agent 会在这个目录直接执行命令（自动批准权限）。', submitLabel: '创建会话', wide: true,
    bodyHTML: `<div class="agent-form"><label><span>角色</span><select class="agent-role sel-native" data-sel="field">${optsHtml(roles.map(r => [r, AGENT_ROLE_LABEL[r] || r]), preselectRole)}</select></label><label><span>Agent</span><select class="agent-agent sel-native" data-sel="field">${agentOpts}</select></label><label><span>工作目录</span><div class="agent-dir-row"><input class="agent-dir" value="${esc(primary?.path || '')}" placeholder="D:\\WorkFiles\\code\\..."><button type="button" class="mini-btn" data-pick-dir="1">选目录</button></div></label><div><label for="agent-model">模型</label>${comboMarkup('agent-model', '留空 = 用 Agent 默认模型')}</div><label><span>已有外部会话 ID（选填）</span><input class="agent-ext-id" placeholder="ses_... 或 codex://threads/..."></label><div class="agent-hint">挂载已有会话后默认不重复注入任务背景。如 Codex Desktop 正打开该线程，发送可能因占锁失败。</div><label><span>单轮超时</span><select class="agent-timeout sel-native" data-sel="field">${timeoutOptionsHTML(null)}</select></label></div>`,
    onSubmit: async () => {
      const role = dlg.querySelector('.agent-role').value, agent = dlg.querySelector('.agent-agent').value;
      const dir = dlg.querySelector('.agent-dir').value.trim(), model = dlg.querySelector('#agent-model').value.trim();
      const extId = dlg.querySelector('.agent-ext-id').value.trim(), toutRaw = dlg.querySelector('.agent-timeout').value;
      if (!dir) throw new Error('工作目录不能为空');
      const r = await api('POST', '/api/tasks/' + enc(t.id) + '/sessions', {
        role, agent, working_directory: dir, model: model || undefined,
        ...(extId ? { external_session_id: extId } : {}), ...(toutRaw !== '' ? { timeout_ms: Number(toutRaw) } : {})
      });
      drActiveSessionId = r.session.id; await drLoad();
      toast(extId ? '已挂载外部会话' : r.created ? '已创建 Agent 会话' : '已打开已有会话');
    }
  });
  buildSels(dlg); selSync();
  try { appRoleDefaults = (await api('GET', '/api/settings')).role_defaults || {}; } catch { appRoleDefaults = {}; }
  const agentSel = dlg.querySelector('.agent-agent'), roleSel = dlg.querySelector('.agent-role');
  const modelCombo = comboFrom('agent-model', () => agentSel.value);
  modelCombo.refresh();
  const applyRoleDefaults = () => {
    const role = roleSel.value, wantAgent = agentForTaskRole(role);
    if ([...agentSel.options].some(o => o.value === wantAgent && !o.disabled)) agentSel.value = wantAgent;
    selSync(); modelCombo.setValue(modelForTaskRole(role, wantAgent)); modelCombo.refresh();
  };
  applyRoleDefaults();
  roleSel.addEventListener('change', applyRoleDefaults);
  agentSel.addEventListener('change', () => { modelCombo.setValue(modelForTaskRole(roleSel.value, agentSel.value)); modelCombo.refresh(); });
  dlg.querySelector('[data-pick-dir]')?.addEventListener('click', async () => {
    const input = dlg.querySelector('.agent-dir');
    try { const r = await pickDirectory(input.value); if (r.path) input.value = r.path; } catch (e) { toast('选目录失败：' + e.message); }
  });
}

/* ---------- 抽屉详情与头部 ---------- */
let drTask = null;

function drRenderDetail(t){
  drTask = t; drRenderOverview(t);
  const host = $('#drSections'), secs = buildSections(t), gaps = gapsSection(t);
  if (gaps) secs.unshift(gaps);
  if (drTab === 'action' && !secs.some(s => s.key === drTarget.section)) secs.push({ key: drTarget.section, title: '记录不可用', body: '请返回概览并刷新任务。' });
  const opened = new Set([...host.querySelectorAll('.sect.open')].map(e => e.dataset.k));
  if (!host.childElementCount) ['raw', 'brief', 'gaps'].forEach(k => opened.add(k));
  host.innerHTML = secs.map(sec => {
    if (sec.heading) return `<h3 class="sect-group-h" data-view="materials">${esc(sec.heading)}</h3>`;
    const open = opened.has(sec.key) || sec.key === drTarget?.section;
    const view = sec.key === 'gaps' ? (t.runtime_state === 'active' && !t.archived_at && !t.merged_into && t.status !== 'done' ? 'materials' : 'req') : 'materials';
    return `<section class="sect${open ? ' open' : ''}" data-k="${sec.key}" data-view="${view}"><div class="sect-h"><button type="button" class="sect-toggle" aria-expanded="${open}" aria-controls="dr-sec-${sec.key}"><span class="arw" aria-hidden="true">▶</span><span>${esc(sec.title)}</span></button><span class="spacer"></span>${t.merged_into ? '' : sec.action || ''}</div><div class="sect-b" id="dr-sec-${sec.key}">${sec.body}</div></section>`;
  }).join('');
  buildSels(host); selSync();

  const on = (sel, fn) => host.querySelector(sel)?.addEventListener('click', e => { e.stopPropagation(); fn(e.currentTarget, e); });
  host.querySelectorAll('.sect-h').forEach(h => h.addEventListener('click', e => {
    if (e.target.closest('button:not(.sect-toggle)')) return;
    h.querySelector('.sect-toggle').setAttribute('aria-expanded', String(h.parentElement.classList.toggle('open')));
  }));
  on('[data-raw-edit]', () => drEditRaw());
  on('[data-merge]', () => drStartMerge(drTask));
  on('[data-split]', () => drStartSplit(drTask));
  on('[data-add-dep]', () => drAddDep(drTask));
  on('[data-set-parent]', () => drSetParent(drTask));
  host.querySelectorAll('.rel-row[data-goto]').forEach(row => {
    const go = e => { if (!e.target.closest('[data-dep-del],[data-parent-del]')) { e.stopPropagation(); drOpen(row.dataset.goto); } };
    row.addEventListener('click', go);
    row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(e); } });
  });
  const bindLinkDel = (attr, title, hint, okText, okMsg, errPrefix) => host.querySelectorAll(`[${attr}]`).forEach(btn => btn.addEventListener('click', async e => {
    e.stopPropagation();
    if (!await askConfirm(title, hint, okText)) return;
    try { await api('DELETE', '/api/links/' + enc(btn.getAttribute(attr))); await drLoad(); await refresh(); toast(okMsg); }
    catch (err) { toast(errPrefix + err.message); }
  }));
  bindLinkDel('data-dep-del', '取消这条前置？', '已完成的状态不受影响。', '取消前置', '已取消这条前置', '取消失败：');
  bindLinkDel('data-parent-del', '解除这条上下级？', '任务会保留，状态将按剩余子项重新计算。', '解除关系', '已解除上下级', '解除失败：');
  on('[data-warn-clear]', async () => {
    try { await api('PATCH', '/api/tasks/' + enc(drTask.id), { link_warn: '' }); await drLoad(); await refresh(); }
    catch (err) { toast('清不掉：' + err.message); }
  });
  on('[data-verify-enable]', btn => withBtn(btn, '开启中…', async () => {
    const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/verify', { enableProject: true, force: true });
    await drLoad(); await refresh(); if (r.verification) watchVerify(drTaskId);
    toast(r.queued ? '已开启项目只读查证并开始查库' : (r.reason || '查证已提交'));
  }, '开启失败：'));
  host.querySelector('[data-verify-auto]')?.addEventListener('change', e => drQuick({ verify_auto: e.target.value ? e.target.value === 'on' : null }));
  on('[data-verify]', btn => withBtn(btn, '排队中…', async () => {
    const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/verify', { force: true });
    if (r.error) throw new Error(r.error);
    await drLoad(); if (r.verification) watchVerify(drTaskId);
    toast(r.queued ? '已提交查证' : (r.reason || '已有查证结果'));
  }, '查证失败：'));
  host.querySelectorAll('[data-verify-decision]').forEach(dec => dec.addEventListener('click', async e => {
    e.stopPropagation();
    const decision = dec.dataset.verifyDecision, needNote = decision === 'skip';
    const note = needNote ? await askText('跳过查证待确认项的依据', '会记录在决定里，之后仍可回查。') : '';
    if (note === null) return;
    if (needNote && !note.trim()) { toast('跳过需要写一句依据'); return; }
    try {
      const r = await api('POST', '/api/verifications/' + enc(drTask.verification.id) + '/decision', { decision, note });
      drTask = r.task; drTask.verification = r.verification; drTask.verification_current = true;
      await drLoad(); await refresh(); toast(decision === 'blocked' ? '已转为待澄清' : '已记录你的开工决定');
    } catch (err) { toast('记录决定失败：' + err.message); }
  }));
  on('[data-handoff-send]', async btn => {
    const target = host.querySelector('.handoff-target');
    if (!target?.value) { toast('先选择一个审阅 Session'); return; }
    if (!drMaterial?.id) { toast('先预览材料再发送'); return; }
    btn.disabled = true; btn.textContent = '发送中…';
    try {
      const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/handoffs', { role: drMaterial.role, targetSessionId: target.value, previewId: drMaterial.id });
      drMaterialStale = null; toast(r.queued ? '已交给审阅 Session' : (r.reason || '这条材料已经交接过'));
      await drLoad(); await refresh();
    } catch (err) {
      if ((err?.status === 409 || /材料依据已变化|重新预览/.test(String(err?.message || ''))) && drMaterial) {
        drMaterialStale = { previewId: drMaterial.id, role: drMaterial.role, message: err.message || '材料依据已变化，请刷新最新预览后再发送' };
        drRenderDetail(drTask); toast('材料依据已变化，请先点「刷新最新预览」确认后再发'); return;
      }
      toast('交接失败：' + err.message); btn.disabled = false; btn.textContent = '发送固定材料';
    }
  });
  const genMaterial = (btn, role, busyText, okMsg, errPrefix) => withBtn(btn, busyText, async () => {
    const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/materials', { role });
    drMaterial = r.preview; drMaterials = [r.preview, ...(drMaterials || [])]; drMaterialStale = null;
    drRenderDetail(drTask); toast(typeof okMsg === 'function' ? okMsg(r.preview) : okMsg);
  }, errPrefix);
  on('[data-material-refresh]', btn => genMaterial(btn, drMaterial?.role || drMaterialStale?.role || 'review', '刷新中…', p => `已刷新最新材料预览（hash ${String(p?.hash || '').slice(0, 8)}），请确认后发送`, '刷新预览失败：'));
  on('[data-material-preview]', btn => genMaterial(btn, host.querySelector('.mat-role')?.value || 'dev', '生成中…', '材料预览已生成', '生成失败：'));
  on('[data-review-start]', async () => {
    const id = drTaskId;
    try {
      const r = await api('POST', '/api/tasks/' + enc(id) + '/review/start', {});
      if (drTaskId === id) { if (drTab === 'action') drTarget = { section: 'review', record: r.review.id }; await drLoad(); }
      await syncAfterDecision(); toast('审理已更新');
    } catch (err) { toast('审理失败：' + err.message); }
  });
  on('[data-auto-review-save]', async () => {
    const value = String(host.querySelector('.auto-review-target')?.value || '');
    try { await api('PATCH', '/api/tasks/' + enc(drTaskId), { auto_review_session_id: value || null }); await drLoad(); toast(value ? '已启用固定自动送审' : '已关闭自动送审'); }
    catch (err) { toast('保存失败：' + err.message); }
  });
  on('[data-review-policy]', async () => {
    const prev = drReviews.policies?.[0];
    const form = await askFields({
      title: prev ? '更新审理授权' : '创建审理授权', hint: '每行是一项验收标准。全部验收并通过审理规则后，才可以结案。',
      fields: [
        { name: 'acceptance', label: '验收标准（每行一项）', type: 'textarea', rows: 3, value: prev?.acceptance || extractAcceptanceItems(drEvidence.context?.body || drTask.brief || '').join('\n') },
        { name: 'auto', label: '规则和验收项通过时自动结案', type: 'checkbox', value: prev?.auto_close || false },
        { name: 'cabinetTest', label: '要求由 Cabinet 执行项目测试', type: 'checkbox', value: prev?.require_cabinet_test || false }
      ]
    });
    if (!form) return;
    const acceptance = String(form.acceptance || '').trim();
    if (!acceptance) { toast('验收标准不能为空'); return; }
    try {
      await api('POST', '/api/tasks/' + enc(drTaskId) + '/review-policies', { acceptanceItems: acceptance.split(/\r?\n/).map(r => r.trim()).filter(Boolean), autoClose: !!form.auto, maxRounds: 2, requireDiff: true, requireTest: true, requireCabinetTest: !!form.cabinetTest });
      await drLoad(); await syncAfterDecision(); toast('审理授权已创建');
    } catch (err) { toast('授权失败：' + err.message); }
  });
  host.querySelectorAll('[data-review-action]').forEach(btn => btn.addEventListener('click', async e => {
    e.stopPropagation();
    const id = drTaskId, note = await askText('人工决定依据（可选）', '会记录在这次审理决定里。');
    if (note === null) return;
    try { await api('POST', '/api/reviews/' + enc(btn.dataset.reviewId) + '/decision', { decision: btn.dataset.reviewAction, note }); toast('审理决定已记录'); }
    catch (err) { toast('决定失败：' + err.message); }
    if (drTaskId === id) await drLoad();
    await syncAfterDecision();
  }));
  host.querySelectorAll('[data-decision-question]').forEach(btn => btn.addEventListener('click', async e => {
    e.stopPropagation();
    const q = (drTask.verification?.findings?.questions || [])[Number(btn.dataset.decisionQuestion)];
    if (!q) return;
    const recent = (drSessions.sessions || []).filter(s => ['plan', 'dev'].includes(s.role)).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
    try {
      const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/decisions', {
        question: q.question, options: (q.options?.length ? q.options : ['按建议推进', '暂缓并重新确认']).map((x, i) => ({ id: 'o' + (i + 1), label: x })),
        evidence: { verification_id: drTask.verification?.id || null, ...(q.id ? { verification_question_id: q.id } : {}) },
        recommendation: q.impact || '', ...(recent ? { targetSessionId: recent.id } : {})
      });
      drDecisions = [r.decision, ...drDecisions]; await drLoad(); await syncAfterDecision(); toast('决策卡已创建');
    } catch (err) { toast('创建失败：' + err.message); }
  }));
  bindDecisionHandlers(host);
  on('[data-context-save]', async () => {
    const body = host.querySelector('.ctx-body')?.value || '', expectedVersion = drEvidence.context ? drEvidence.context.version : 0;
    try {
      const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/context', { body, expectedVersion, source: 'manual' });
      drEvidence.context = r.context; drEvidence.versions = [r.context, ...(drEvidence.versions || [])];
      if (drTask) drTask.brief = body;
      await drLoad(); await refresh(); toast('共识已保存 v' + r.context.version);
    } catch (err) { toast('保存失败：' + err.message); }
  });
  on('[data-brief]', btn => withBtn(btn, '整理中…', async () => {
    const r = await api('POST', '/api/brief', { taskId: drTaskId, force: true });
    if (r.error) throw new Error(r.error);
    await drLoad(); await refresh(); drDocRender();
    host.querySelector('.sect[data-k="brief"]')?.classList.add('open');
    toast('需求已整理');
  }, '失败：'));
  drSyncTabs();
}

function drRenderHead(t){
  const locked = !!t.merged_into, into = locked ? (store.tasks || []).find(x => x.id === t.merged_into) : null;
  const titleEl = $('#drTitle'), toggle = $('#drAutopilotToggle'), noEl = $('#drNo');
  toggle.hidden = locked || !!t.archived_at || t.status === 'done';
  toggle.textContent = t.autopilot === false ? '开启自动接力' : '关闭自动接力';
  titleEl.textContent = t.title || '（无标题）';
  noEl.textContent = t.no || ''; noEl.hidden = !t.no;
  titleEl.dataset.edit = locked ? '' : '1';
  if (locked) titleEl.style.cursor = 'default';
  titleEl.onclick = locked ? null : () => drEditTitle(t);
  titleEl.tabIndex = locked ? -1 : 0;
  titleEl.onkeydown = locked ? null : e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); drEditTitle(t); } };
  if ($('#drLock')) $('#drLock').textContent = locked ? `已被合并进「${into?.title || t.merged_into}」，只读` : '';
  $('#drUnmerge').hidden = !t.has_merge || locked;
  $('#drDelete').hidden = locked;

  const knownProject = (store.projects || []).some(p => p.name === t.project);
  const archivedOpt = !knownProject && t.project ? `<option value="${esc(t.project)}" selected disabled>${esc(t.project)}（已归档）</option>` : '';
  const projOpts = archivedOpt + optsHtml((store.projects || []).map(p => [p.name, (isInbox(p.name) ? '未分配' : p.name) + `（${Number(p.taskCount || 0)}）`]), t.project);
  const fields = $('#drFields'), focused = document.activeElement;
  const focusedSelect = fields.contains(focused) ? focused.closest('.sel')?.nextElementSibling || focused : null;
  fields.innerHTML = `<select id="drPri" class="sel-native" aria-label="优先级" data-sel="inline"${locked ? ' disabled' : ''}>${optsHtml(['p0', 'p1', 'p2', 'p3', 'p4'].map(k => [k, PRI_LABEL[k]]), t.priority)}</select>`
    + `<select id="drProj" class="sel-native" aria-label="所属项目" data-sel="inline"${locked ? ' disabled' : ''}>${projOpts}</select>`
    + `<select id="drStatus" class="sel-native" aria-label="任务状态" data-sel="inline"${locked || t.has_children ? ' disabled' : ''}>${optsHtml([['todo', '未开始'], ['doing', '进行中'], ['done', '已完成']], t.status)}</select>`
    + (t.classify_state === 'failed' || t.classify_state === 'pending'
      ? `<button type="button" class="tag-retry" data-reclassify="1" title="${esc(t.classify_reason || '')}">${t.classify_state === 'pending' ? '判断中…' : '未判断 · 重试'}</button>` : '');
  if (t.has_children) {
    const note = document.createElement('div'), st = t.subtree || { total: 0, done: 0 };
    note.className = 'dr-lock';
    note.textContent = `状态由 ${t.child_count || 0} 个子项决定（${st.done}/${st.total} 已完成）`;
    fields.appendChild(note);
  }
  buildSels(fields); selSync();
  if (focusedSelect?.matches('select')) { const s = document.getElementById(focusedSelect.id); (s.previousElementSibling?.querySelector('.sel-btn') || s).focus({ preventScroll: true }); }
  $('#drPri').onchange = () => drQuick({ priority: $('#drPri').value });
  $('#drProj').onchange = () => { const name = $('#drProj').value, p = (store.projects || []).find(x => x.name === name); drQuick(p ? { project: name, project_id: p.id } : { project: name }); };
  $('#drStatus').onchange = () => drQuick({ status: $('#drStatus').value });
  $('#drMeta [data-reclassify]')?.addEventListener('click', e => withBtn(e.currentTarget, '提交中…', async () => {
    const r = await api('POST', '/api/tasks/' + enc(t.id) + '/reclassify');
    await drLoad();
    if (r.queued === false) { toast('已经在判断了，稍等'); return; }
    toast('已重新提交判断');
    watchClassify(t.id).then(() => { if (drTaskId === t.id) drLoad(); });
  }, '提交失败：'));
}

async function drQuick(patch){
  const id = drTaskId;
  if (!id) return;
  try { await updateTaskStatus('PATCH', '/api/tasks/' + enc(id), patch); if (drTaskId === id) await drLoad(); await syncAfterDecision(); }
  catch (e) { toast('改不了：' + e.message); }
}

let drImages = [], drFiles = [];
const drRenderThumbs = () => renderThumbList($('#drThumbs'), drImages, drFiles);
const drUpload = f => uploadTo(f, drImages, drFiles, drRenderThumbs, e => toast('上传失败：' + e.message));

async function drSend(){
  const input = $('#drInput'), text = input.value.trim(), imgs = drImages.map(i => i.path), fls = drFiles.map(f => f.path);
  if ((!text && !imgs.length && !fls.length) || drBusy || !drTaskId) return;
  const taskId = drTaskId;
  drBusy = true; $('#drSend').disabled = true; input.value = ''; drChatDrafts.delete(taskId); input.style.height = 'auto';
  drImages = []; drFiles = []; drRenderThumbs();
  try {
    const r = await api('POST', '/api/chat', { taskId, text, images: imgs, files: fls });
    if (taskId !== drTaskId) return;
    await drLoad(); await refresh();
    if (r.clarify_points?.length) toast('还需要确认：' + r.clarify_points.join('；'));
  } catch (e) {
    toast('发送失败：' + e.message);
    if (input && !input.value.trim()) { input.value = text; drChatDrafts.set(taskId, text); autoGrow(); }
    imgs.forEach(p => drImages.push({ path: p, url: imgUrl(p), name: '' }));
    fls.forEach(p => drFiles.push({ path: p, name: p, original: String(p).split(/[\\/]/).pop(), size: 0 }));
    drRenderThumbs();
  } finally { drBusy = false; drFootSync(); input.focus(); }
}

function drEditTitle(t){
  const titleEl = $('#drTitle');
  if (!titleEl || titleEl._editing) return;
  const before = t.title || '', input = document.createElement('input');
  input.className = 'dr-title-in'; input.value = before; input.setAttribute('aria-label', '任务标题');
  titleEl._editing = true; titleEl.replaceWith(input); input.focus(); input.select();
  let done = false;
  const restore = () => { titleEl._editing = false; input.replaceWith(titleEl); };
  const cancel = () => { if (!done) { done = true; restore(); } };
  const commit = async () => {
    if (done) return;
    const next = input.value.trim();
    if (next === before) { cancel(); return; }
    if (!next) { toast('标题不能为空'); input.focus(); return; }
    done = true;
    try {
      const r = await api('PATCH', '/api/tasks/' + enc(t.id), { title: next });
      restore(); drRenderHead(r);
      const hit = (store.tasks || []).find(x => x.id === t.id);
      if (hit) hit.title = r.title;
      render(); toast('标题已改');
    } catch (e) { toast('改不了：' + e.message); done = false; input.focus(); }
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
  });
  input.addEventListener('blur', commit);
}

function drEditRaw(){
  const sect = $('#drDetail')?.querySelector('.sect[data-k="raw"]'), bodyEl = sect?.querySelector('.sect-b');
  if (!bodyEl || !drTask || bodyEl.querySelector('.sect-edit')) return;
  const before = String(drTask.payload?.text || '');
  bodyEl.innerHTML = '<textarea class="sect-edit" aria-label="原始描述"></textarea><div class="dr-row" style="margin-top:7px"><span class="hint">保存只改原文，不动图片和附件</span><button type="button" data-raw-cancel="1">取消</button><button type="button" class="primary" data-raw-save="1">保存</button></div>';
  const ta = bodyEl.querySelector('.sect-edit');
  ta.value = before; sect.classList.add('open');
  const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, 420) + 'px'; };
  fit(); ta.addEventListener('input', fit); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  const cancel = () => drRenderDetail(drTask);
  bodyEl.querySelector('[data-raw-cancel]').addEventListener('click', cancel);
  bodyEl.querySelector('[data-raw-save]').addEventListener('click', async () => {
    if (ta.value === before) { cancel(); return; }
    try {
      const r = await api('PATCH', '/api/tasks/' + enc(drTaskId), { payload: { text: ta.value } });
      drTask = r; drRenderDetail(r); drDocRender();
      const hit = (store.tasks || []).find(x => x.id === r.id);
      if (hit) hit.payload = r.payload;
      toast('原文已保存');
    } catch (e) { toast('保存失败：' + e.message); }
  });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); bodyEl.querySelector('[data-raw-save]').click(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
  });
}

async function drConfirmReady(t){
  const btn = $('#drReady');
  if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
  try {
    const r = await api('PATCH', '/api/tasks/' + enc(t.id), { dev_ready: true });
    drRenderHead(r); drRenderDetail(r); await refresh();
    toast(isInbox(r.project) ? '已进未分配（点侧栏「默认」筐分项目）' : '已进看板');
  } catch (e) { toast('操作失败：' + e.message); if (btn) { btn.disabled = false; btn.textContent = '确认可以开工'; } }
}

async function drUnarchive(t){
  try { await api('PATCH', '/api/tasks/' + enc(t.id), { archived_at: null }); await refresh(); drClose(); toast('已取回，回到已完成列'); }
  catch (e) { toast('取回失败：' + e.message); }
}
