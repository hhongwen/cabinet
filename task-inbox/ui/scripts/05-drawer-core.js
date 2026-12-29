/* ---------------- 卡片抽屉核心 ---------------- */
let drTaskId = null, drBusy = false, drLinks = { asFrom: [], asTo: [] };
let drSessions = { sessions: [] }, drEvidence = { artifacts: [], context: null, versions: [] };
let drTimeline = [], drMaterials = [], drMaterial = null, drMaterialStale = null, drDecisions = [];
const CUSTOM_DECISION_ID = '__custom__';
const decisionOptionDrafts = new Map(), decisionNoteDrafts = new Map(), decisionDestDrafts = new Map();
let drReviews = { latest: null, cases: [], policies: [] };
let drActiveSessionId = null, drAgentTimer = null, drLiveClockTimer = null, drAgentFailures = 0;
let drTab = 'req', drTarget = null, drOpener = null, drOpenId = '';
const drNarrow = matchMedia('(max-width:1099px)');
let drFootMode = 'chat', drComposerSession = null, drMessages = [];
const drChatDrafts = new Map(), drAgentDrafts = new Map(), drFlowNotes = new Map();
let drFlowAnswers = new Map(), drFlowNote = '', drFlowAi = false, drFlowModels = { dev: '', plan: '' };
let drOverviewHtml = '', drLoadSeq = 0, drLoadFailed = false;

function drSaveCurrentDraft(){
  const input = $('#drInput');
  if (!drTaskId || !input) return;
  const val = input.value;
  const map = drFootMode === 'agent' ? drAgentDrafts : drChatDrafts;
  const key = drFootMode === 'agent' ? drComposerSession : drTaskId;
  if (key) val ? map.set(key, val) : map.delete(key);
  drFlowNote ? drFlowNotes.set(drTaskId, drFlowNote) : drFlowNotes.delete(drTaskId);
}

const drLiveStateKey = live => live ? JSON.stringify([
  live.stage || '', live.text || '', live.updated_at || '', live.started_at || '',
  live.last_event_at || '', live.activity || '', live.activity_tone || '', live.files || [], live.recent || []
]) : '';

const drTaskSyncKey = t => t ? JSON.stringify([
  t.status || '', t.runtime_state || '', t.archived_at || '', t.merged_into || '',
  t.title || '', t.priority || '', t.dev_ready, t.dev_gaps || [], t.verify_blocked,
  t.plan_review_id, t.delivery_id, t.pending_plan, t.verification_state || '', t.review_status || '',
  t.open_decision_count || 0, t.delivery_state || '', t.delivery_turn_id || '',
  t.delivery_summary_state || '', t.delivery_verified, t.delivery_issue_count || 0,
  t.classify_state || '', t.agent_status || '', t.updated_at || ''
]) : '';

async function drRefreshFlow(){
  if (!drTaskId || drBusy) return;
  if (!drTask) { if (drLoadFailed) await drLoad(); return; }
  const next = (store.tasks || []).find(t => t.id === drTaskId);
  if (!next) return;
  const liveChanged = drLiveStateKey(next.live_state) !== drLiveStateKey(drTask.live_state);
  const sameStage = (next.live_state?.stage || '') === (drTask.live_state?.stage || '');
  if (drLoadFailed || drTaskSyncKey(next) !== drTaskSyncKey(drTask) || (liveChanged && !sameStage)) {
    await drLoad();
  } else if (liveChanged) {
    drTask.live_state = next.live_state || null;
    drRenderOverview(drTask);
  }
}

function drSyncLiveClock(){
  const update = () => {
    const node = drTaskId && $('#drOverview [data-live-clock]');
    if (!node || typeof formatLiveClock !== 'function') { clearInterval(drLiveClockTimer); drLiveClockTimer = null; return false; }
    const clock = formatLiveClock(node.dataset.started, node.dataset.last);
    if (node.textContent !== clock.text) node.textContent = clock.text;
    node.classList.toggle('is-warn', clock.stale);
    const section = node.closest('.flow-detail'), pill = section?.querySelector('[data-live-human]');
    if (pill) {
      pill.classList.toggle('is-warn', clock.stale); pill.classList.toggle('is-ok', !clock.stale);
      pill.textContent = clock.stale ? '等待状态核实' : '当前无需人工操作';
    }
    const note = section?.querySelector('[data-live-stale]');
    if (note) note.hidden = !clock.stale;
    return true;
  };
  if (update() && !drLiveClockTimer) drLiveClockTimer = setInterval(update, 5000);
}

function drResetState(loading = false){
  drTask = null; drVerifyWatchId = null; drLoadFailed = false;
  drLinks = { asFrom: [], asTo: [] };
  drSessions = loading ? { sessions: [], loading: true } : { sessions: [] };
  drEvidence = { artifacts: [], context: null, versions: [] };
  drTimeline = []; drMaterials = []; drMaterial = null; drMaterialStale = null; drDecisions = [];
  drReviews = loading ? { latest: null, cases: [], policies: [], loading: true } : { latest: null, cases: [], policies: [] };
  drActiveSessionId = null; drMessages = []; drFootMode = 'chat'; drComposerSession = null;
  clearInterval(drAgentTimer); drAgentTimer = null;
  clearInterval(drLiveClockTimer); drLiveClockTimer = null;
  drAgentFailures = 0;
}

function drOpen(id, { section, record, opener } = {}){
  drSaveCurrentDraft();
  drOpener = opener || drOpener;
  if (opener) drOpenId = opener.dataset.id || '';
  drDocClose(false);
  drResetState(true);
  drTaskId = id;
  drFlowAnswers = new Map(); drFlowNote = drFlowNotes.get(id) || ''; drFlowAi = false; drFlowModels = { dev: '', plan: '' };
  drTab = record ? 'action' : 'req';
  drTarget = record ? { section, record } : null;
  $('#drInput').value = drChatDrafts.get(id) || '';
  $('#drTitle').textContent = '正在加载任务…';
  $('#drNo').textContent = ''; $('#drNo').hidden = true;
  $('#drFields').textContent = ''; $('#drLock').textContent = '';
  drSetOverview(''); $('#drSections').innerHTML = ''; $('#agentList').innerHTML = '';
  $('#drDetail').scrollTop = 0; $('#drMore').open = false;
  drRestoreWidth();
  const drawer = $('#drawer');
  drawer.inert = false; drawer.classList.add('on');
  $('#app').inert = drNarrow.matches;
  drSyncTabs();
  $('#drClose').focus({ preventScroll: true });
  drLoad();
  modelCatalogueLoading?.then(() => { if (drTaskId === id && drTask) drRenderOverview(drTask); });
}

function drRestoreWidth(){
  const v = Number(localStorage.getItem(LS_DRV));
  if (Number.isFinite(v) && v >= drWidthMin()) document.documentElement.style.setProperty('--dr-w', Math.min(v, 1180) + 'px');
}

function drClose(){
  drSaveCurrentDraft();
  drTaskId = null; drTab = 'req'; drTarget = null;
  drResetState(false);
  drDocClose(false);
  $('#drMore').open = false;
  const drawer = $('#drawer');
  drawer.classList.remove('on'); drawer.inert = true;
  $('#app').inert = false;
  const opener = drOpener?.isConnected ? drOpener : drOpenId && $(':is(#board,#workspace) [data-id="' + CSS.escape(drOpenId) + '"]');
  opener?.focus?.({ preventScroll: true });
  drOpener = null; drOpenId = '';
}

async function drLoad(){
  if (!drTaskId) return;
  const id = drTaskId, seq = ++drLoadSeq, stale = () => drTaskId !== id || drLoadSeq !== seq;
  const target = drTarget, base = '/api/tasks/' + enc(id);
  const taskP = api('GET', base);
  const sessionsP = api('GET', base + '/sessions').catch(err => ({ sessions: [], unavailable: true, error: err?.message || '会话服务暂时不可用' }));
  const artifactsP = api('GET', base + '/artifacts').catch(() => ({ artifacts: [] }));
  const contextP = api('GET', base + '/context').catch(() => ({ context: null, versions: [] }));
  const decisionsP = api('GET', base + '/decisions' + (target?.section === 'decisions' ? '?selected=' + enc(target.record) : '')).catch(() => ({ decisions: [] }));
  const rolesP = ensureRoleDefaults();
  const reviewsP = api('GET', base + '/reviews' + (target?.section === 'review' ? '?selected=' + enc(target.record) : ''))
    .catch(err => ({ latest: null, cases: [], policies: [], unavailable: true, error: err?.message || '审阅服务暂时不可用' }));
  const linksP = api('GET', base + '/links').catch(() => ({ asFrom: [], asTo: [] }));
  const timelineP = api('GET', base + '/timeline').catch(() => ({ items: [] }));
  const materialsP = api('GET', base + '/materials').catch(() => ({ preview: null, previews: [] }));

  let t;
  try {
    const r = await taskP;
    if (stale()) return;
    drLoadFailed = false;
    drMessages = r.messages || [];
    t = r.task || r;
    if (r.verification !== undefined) t.verification = r.verification;
    if (r.verification_current !== undefined) t.verification_current = r.verification_current;
    t.delivery = r.delivery || null; t.plan_review = r.plan_review || null; t.plan_synthesis = r.plan_synthesis || null;
    drRenderHead(t); drRenderDetail(t); drRenderAgents(); drRenderTabs(); drSyncTabs(); drDocRender();
    if (t.verification && ['pending', 'running'].includes(t.verification.state)) watchVerify(id);
  } catch (e) {
    if (stale()) return;
    drLoadFailed = true; drTab = 'req';
    drSetOverview('<div class="dr-empty">读不到任务：' + esc(e.message) + '</div>');
    drSyncTabs(); toast('读不到任务：' + e.message);
    return;
  }

  const focusAction = sec => {
    if (drTab === 'action' && target?.section === sec && document.activeElement === $('#drClose')) {
      $('#drSections .sect:not([hidden]) .sect-toggle')?.focus({ preventScroll: true });
    }
  };
  await Promise.all([
    Promise.all([sessionsP, artifactsP, contextP, decisionsP, rolesP]).then(([sessions, artifacts, context, decisions]) => {
      if (stale()) return;
      drSessions = sessions;
      drEvidence = { artifacts: artifacts.artifacts || [], context: context.context || null, versions: context.versions || [] };
      drDecisions = decisions.decisions || [];
      if (!drActiveSessionId && drSessions.sessions?.length) drActiveSessionId = drSessions.sessions[0].id;
      drRenderDetail(t); drRenderAgents(); drRenderTabs(); drSyncTabs(); drDocRender();
      focusAction('decisions');
      const busy = (drSessions.sessions || []).find(agentSessionBusy);
      if (busy) pollAgentSession(busy.id);
    }),
    reviewsP.then(reviews => {
      if (stale()) return;
      drReviews = reviews || { latest: null, cases: [], policies: [] };
      drRenderDetail(t); drSyncTabs(); focusAction('review');
    }),
    Promise.all([linksP, timelineP, materialsP]).then(([links, timeline, materials]) => {
      if (stale()) return;
      drLinks = links; drTimeline = timeline.items || [];
      drMaterials = materials.previews || []; drMaterial = materials.preview || null;
      drRenderDetail(t); drSyncTabs();
    })
  ]);
}

/* ---------------- 文档预览栏 & 拖拽调宽 ---------------- */
const LS_DRW = 'ti.drPaneW', LS_DRV = 'ti.drawerW';
let drDocMode = 'brief', drDocDiff = null, docDrag = null, drGripDrag = null, drDocTrigger = null;

const drWidthMin = () => 380;
const drWidthMax = () => Math.min(1180, Math.round(window.innerWidth * 0.52));

function drApplyWidth(w){
  const el = $('#drawer');
  if (!el) return;
  const max = el.classList.contains('doc-on') ? Math.min(1180, window.innerWidth - 24) : drWidthMax();
  const v = Math.max(drWidthMin(), Math.min(max, Math.round(w)));
  if (el.classList.contains('doc-on')) el.style.setProperty('--dr-wide-w', v + 'px');
  else document.documentElement.style.setProperty('--dr-w', v + 'px');
  return v;
}

function drDocPaneW(){ const v = Number(localStorage.getItem(LS_DRW)); return Number.isFinite(v) && v >= 360 ? v : 460; }

function drDocFit(){
  const el = $('#drawer');
  if (!el?.classList.contains('doc-on')) return;
  const vw = window.innerWidth, full = vw < 1080;
  el.classList.toggle('doc-full', full);
  if (full) return;
  const total = Math.min(1180, vw - 24);
  el.style.setProperty('--dr-wide-w', total + 'px');
  el.style.setProperty('--dr-pane-w', Math.min(drDocPaneW(), Math.max(360, total - 380)) + 'px');
}

function drDocOpen(mode){
  drDocMode = mode || 'brief';
  const el = $('#drawer');
  if (!el) return;
  drDocTrigger = document.activeElement;
  el.classList.add('doc-on');
  drDocFit(); drDocSyncTabs(); drDocRender();
  $('#drDocClose').focus({ preventScroll: true });
}

function drDocClose(restoreFocus = true){
  const el = $('#drawer');
  if (!el) return;
  el.classList.remove('doc-on', 'doc-full');
  el.style.removeProperty('--dr-wide-w'); el.style.removeProperty('--dr-pane-w');
  if (restoreFocus && drDocTrigger) (drDocTrigger.isConnected ? drDocTrigger : $('#drDetail')).focus({ preventScroll: true });
  drDocTrigger = null; drDocDiff = null;
}

function drDocSyncTabs(){
  $('#drDocTabs')?.querySelectorAll('.doc-tab').forEach(b => {
    b.classList.toggle('on', b.dataset.doc === drDocMode);
    if (b.dataset.doc === 'diff') b.hidden = !drDocDiff;
  });
}

function drDocSource(t){
  if (drDocMode === 'diff') return drDocDiff?.diff || '';
  const task = t || drTask;
  if (!task) return '';
  if (drDocMode === 'raw') {
    return [task.payload?.text && String(task.payload.text), task.payload?.urls?.length && ('链接：\n' + task.payload.urls.join('\n'))].filter(Boolean).join('\n\n');
  }
  return String(drEvidence.context?.body || task.brief || '');
}

function drDocRender(){
  const host = $('#drDocBody');
  if (!host || !$('#drawer')?.classList.contains('doc-on')) return;
  const src = drDocSource();
  host.innerHTML = drDocMode === 'diff'
    ? `<div class="doc-md"><h3>${esc(drDocDiff?.file || '')}</h3><pre>${esc(src)}</pre></div>`
    : (src ? `<div class="doc-md">${mdToHtml(src)}</div>` : '');
  host.scrollTop = 0;
}

$('#drDocClose')?.addEventListener('click', drDocClose);
$('#drDocTabs')?.addEventListener('click', e => {
  const btn = e.target.closest('.doc-tab');
  if (btn) { drDocMode = btn.dataset.doc; drDocSyncTabs(); drDocRender(); }
});
$('#drDocCopy')?.addEventListener('click', async () => {
  const src = drDocSource();
  if (!src) { toast('没有内容可复制'); return; }
  try { await navigator.clipboard.writeText(src); toast('已复制原文'); }
  catch { toast('复制失败：浏览器不给剪贴板权限'); }
});

$('#drSplit')?.addEventListener('pointerdown', e => {
  const el = $('#drawer');
  if (!el?.classList.contains('doc-on') || el.classList.contains('doc-full')) return;
  const r = el.getBoundingClientRect();
  docDrag = { left: r.left, max: r.width - 340 };
  e.target.setPointerCapture?.(e.pointerId); e.target.classList.add('hot'); e.preventDefault();
});
$('#drSplit')?.addEventListener('pointermove', e => {
  if (docDrag) $('#drawer').style.setProperty('--dr-pane-w', Math.round(Math.max(360, Math.min(docDrag.max, e.clientX - docDrag.left))) + 'px');
});
$('#drSplit')?.addEventListener('pointerup', e => {
  if (!docDrag) return;
  docDrag = null; e.target.classList.remove('hot');
  const w = parseInt(getComputedStyle($('#drawer')).getPropertyValue('--dr-pane-w'), 10);
  if (Number.isFinite(w)) localStorage.setItem(LS_DRW, String(w));
  drDocFit();
});
$('#drSplit')?.addEventListener('pointercancel', () => { docDrag = null; $('#drSplit').classList.remove('hot'); });

$('#drGrip')?.addEventListener('pointerdown', e => {
  const el = $('#drawer');
  if (!el) return;
  drGripDrag = { right: window.innerWidth, w: el.getBoundingClientRect().width };
  e.currentTarget.setPointerCapture?.(e.pointerId); e.currentTarget.classList.add('hot');
  document.body.classList.add('col-resizing'); e.preventDefault();
});
$('#drGrip')?.addEventListener('pointermove', e => { if (drGripDrag) drApplyWidth(drGripDrag.right - e.clientX); });
$('#drGrip')?.addEventListener('pointerup', e => {
  if (!drGripDrag) return;
  drGripDrag = null; e.currentTarget.classList.remove('hot'); document.body.classList.remove('col-resizing');
  const el = $('#drawer');
  if (!el.classList.contains('doc-on')) localStorage.setItem(LS_DRV, String(Math.round(el.getBoundingClientRect().width)));
});
$('#drGrip')?.addEventListener('pointercancel', () => { drGripDrag = null; $('#drGrip')?.classList.remove('hot'); document.body.classList.remove('col-resizing'); });
window.addEventListener('resize', () => { drDocFit(); $('#app').inert = Boolean(drTaskId && drNarrow.matches); });

/* ---------------- Markdown 渲染 ---------------- */
function mdToHtml(src){
  const lines = String(src || '').split('\n'), out = [];
  let inList = null, fence = null, quote = null;
  const closeList = () => { if (inList) { out.push('</' + inList + '>'); inList = null; } };
  const closeQuote = () => { if (quote) { out.push('<blockquote>' + quote.map(inline).join('<br>') + '</blockquote>'); quote = null; } };
  const closeAll = () => { closeList(); closeQuote(); };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, '');
    if (/^\s*```\s*([\w+-]*)\s*$/.test(line)) {
      if (fence === null) { closeAll(); fence = []; }
      else { out.push('<pre><code>' + esc(fence.join('\n')) + '</code></pre>'); fence = null; }
      continue;
    }
    if (fence !== null) { fence.push(lines[i]); continue; }
    if (!line.trim()) { closeAll(); continue; }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { closeAll(); out.push('<hr>'); continue; }
    if (/^\s*\|/.test(line) && /^\s*\|?[\s:-]*-[\s:|-]*\|/.test(lines[i + 1] || '')) {
      closeAll();
      const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const head = cells(line), body = [];
      i++;
      while (i + 1 < lines.length && /^\s*\|/.test(lines[i + 1])) body.push(cells(lines[++i]));
      out.push('<table><thead><tr>' + head.map(c => '<th>' + inline(c) + '</th>').join('') + '</tr></thead>'
        + (body.length ? '<tbody>' + body.map(r => '<tr>' + head.map((_, k) => '<td>' + inline(r[k] || '') + '</td>').join('') + '</tr>').join('') + '</tbody>' : '') + '</table>');
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { closeAll(); const lv = Math.min(h[1].length + 1, 4); out.push(`<h${lv}>${inline(h[2])}</h${lv}>`); continue; }
    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) { closeList(); (quote ||= []).push(q[1]); continue; }
    closeQuote();
    const ul = line.match(/^\s*[-*+]\s+(.*)$/), ol = !ul && line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      const kind = ul ? 'ul' : 'ol';
      if (inList !== kind) { closeList(); out.push(`<${kind}>`); inList = kind; }
      out.push('<li>' + inline((ul || ol)[1]) + '</li>'); continue;
    }
    closeAll();
    out.push('<p>' + inline(line) + '</p>');
  }
  if (fence !== null) out.push('<pre><code>' + esc(fence.join('\n')) + '</code></pre>');
  closeAll();
  return out.join('');

  function inline(x){
    const parts = [];
    let s = esc(x).replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, href) => {
      if (!/^(https?:\/\/|\/)/i.test(href)) return m;
      parts.push(`<a href="${href}" target="_blank" rel="noopener">${label}</a>`);
      return '\u0000' + (parts.length - 1) + '\u0000';
    });
    return s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+?)`/g, '<code>$1</code>')
      .replace(/\u0000(\d+)\u0000/g, (_, n) => parts[Number(n)] || '');
  }
}

/* ---------------- 抽屉分段内容 ---------------- */
function buildSections(t){
  const secs = [{ heading: '需求与资料' }];
  const raw = [t.payload?.text && String(t.payload.text), t.payload?.urls?.length && ('链接：\n' + t.payload.urls.join('\n'))].filter(Boolean);
  secs.push({
    key: 'raw', title: '原始描述',
    action: `<button class="mini-btn" data-doc-open="raw">展开</button><button class="mini-btn" data-raw-edit="1">${raw.length ? '编辑' : '补一句'}</button>`,
    body: raw.length ? `<div>${esc(raw.join('\n\n'))}</div>` : '<span style="color:var(--text-3)">还没有原文。</span>'
  });
  if (t.payload?.images?.length) {
    secs.push({ key: 'imgs', title: '图片 ' + t.payload.images.length, body: t.payload.images.map(s => `<img src="${esc(imgUrl(s))}" alt="" loading="lazy">`).join('') });
  }
  if (t.payload?.files?.length) {
    secs.push({
      key: 'files', title: '附件 ' + t.payload.files.length,
      body: '<div class="files">' + t.payload.files.map(f => {
        const name = String(f).split(/[\\/]/).pop();
        return `<a href="${esc(fileHref(name))}"${fileAttrs(name)}>${esc(name)}</a>`;
      }).join('') + '</div>'
    });
  }
  secs.push({
    key: 'brief', title: '整理后的需求',
    action: `${t.brief ? '<button class="mini-btn" data-doc-open="1">展开</button>' : ''}<button class="mini-btn" data-brief="1">${t.brief ? '重新生成' : '生成需求'}</button>`,
    body: t.brief ? `<div class="md">${mdToHtml(t.brief)}</div>` : '<span style="color:var(--text-3)">还没有整理。点右上角生成一份能直接派给 agent 的需求说明。</span>'
  });

  secs.push({ heading: '查证与产出' });
  const verify = verificationSection(t); if (verify) secs.push(verify);
  secs.push(contextSection(t));
  const arts = artifactsSection(t); if (arts) secs.push(arts);
  const timeline = timelineSection(); if (timeline) secs.push(timeline);
  secs.push(materialsSection(t));

  secs.push({ heading: '决策与审理' });
  const decisions = drOverviewHasInlineDecisions(t)
    ? { key: 'decisions', title: '决策记录 ' + drDecisions.length, body: '<div class="hint">当前待决定事项已在概览页展开。</div>' }
    : decisionsSection(t);
  if (decisions) secs.push(decisions);
  secs.push(reviewSection(t));

  secs.push({ heading: '运行、设置与关系' });
  secs.push(runtimeSection(t));
  secs.push({ key: 'auto-review', title: '自动送审设置', body: autoReviewBlock(t) });
  secs.push({ key: 'verify-auto', title: '自动查证覆盖', body: autoVerifyBlock(t) });
  const rel = relSection(t); if (rel) secs.push(rel);
  return secs;
}

function relSection(t){
  const asFrom = drLinks.asFrom || [], asTo = drLinks.asTo || [], empty = !asFrom.length && !asTo.length, rows = [];
  const group = (list, label) => {
    if (!list.length) return;
    rows.push('<div class="rel-cap">' + esc(label) + '</div>');
    for (const l of list) {
      const other = (l.from_id === t.id ? l.to : l.from) || {};
      const cancel = t.merged_into ? '' : l.kind === 'depends_on'
        ? `<button type="button" class="rel-x" data-dep-del="${esc(l.id)}" title="取消这条前置">✕</button>`
        : l.kind === 'parent'
          ? `<button type="button" class="rel-x" data-parent-del="${esc(l.id)}" title="${l.from_id === t.id ? '解除这个子项' : '不再挂在它下面'}">✕</button>` : '';
      rows.push(`<div class="rel-row" role="button" tabindex="0" data-goto="${esc(other.id)}"><span>${esc(other.title || other.id)}</span><span class="sub">${esc(STATUS_LABEL[other.status] || other.status || '')}</span>${cancel}</div>`);
    }
  };
  for (const [src, kind, label] of [
    [asFrom, 'merge_parent', '合并来源'], [asFrom, 'split_of', '拆出去的'], [asFrom, 'parent', '上级'], [asFrom, 'depends_on', '等这些做完'],
    [asTo, 'merge_parent', '被合并进'], [asTo, 'split_of', '来自拆分'], [asTo, 'parent', '子项'], [asTo, 'depends_on', '挡住谁']
  ]) group(src.filter(l => l.kind === kind), label);
  const warn = t.link_warn ? `<div class="rel-warn"><span>${esc(t.link_warn)}</span><button type="button" class="mini-btn" data-warn-clear="1">知道了</button></div>` : '';
  const acts = t.merged_into ? '' : '<div class="rel-act"><button type="button" class="mini-btn" data-merge="1" title="把这张卡和别的卡合并成一张新卡">合并到别的卡</button><button type="button" class="mini-btn" data-split="1" title="把这张卡拆成几条（原卡会标成已完成）">拆成几条</button><button type="button" class="mini-btn" data-add-dep="1" title="加一条前置：它做完这张才能开工">加前置</button><button type="button" class="mini-btn" data-set-parent="1" title="把这张卡挂到另一张卡下面">挂到父卡下</button></div>';
  const body = empty
    ? `<span class="rel-empty">还没有关系和这张卡关联。${t.merged_into ? '' : '可以把它和别的卡合并、拆成几条，或者给它加前置。'}</span>`
    : `<div class="rel-list">${rows.join('')}</div>`;
  return { key: 'rel', title: empty ? '关系' : '关系 ' + (asFrom.length + asTo.length), body: warn + body + acts };
}

function gapsSection(t){
  if (t.dev_ready !== false || !(t.dev_gaps || []).length) return null;
  return { key: 'gaps', title: '还缺这些', body: '<ul class="dr-gaps">' + t.dev_gaps.map(g => `<li>${esc(g)}</li>`).join('') + '</ul>' };
}

function autoVerifyBlock(t){
  const project = projectForTask(t), devLike = ['开发', '运维'].includes(String(t.category || '').trim());
  const canVerify = !!(project?.verify_enabled && (project.verify_dirs || []).length);
  const cur = t.verify_auto == null ? '' : t.verify_auto ? 'on' : 'off';
  return `<div class="auto-review"><label>自动查证覆盖 <select class="sel-native" data-sel="field" data-verify-auto>${optsHtml([['', `按分类（${devLike ? '开启' : '关闭'}）`], ['on', '开启'], ['off', '关闭']], cur)}</select></label><div class="ver-status">${canVerify ? '默认按任务分类决定是否自动查证；这里可以只对这张卡覆盖。' : '项目还没开启只读查证授权，自动查证不会运行。'}</div></div>`;
}

function verificationSection(t){
  const v = t.verification || null, project = projectForTask(t);
  const devLike = ['开发', '运维'].includes(String(t.category || '').trim());
  const hasDirs = !!((project?.dirs || []).some(d => d.path));
  const canVerify = !!(!t.merged_into && !t.archived_at && project?.verify_enabled && (project.verify_dirs || []).length);
  if (!v && !devLike && !canVerify && !hasDirs && t.verify_auto == null) return null;
  if (!v && !canVerify) {
    const enable = hasDirs && !t.merged_into && !t.archived_at
      ? '<div class="rel-act"><button type="button" class="mini-btn primary" data-verify-enable="1">开启本项目只读查证并查库</button></div>' : '';
    return { key: 'verify', title: '仓库查证', body: `<div class="ver-status">这个项目还没有开启查证授权。${hasDirs ? '点下面的按钮，授权范围就是项目现有源目录。' : '先到「设置 → 编辑项目」给项目配一个源目录。'}</div>${enable}` };
  }
  const btn = `<button class="mini-btn" data-verify="1">${v ? '重新查证' : '查仓库'}</button>`;
  if (!v) return { key: 'verify', title: '仓库查证', action: btn, body: '<div class="ver-status">还没有查证。会把项目目录做成只读快照，在独立会话里查事实、建议和仍需你确认的问题。</div>' };
  const f = v.findings || {}, parts = [];
  if (v.state === 'pending' || v.state === 'running') {
    parts.push('<div class="ver-status"><b>查证中…</b> 只读分析会话正在读项目仓库，不会修改文件，也不会执行项目脚本。</div>');
  } else if (v.state === 'failed') {
    parts.push('<div class="ver-status"><b>查证失败</b>，原需求和缺口都保留。</div>');
    if (v.error) parts.push(`<div class="ver-err">${esc(v.error)}</div>`);
  } else {
    if (t.verification_current === false) parts.push('<div class="ver-err">这份结果已经被新的需求、工作区或授权版本取代，不能作为当前依据；请重新查证。</div>');
    if (f.facts?.length) parts.push('<div class="ver-group"><div class="ver-h">仓库已回答</div><ul class="ver-list">' + f.facts.map(x => `<li>${esc(x.claim)}${x.path ? `<span class="ver-src">${esc(x.path + (x.line ? ':' + x.line : ''))}</span>` : ''}${x.quote ? `<span class="ver-quote">${esc(x.quote)}</span>` : ''}</li>`).join('') + '</ul></div>');
    if (f.suggestions?.length) parts.push('<div class="ver-group"><div class="ver-h">建议方案（未确认）</div><ul class="ver-list">' + f.suggestions.map(x => `<li>${esc(x.text)}${x.basis ? `<span class="ver-quote">${esc(x.basis)}</span>` : ''}</li>`).join('') + '</ul></div>');
    if (f.questions?.length) parts.push('<div class="ver-group"><div class="ver-h">仍需确认</div>' + f.questions.map((x, i) => `<div class="ver-q">· ${esc(x.question)}${(x.options || []).map(o => `<div class="ver-opt">${esc(o)}</div>`).join('')}${x.impact ? `<div class="ver-opt">影响：${esc(x.impact)}</div>` : ''}${t.merged_into ? '' : `<button class="mini-btn" data-decision-question="${i}">建决策</button>`}</div>`).join('') + '</div>');
    if (f.unverified?.length) parts.push('<div class="ver-group"><div class="ver-h">运行环境未核实</div><ul class="ver-list">' + f.unverified.map(x => `<li>${esc(x)}</li>`).join('') + '</ul></div>');
    if (!parts.length) parts.push('<div class="ver-status">查证完成，但没有解析出可展示的结论。原始回答已保留，可重新查证。</div>');
    if (v.state === 'partial') parts.push('<div class="ver-err">模型返回的结构不完整，以上是能解析的部分。</div>');
    if (f.questions?.length && t.verify_blocked && !t.merged_into) {
      parts.push('<div class="ver-decision"><div class="ver-h">这些业务取舍未决，会阻塞开工</div><div class="ver-opt">确认可开工会记录你的决定；转为待澄清会回到「待澄清」。</div><div class="rel-act"><button type="button" class="mini-btn" data-verify-decision="proceed">确认可开工</button><button type="button" class="mini-btn" data-verify-decision="blocked">转为待澄清</button><button type="button" class="mini-btn" data-verify-decision="skip">本次跳过（留依据）</button></div></div>');
    }
  }
  if (v.session_id) parts.push(`<div class="ver-foot">来源会话：${esc(v.session_id)}${v.finished_at ? ' · ' + esc(ago(v.finished_at)) : ''}</div>`);
  return { key: 'verify', title: '仓库查证', action: ['pending', 'running'].includes(v.state) || !canVerify ? '' : btn, body: parts.join('') };
}

function contextSection(t){
  const c = drEvidence.context, v = c ? c.version : 0;
  return {
    key: 'context', title: '当前共识' + (c ? ' v' + v : ''),
    action: '<button class="mini-btn" data-context-save="1">保存共识</button>',
    body: `<div class="ctx-wrap"><textarea class="ctx-body" rows="6" placeholder="目标、已确认约束、当前进展、还差什么…">${esc(c?.body || '')}</textarea><div class="ctx-hint">${c ? `版本 v${v} · ${esc(c.source || 'manual')} · ${esc(ago(c.created_at))}` : '还没有共识版本；保存后成为 v1，旧版本不会被改写。'}</div></div>`
  };
}

function artifactsSection(t){
  const list = drEvidence.artifacts || [];
  if (!list.length) return null;
  const rows = list.map(a => {
    const src = a.source_kind + (a.source_id ? ' · ' + String(a.source_id).slice(0, 18) : '');
    const testMeta = a.kind === 'test' && a.meta ? ` · ${a.meta.test_origin === 'cabinet' ? 'Cabinet 执行' : '人工登记'} · ${esc(a.meta.command || '')} · exit ${esc(String(a.meta.exitCode))}` : '';
    const unatt = a.meta?.unattributed_paths?.length
      ? ' · 归属待确认：' + esc(a.meta.unattributed_paths.slice(0, 8).join('、')) + (a.meta.unattributed_paths.length > 8 ? ' 等 ' + a.meta.unattributed_paths.length + ' 项' : '') : '';
    return `<div class="art-row"><a href="/api/artifacts/${enc(a.id)}" target="_blank" rel="noopener">${esc(a.kind)}</a><span class="art-meta">${esc(a.path)} · ${esc(src)} · ${esc(a.sha256.slice(0, 10))} · ${esc(humanSize(a.bytes))} · ${esc(a.check_state)}${testMeta}${a.check_note ? ' · ' + esc(a.check_note) : ''}${unatt}</span></div>`;
  }).join('');
  return { key: 'artifacts', title: '证据 ' + list.length, body: `<div class="art-list">${rows}</div>` };
}

function materialsSection(t){
  const role = drMaterial?.role || 'dev';
  const opts = ['plan', 'dev', 'review', 'test'].map(r => `<option value="${r}"${r === role ? ' selected' : ''}><span>${esc(AGENT_ROLE_LABEL[r] || r)}</span></option>`).join('');
  const action = '<button class="mini-btn" data-material-preview="1">生成预览</button>';
  const rolePicker = `<label class="mat-role-row"><span>接收角色</span><select class="mat-role sel-native" data-sel="field">${opts}</select></label>`;
  if (!drMaterial) {
    return { key: 'materials', title: '角色材料预览', action, body: `<div class="mat-wrap">${rolePicker}<div class="ver-status">按角色汇总目标、共识、查证与证据材料；仅生成预览，不会发送给 Agent。</div></div>` };
  }
  const targets = (drSessions.sessions || []).filter(s => s.role === drMaterial.role);
  const stale = drMaterialStale && drMaterialStale.previewId === drMaterial.id;
  const handoff = !targets.length
    ? `<div class="hint">还没有 ${esc(drMaterial.role)} Session。请在「会话」中新建同角色会话。</div>`
    : `<div class="mat-handoff">${stale ? `<div class="dec-inbox-status" role="alert"><span>${esc(drMaterialStale.message || '材料依据已变化，当前预览已过期，请先刷新预览确认变更后再发送')}</span><button type="button" class="mini-btn primary" data-material-refresh="1">刷新最新预览</button></div>` : ''}<label class="mat-role-row"><span>交给</span><select class="handoff-target sel-native" data-sel="field">${optsHtml(targets.map(s => [s.id, (s.agent === 'codex' ? 'Codex' : 'OpenCode') + ' · ' + (s.model || '默认模型')]), '')}</select></label><button class="mini-btn" data-handoff-send="1">发送固定材料</button></div>`;
  return {
    key: 'materials', title: '角色材料预览 · ' + (AGENT_ROLE_LABEL[drMaterial.role] || drMaterial.role), action,
    body: `<div class="mat-wrap">${rolePicker}<div class="mat-meta">hash ${esc(drMaterial.hash)} · ${esc(ago(drMaterial.created_at))}</div><div class="md mat-body">${mdToHtml(drMaterial.body)}</div>${handoff}</div>`
  };
}

function timelineSection(limit = 30){
  if (!drTimeline.length) return null;
  const rows = drTimeline.slice(0, limit).map(it =>
    `<div class="tl-row"><span class="tl-time">${esc(ago(it.at))}</span>${limit > 3 ? `<span class="tl-kind">${esc(it.kind)}</span>` : ''}<span class="tl-title">${esc(it.title)}</span>${limit > 3 && it.detail ? `<span class="tl-detail">${esc(it.detail)}</span>` : ''}</div>`
  ).join('');
  return { key: 'timeline', title: '协作动态 ' + drTimeline.length, body: `<div class="tl-list">${rows}</div>` };
}
