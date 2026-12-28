/* ---------------- 卡片抽屉 ---------------- */

let drTaskId = null;
let drBusy = false;
// 当前抽屉里这张卡的关系。和 /api/tasks/:id 分两次拉：
// 只读卡片（没人点开）不该为关系多付一次查询，而关系区的数据要能单独刷新。
let drLinks = { asFrom: [], asTo: [] };
// 阶段 1A：这张卡的 Agent 会话。和 messages（与 Cabinet 对话）是两套数据，
// 故意分开存 —— 混在一起就分不清「改任务字段」和「让 Agent 改代码」。
let drSessions = { sessions: [] };
let drEvidence = { artifacts: [], context: null, versions: [] };
let drTimeline = [];
let drMaterials = [];
let drMaterial = null;
let drMaterialStale = null;
let drDecisions = [];
// 抽屉会因轮询/操作重绘；用户还没提交的选项与去向要跨重绘保留。
const CUSTOM_DECISION_ID = '__custom__';
const decisionOptionDrafts = new Map();
const decisionNoteDrafts = new Map();
const decisionDestDrafts = new Map();
let drReviews = { latest: null, cases: [], policies: [] };
let drActiveSessionId = null;
let drAgentTimer = null;
let drLiveClockTimer = null;
let drAgentFailures = 0;
let drTab = 'req';
let drTarget = null;
let drOpener = null;
let drOpenId = '';
const drNarrow = matchMedia('(max-width:1099px)');
let drFootMode = 'chat';
const drChatDrafts = new Map();
const drAgentDrafts = new Map();
const drFlowNotes = new Map();
let drComposerSession = null;
let drMessages = [];
let drFlowAnswers = new Map();
let drFlowNote = '';
let drFlowAi = false;
let drFlowModels = { dev: '', plan: '' };
let drOverviewHtml = '';
let drLoadSeq = 0;
let drLoadFailed = false;

function drSaveCurrentDraft(){
  const input = $('#drInput');
  if (!drTaskId || !input) return;
  const val = input.value;
  if (drFootMode === 'agent') {
    if (drComposerSession) {
      if (val) drAgentDrafts.set(drComposerSession, val);
      else drAgentDrafts.delete(drComposerSession);
    }
  } else {
    if (val) drChatDrafts.set(drTaskId, val);
    else drChatDrafts.delete(drTaskId);
  }
  if (drFlowNote) drFlowNotes.set(drTaskId, drFlowNote);
  else drFlowNotes.delete(drTaskId);
}

function drLiveStateKey(live){
  if (!live) return '';
  return JSON.stringify([
    live.stage || '', live.text || '', live.updated_at || '', live.started_at || '',
    live.last_event_at || '', live.activity || '', live.activity_tone || '',
    live.files || [], live.recent || []
  ]);
}

// 卡片和抽屉的单任务视图共享同一组任务字段；任务字段变化时两边都要刷新。
function drTaskSyncKey(t){
  if (!t) return '';
  return JSON.stringify([
    t.status || '', t.runtime_state || '', t.archived_at || '', t.merged_into || '',
    t.title || '', t.priority || '', t.dev_ready, t.dev_gaps || [], t.verify_blocked,
    t.plan_review_id, t.delivery_id, t.pending_plan, t.verification_state || '', t.review_status || '',
    t.open_decision_count || 0, t.delivery_state || '', t.delivery_turn_id || '',
    t.delivery_summary_state || '', t.delivery_verified, t.delivery_issue_count || 0,
    t.classify_state || '', t.agent_status || '', t.updated_at || ''
  ]);
}

async function drRefreshFlow(){
  if (!drTaskId || drBusy) return;
  if (!drTask) {
    // 首次打开抽屉就读不到任务时，后续轮询仍要继续重试恢复。
    if (drLoadFailed) await drLoad();
    return;
  }
  const next = (store.tasks || []).find(task => task.id === drTaskId);
  if (!next) return;
  const liveChanged = drLiveStateKey(next.live_state) !== drLiveStateKey(drTask.live_state);
  const sameStage = (next.live_state?.stage || '') === (drTask.live_state?.stage || '');
  const fieldsChanged = drTaskSyncKey(next) !== drTaskSyncKey(drTask);
  if (drLoadFailed || fieldsChanged || (liveChanged && !sameStage)) {
    await drLoad();
  } else if (liveChanged) {
    drTask.live_state = next.live_state || null;
    drRenderOverview(drTask);
  }
}

function drSyncLiveClock(){
  const update = () => {
    const node = drTaskId && $('#drOverview [data-live-clock]');
    if (!node || typeof formatLiveClock !== 'function') {
      clearInterval(drLiveClockTimer);
      drLiveClockTimer = null;
      return false;
    }
    const clock = formatLiveClock(node.dataset.started, node.dataset.last);
    if (node.textContent !== clock.text) node.textContent = clock.text;
    node.classList.toggle('is-warn', clock.stale);
    const section = node.closest('.flow-detail');
    const pill = section?.querySelector('[data-live-human]');
    if (pill) {
      pill.classList.toggle('is-warn', clock.stale);
      pill.classList.toggle('is-ok', !clock.stale);
      pill.textContent = clock.stale ? '等待状态核实' : '当前无需人工操作';
    }
    const note = section?.querySelector('[data-live-stale]');
    if (note) note.hidden = !clock.stale;
    return true;
  };
  if (update() && !drLiveClockTimer) drLiveClockTimer = setInterval(update, 5000);
}

function drOpen(id, { section, record, opener } = {}){
  drSaveCurrentDraft();
  drOpener = opener || drOpener;
  if (opener) drOpenId = opener.dataset.id || '';
  drDocClose(false);
  drTask = null;
  drTaskId = id;
  drVerifyWatchId = null;
  drLinks = { asFrom: [], asTo: [] };
  drSessions = { sessions: [], loading: true };
  drEvidence = { artifacts: [], context: null, versions: [] };
  drTimeline = [];
  drMaterials = [];
  drMaterial = null;
  drMaterialStale = null;
  drDecisions = [];
  drReviews = { latest: null, cases: [], policies: [], loading: true };
  drActiveSessionId = null;
  drMessages = [];
  drFlowAnswers = new Map();
  drFlowNote = drFlowNotes.get(id) || '';
  drFlowAi = false;
  drFlowModels = { dev: '', plan: '' };
  drLoadFailed = false;
  drTab = record ? 'action' : 'req';
  drTarget = record ? { section, record } : null;
  drFootMode = 'chat';
  drComposerSession = null;
  clearInterval(drAgentTimer);
  drAgentTimer = null;
  clearInterval(drLiveClockTimer);
  drLiveClockTimer = null;
  drAgentFailures = 0;
  const drInput = $('#drInput');
  drInput.value = drChatDrafts.get(id) || '';
  $('#drTitle').textContent = '正在加载任务…';
  $('#drNo').textContent = '';
  $('#drNo').hidden = true;
  $('#drFields').textContent = '';
  $('#drLock').textContent = '';
  drSetOverview('');
  $('#drSections').innerHTML = '';
  $('#agentList').innerHTML = '';
  $('#drDetail').scrollTop = 0;
  $('#drMore').open = false;
  drRestoreWidth();
  const drawer = $('#drawer');
  drawer.inert = false;
  drawer.classList.add('on');
  $('#app').inert = drNarrow.matches;
  drSyncTabs();
  $('#drClose').focus({ preventScroll: true });
  drLoad();
  modelCatalogueLoading?.then(() => {
    if (drTaskId === id && drTask) drRenderOverview(drTask);
  });
}

/* 上次拖出来的宽度要留着 —— 每次打开都退回 480px，等于让用户重调一遍。 */
function drRestoreWidth(){
  const v = Number(localStorage.getItem(LS_DRV));
  if (Number.isFinite(v) && v >= drWidthMin()) {
    document.documentElement.style.setProperty('--dr-w', Math.min(v, 1180) + 'px');
  }
}

function drClose(){
  drSaveCurrentDraft();
  drTask = null;
  drTaskId = null;
  drLoadFailed = false;
  drVerifyWatchId = null;
  drLinks = { asFrom: [], asTo: [] };
  drSessions = { sessions: [] };
  drEvidence = { artifacts: [], context: null, versions: [] };
  drTimeline = [];
  drMaterials = [];
  drMaterial = null;
  drMaterialStale = null;
  drDecisions = [];
  drReviews = { latest: null, cases: [], policies: [] };
  drActiveSessionId = null;
  drMessages = [];
  drTab = 'req';
  drTarget = null;
  drFootMode = 'chat';
  drComposerSession = null;
  clearInterval(drAgentTimer);
  drAgentTimer = null;
  clearInterval(drLiveClockTimer);
  drLiveClockTimer = null;
  drAgentFailures = 0;
  drDocClose(false);
  $('#drMore').open = false;
  const drawer = $('#drawer');
  drawer.classList.remove('on');
  drawer.inert = true;
  $('#app').inert = false;
  const opener = drOpener?.isConnected ? drOpener
    : drOpenId && $(':is(#board,#workspace) [data-id="' + CSS.escape(drOpenId) + '"]');
  opener?.focus?.({ preventScroll: true });
  drOpener = null;
  drOpenId = '';
}

async function drLoad(){
  if (!drTaskId) return;
  const id = drTaskId;
  const seq = ++drLoadSeq;
  const stale = () => drTaskId !== id || drLoadSeq !== seq;
  const target = drTarget;
  const enc = encodeURIComponent(id);

  // 所有请求同时发出，但分层渲染：主任务先画，审阅等慢接口单独补刷，不阻塞正文首屏。
  const taskP = api('GET', '/api/tasks/' + enc);
  const sessionsP = api('GET', '/api/tasks/' + enc + '/sessions')
    .catch((err) => ({ sessions: [], unavailable: true, error: err?.message || '会话服务暂时不可用' }));
  const artifactsP = api('GET', '/api/tasks/' + enc + '/artifacts')
    .catch(() => ({ artifacts: [] }));
  const contextP = api('GET', '/api/tasks/' + enc + '/context')
    .catch(() => ({ context: null, versions: [] }));
  const decisionsP = api('GET', '/api/tasks/' + enc + '/decisions'
    + (target?.section === 'decisions' ? '?selected=' + encodeURIComponent(target.record) : ''))
    .catch(() => ({ decisions: [] }));
  const rolesP = ensureRoleDefaults();
  const reviewsP = api('GET', '/api/tasks/' + enc + '/reviews'
    + (target?.section === 'review' ? '?selected=' + encodeURIComponent(target.record) : ''))
    .catch((err) => ({ latest: null, cases: [], policies: [], unavailable: true, error: err?.message || '审阅服务暂时不可用' }));
  const linksP = api('GET', '/api/tasks/' + enc + '/links')
    .catch(() => ({ asFrom: [], asTo: [] }));
  const timelineP = api('GET', '/api/tasks/' + enc + '/timeline')
    .catch(() => ({ items: [] }));
  const materialsP = api('GET', '/api/tasks/' + enc + '/materials')
    .catch(() => ({ preview: null, previews: [] }));

  let t;
  try {
    const r = await taskP;
    if (stale()) return;
    drLoadFailed = false;
    drMessages = r.messages || [];
    t = r.task || r;
    // 1B：查证结果单独挂在任务上，不混进 brief —— 手改的 brief 和仓库事实
    // 各自有来源，合并成一个字段就说不清哪句是人写的、哪句是模型查的。
    if (r.verification !== undefined) t.verification = r.verification;
    if (r.verification_current !== undefined) t.verification_current = r.verification_current;
    t.delivery = r.delivery || null;
    t.plan_review = r.plan_review || null;
    t.plan_synthesis = r.plan_synthesis || null;
    drRenderHead(t);
    drRenderDetail(t);
    drRenderAgents();
    drRenderTabs();
    drSyncTabs();
    drDocRender();
    if (t.verification && ['pending', 'running'].includes(t.verification.state)) {
      watchVerify(id);
    }
  } catch (e) {
    if (stale()) return;
    drLoadFailed = true;
    drTab = 'req';
    drSetOverview('<div class="dr-empty">读不到任务：' + esc(e.message) + '</div>');
    drSyncTabs();
    toast('读不到任务：' + e.message);
    return;
  }

  const coreDone = Promise.all([sessionsP, artifactsP, contextP, decisionsP, rolesP]).then(
    ([sessions, artifacts, context, decisions]) => {
      if (stale()) return;
      drSessions = sessions;
      drEvidence = {
        artifacts: artifacts.artifacts || [],
        context: context.context || null,
        versions: context.versions || []
      };
      drDecisions = decisions.decisions || [];
      if (!drActiveSessionId && drSessions.sessions?.length) {
        drActiveSessionId = drSessions.sessions[0].id;
      }
      drRenderDetail(t);
      drRenderAgents();
      drRenderTabs();
      drSyncTabs();
      drDocRender();
      if (drTab === 'action' && target?.section === 'decisions' && document.activeElement === $('#drClose')) {
        $('#drSections .sect:not([hidden]) .sect-toggle')?.focus({ preventScroll: true });
      }
      const busy = (drSessions.sessions || []).find(agentSessionBusy);
      if (busy) pollAgentSession(busy.id);
    }
  );

  const reviewsDone = reviewsP.then((reviews) => {
    if (stale()) return;
    drReviews = reviews || { latest: null, cases: [], policies: [] };
    drRenderDetail(t);
    drSyncTabs();
    if (drTab === 'action' && target?.section === 'review' && document.activeElement === $('#drClose')) {
      $('#drSections .sect:not([hidden]) .sect-toggle')?.focus({ preventScroll: true });
    }
  });

  const extraDone = Promise.all([linksP, timelineP, materialsP]).then(([links, timeline, materials]) => {
    if (stale()) return;
    drLinks = links;
    drTimeline = timeline.items || [];
    drMaterials = materials.previews || [];
    drMaterial = materials.preview || null;
    drRenderDetail(t);
    drSyncTabs();
  });

  await Promise.all([coreDone, reviewsDone, extraDone]);
}

/* ---------------- 文档预览栏 ----------------
   为什么要有：抽屉里那块 44vh 的详情区，一条需求只能露出三分之一。
   这里给一份占满高度的阅读窗，左栏留着改字段和对话。

   宽度只有一个来源：--dr-pane-w（左栏）。整条抽屉 = 左栏 + 分隔条 + 预览，
   所以改左栏宽度就等于改预览宽度，不需要第二个变量跟着同步。 */

const LS_DRW = 'ti.drPaneW';
const LS_DRV = 'ti.drawerW';    // 抽屉本体的宽度（没开预览栏时那档）
let drDocMode = 'brief';        // brief | raw | diff
let drDocDiff = null;
let docDrag = null;
let drGripDrag = null;

/* 抽屉宽度：没开预览栏时由 --dr-w 决定；开了预览栏由 --dr-wide-w 决定
   （左栏 + 分隔条 + 预览，见下面的 drDocFit）。两处是不同变量，
   所以拖左边缘时要先看现在是哪种形态，再去改对应的那个。 */
function drWidthMin(){ return 380; }
function drWidthMax(){ return Math.min(1180, Math.round(window.innerWidth * 0.52)); }

function drApplyWidth(w){
  const el = $('#drawer');
  if (!el) return;
  const max = el.classList.contains('doc-on') ? Math.min(1180, window.innerWidth - 24) : drWidthMax();
  const v = Math.max(drWidthMin(), Math.min(max, Math.round(w)));
  if (el.classList.contains('doc-on')) el.style.setProperty('--dr-wide-w', v + 'px');
  else document.documentElement.style.setProperty('--dr-w', v + 'px');
  return v;
}

function drDocPaneW(){
  const v = Number(localStorage.getItem(LS_DRW));
  return Number.isFinite(v) && v >= 360 ? v : 460;
}

/* 视口太窄就不并排了：两栏各剩不到 400，左右都难受。
   这时让预览铺满整条抽屉（.doc-full），左栏暂时收起。 */
function drDocFit(){
  const el = $('#drawer');
  if (!el?.classList.contains('doc-on')) return;
  const vw = window.innerWidth;
  const full = vw < 1080;
  el.classList.toggle('doc-full', full);
  if (full) return;
  const total = Math.min(1180, vw - 24);
  const pane = Math.min(drDocPaneW(), Math.max(360, total - 380));
  el.style.setProperty('--dr-wide-w', total + 'px');
  el.style.setProperty('--dr-pane-w', pane + 'px');
}

let drDocTrigger = null;
function drDocOpen(mode){
  drDocMode = mode || 'brief';
  const el = $('#drawer');
  if (!el) return;
  drDocTrigger = document.activeElement;
  el.classList.add('doc-on');
  drDocFit();
  drDocSyncTabs();
  drDocRender();
  $('#drDocClose').focus({ preventScroll: true });
}

function drDocClose(restoreFocus = true){
  const el = $('#drawer');
  if (!el) return;
  el.classList.remove('doc-on', 'doc-full');
  el.style.removeProperty('--dr-wide-w');
  el.style.removeProperty('--dr-pane-w');
  if (restoreFocus && drDocTrigger) {
    (drDocTrigger.isConnected ? drDocTrigger : $('#drDetail')).focus({ preventScroll: true });
  }
  drDocTrigger = null;
  drDocDiff = null;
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
    const parts = [];
    if (task.payload?.text) parts.push(String(task.payload.text));
    if (task.payload?.urls?.length) parts.push('链接：\n' + task.payload.urls.join('\n'));
    return parts.join('\n\n');
  }
  return String(drEvidence.context?.body || task.brief || '');
}

function drDocRender(){
  const host = $('#drDocBody');
  if (!host || !$('#drawer')?.classList.contains('doc-on')) return;
  const src = drDocSource();
  if (drDocMode === 'diff') {
    host.innerHTML = '<div class="doc-md"><h3>' + esc(drDocDiff?.file || '')
      + '</h3><pre>' + esc(src) + '</pre></div>';
  } else {
    host.innerHTML = src ? '<div class="doc-md">' + mdToHtml(src) + '</div>' : '';
  }
  host.scrollTop = 0;
}

$('#drDocClose')?.addEventListener('click', drDocClose);
$('#drDocTabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.doc-tab');
  if (!btn) return;
  drDocMode = btn.dataset.doc;
  drDocSyncTabs();
  drDocRender();
});
$('#drDocCopy')?.addEventListener('click', async () => {
  const src = drDocSource();
  if (!src) { toast('没有内容可复制'); return; }
  try {
    await navigator.clipboard.writeText(src);
    toast('已复制原文');
  } catch {
    toast('复制失败：浏览器不给剪贴板权限');
  }
});

/* 拖动分隔条。宽度在 pointermove 里就写进 --dr-pane-w：
   等到 pointerup 才算的话，整个拖动过程没有反馈，像卡住了。 */
$('#drSplit')?.addEventListener('pointerdown', (e) => {
  const el = $('#drawer');
  if (!el?.classList.contains('doc-on') || el.classList.contains('doc-full')) return;
  docDrag = { left: el.getBoundingClientRect().left, max: el.getBoundingClientRect().width - 340 };
  e.target.setPointerCapture?.(e.pointerId);
  e.target.classList.add('hot');
  e.preventDefault();
});

$('#drSplit')?.addEventListener('pointermove', (e) => {
  if (!docDrag) return;
  const w = Math.max(360, Math.min(docDrag.max, e.clientX - docDrag.left));
  $('#drawer').style.setProperty('--dr-pane-w', Math.round(w) + 'px');
});

$('#drSplit')?.addEventListener('pointerup', (e) => {
  if (!docDrag) return;
  docDrag = null;
  e.target.classList.remove('hot');
  const w = parseInt(getComputedStyle($('#drawer')).getPropertyValue('--dr-pane-w'), 10);
  if (Number.isFinite(w)) localStorage.setItem(LS_DRW, String(w));
  drDocFit();
});

$('#drSplit')?.addEventListener('pointercancel', () => {
  docDrag = null;
  $('#drSplit').classList.remove('hot');
});

/* 抽屉左边缘拖宽。方向是反的：鼠标往左走，抽屉变宽。
   所以算的是「视口右边 − 指针 x」，不是指针的绝对位置。 */
$('#drGrip')?.addEventListener('pointerdown', (e) => {
  const el = $('#drawer');
  if (!el) return;
  drGripDrag = { right: window.innerWidth, w: el.getBoundingClientRect().width };
  e.currentTarget.setPointerCapture?.(e.pointerId);
  e.currentTarget.classList.add('hot');
  document.body.classList.add('col-resizing');
  e.preventDefault();
});

$('#drGrip')?.addEventListener('pointermove', (e) => {
  if (!drGripDrag) return;
  drApplyWidth(drGripDrag.right - e.clientX);
});

$('#drGrip')?.addEventListener('pointerup', (e) => {
  if (!drGripDrag) return;
  drGripDrag = null;
  e.currentTarget.classList.remove('hot');
  document.body.classList.remove('col-resizing');
  const el = $('#drawer');
  const w = Math.round(el.getBoundingClientRect().width);
  // 开预览栏时宽度归 --dr-wide-w 管，那份已经由 drDocFit 记住；这里只存窄档
  if (!el.classList.contains('doc-on')) localStorage.setItem(LS_DRV, String(w));
});

$('#drGrip')?.addEventListener('pointercancel', () => {
  drGripDrag = null;
  $('#drGrip')?.classList.remove('hot');
  document.body.classList.remove('col-resizing');
});

window.addEventListener('resize', () => {
  drDocFit();
  $('#app').inert = Boolean(drTaskId && drNarrow.matches);
});

// markdown：标题 / 列表 / 粗体 / 行内代码 / 链接 / 引用 / 分隔线 / 围栏代码 / 表格。
// 不引第三方库 —— 这个页面要能单文件双击打开，加一条 npm 依赖就多一条故障线。
// 安全前提：所有文本先 esc() 再过行内替换，标签是这里拼出来的，不是透传的。
function mdToHtml(src){
  const lines = String(src || '').split('\n');
  const out = [];
  let inList = null;     // 'ul' | 'ol'
  let fence = null;      // 围栏代码正在收集的行
  let quote = null;      // 引用块正在收集的行

  const closeList = () => { if (inList) { out.push('</' + inList + '>'); inList = null; } };
  // 逐行 inline 再用裸 <br> 拼：先 join 再 inline 的话，<br> 自己会被 esc 成 &lt;br&gt;
  const closeQuote = () => {
    if (quote) { out.push('<blockquote>' + quote.map(l => inline(l)).join('<br>') + '</blockquote>'); quote = null; }
  };
  const closeAll = () => { closeList(); closeQuote(); };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, '');

    // 围栏代码：里面的东西一律原样，不解析
    const f = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (f) {
      if (fence === null) { closeAll(); fence = []; }
      else {
        out.push('<pre><code>' + esc(fence.join('\n')) + '</code></pre>');
        fence = null;
      }
      continue;
    }
    if (fence !== null) { fence.push(lines[i]); continue; }

    if (!line.trim()) { closeAll(); continue; }

    // 分隔线
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { closeAll(); out.push('<hr>'); continue; }

    // 表格：当前行是 |...| 且下一行是分隔行，就把连续的 | 行一起吃掉
    if (/^\s*\|/.test(line) && /^\s*\|?[\s:-]*-[\s:|-]*\|/.test(lines[i + 1] || '')) {
      closeAll();
      const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const head = cells(line);
      i++;                                    // 跳过分隔行
      const body = [];
      while (i + 1 < lines.length && /^\s*\|/.test(lines[i + 1])) { i++; body.push(cells(lines[i])); }
      out.push('<table><thead><tr>' + head.map(c => '<th>' + inline(c) + '</th>').join('') + '</tr></thead>'
        + (body.length ? '<tbody>' + body.map(r =>
            '<tr>' + head.map((_, k) => '<td>' + inline(r[k] || '') + '</td>').join('') + '</tr>').join('') + '</tbody>' : '')
        + '</table>');
      continue;
    }

    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { closeAll(); const lv = Math.min(h[1].length + 1, 4); out.push('<h' + lv + '>' + inline(h[2]) + '</h' + lv + '>'); continue; }

    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) {
      closeList();
      if (!quote) quote = [];
      quote.push(q[1]);
      continue;
    }
    closeQuote();

    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    if (ul) {
      if (inList !== 'ul') { closeList(); out.push('<ul>'); inList = 'ul'; }
      out.push('<li>' + inline(ul[1]) + '</li>'); continue;
    }

    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) {
      if (inList !== 'ol') { closeList(); out.push('<ol>'); inList = 'ol'; }
      out.push('<li>' + inline(ol[1]) + '</li>'); continue;
    }

    closeAll();
    out.push('<p>' + inline(line) + '</p>');
  }
  if (fence !== null) out.push('<pre><code>' + esc(fence.join('\n')) + '</code></pre>');
  closeAll();
  return out.join('');

  function inline(x){
    // 链接先抽出 href，避免 esc 之后 & 变成 &amp; 拼进地址。
    // 只放行 http/https 和站内相对路径：javascript: 之类一律当普通文字。
    const parts = [];
    let s = esc(x).replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, href) => {
      if (!/^(https?:\/\/|\/)/i.test(href)) return m;
      parts.push('<a href="' + href + '" target="_blank" rel="noopener">' + label + '</a>');
      return '\u0000' + (parts.length - 1) + '\u0000';
    });
    s = s
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/`([^`]+?)`/g, '<code>$1</code>');
    return s.replace(/\u0000(\d+)\u0000/g, (m, n) => parts[Number(n)] || '');
  }
}

function buildSections(t){
  const secs = [{ heading: '需求与资料' }];

  // 1. 原始描述
  const raw = [];
  if (t.payload?.text) raw.push(String(t.payload.text));
  if (t.payload?.urls?.length) raw.push('链接：\n' + t.payload.urls.join('\n'));

  // 原文就地编辑：抄进来的原始记录是唯一的「事实来源」，
  // 改它只能走 PATCH payload.text，不能让模型代写（chat.mjs 也不给它开字段）
  // 空原文也给这一节：没有它就没地方「补一句」，而补原文是修好一条模糊任务最快的手段
  secs.push({
    key: 'raw',
    title: '原始描述',
    action: '<button class="mini-btn" data-doc-open="raw">展开</button>'
      + '<button class="mini-btn" data-raw-edit="1">' + (raw.length ? '编辑' : '补一句') + '</button>',
    body: raw.length
      ? '<div>' + esc(raw.join('\n\n')) + '</div>'
      : '<span style="color:var(--text-3)">还没有原文。</span>'
  });

  // 2. 图片
  if (t.payload?.images?.length) {
    const imgs = t.payload.images.map(src =>
      '<img src="' + esc(imgUrl(src)) + '" alt="" loading="lazy">').join('');
    secs.push({ key: 'imgs', title: '图片 ' + t.payload.images.length, body: imgs });
  }

  // 3. 附件
  if (t.payload?.files?.length) {
    const links = t.payload.files.map(f => {
      const name = String(f).split(/[\\/]/).pop();
      return '<a href="' + esc(fileHref(name)) + '"' + fileAttrs(name) + '>' + esc(name) + '</a>';
    }).join('');
    secs.push({ key: 'files', title: '附件 ' + t.payload.files.length, body: '<div class="files">' + links + '</div>' });
  }

  // 4. 需求说明
  secs.push({
    key: 'brief',
    title: '整理后的需求',
    action: (t.brief ? '<button class="mini-btn" data-doc-open="1">展开</button>' : '')
      + '<button class="mini-btn" data-brief="1">'
      + (t.brief ? '重新生成' : '生成需求') + '</button>',
    body: t.brief
      ? '<div class="md">' + mdToHtml(t.brief) + '</div>'
      : '<span style="color:var(--text-3)">还没有整理。点右上角生成一份能直接派给 agent 的需求说明。</span>'
  });

  secs.push({ heading: '查证与产出' });
  // 5. 仓库查证：放在需求后面、关系前面。它回答「现在是什么」，
  //    关系回答「和别的卡怎么组织」，先事实后结构。
  const verify = verificationSection(t);
  if (verify) secs.push(verify);

  secs.push(contextSection(t));
  const arts = artifactsSection(t);
  if (arts) secs.push(arts);
  const timeline = timelineSection();
  if (timeline) secs.push(timeline);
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

  // 6. 关系（合并 / 拆分 / 依赖 / 层级）放在需求后面：
  //    原文 → 需求 → 关系，是一条从「要什么」到「怎么组织」的顺序；
  //    以前夹在原文和需求之间，读需求时会被整块关系打断。
  const rel = relSection(t);
  if (rel) secs.push(rel);

  return secs;
}

/* 关系区：列这张卡的所有关系，并给「合并到别的卡 / 拆成几条」两个入口。
   数据来自 drLinks（drLoad 时一并拉取），和卡片徽章的浮层读的是同一个接口 ——
   两处显示的必须永远一致，所以不各查一套。 */
function relSection(t){
  const asFrom = drLinks.asFrom || [];
  const asTo = drLinks.asTo || [];
  // 没有任何关系也要出这一区 —— 「合并到别的卡 / 拆成几条」两个入口就在这里，
  // 一张新卡恰恰最需要它们。之前这里 `if (!rows.length) return null`，
  // 结果没关系的卡永远看不到入口，第一次合并根本无从下手。
  const empty = !asFrom.length && !asTo.length;

  const rows = [];
  const group = (list, label) => {
    if (!list.length) return;
    rows.push('<div class="rel-cap">' + esc(label) + '</div>');
    for (const l of list) {
      const other = (l.from_id === t.id ? l.to : l.from) || {};
      // 依赖行和层级行多一个「取消」：合/拆是历史事实，不该随手删；
      // 依赖和上下级是当前的组织方式，判断错了就得能当场改。
      let cancel = '';
      if (!t.merged_into) {
        if (l.kind === 'depends_on') {
          cancel = '<button type="button" class="rel-x" data-dep-del="' + esc(l.id) + '"'
            + ' title="取消这条前置">✕</button>';
        } else if (l.kind === 'parent') {
          // 从子项看是「解除这个子项」，从上级看是「这张不再挂在它下面」
          const fromChild = l.from_id === t.id;
          cancel = '<button type="button" class="rel-x" data-parent-del="' + esc(l.id) + '"'
            + ' title="' + (fromChild ? '解除这个子项' : '不再挂在它下面') + '">✕</button>';
        }
      }
      rows.push('<div class="rel-row" role="button" tabindex="0" data-goto="' + esc(other.id) + '">'
        + '<span>' + esc(other.title || other.id) + '</span>'
        + '<span class="sub">' + esc(STATUS_LABEL[other.status] || other.status || '') + '</span>'
        + cancel + '</div>');
    }
  };
  group(asFrom.filter(l => l.kind === 'merge_parent'), '合并来源');
  group(asFrom.filter(l => l.kind === 'split_of'), '拆出去的');
  // 两种边的方向约定一样（from = 主语，to = 宾语），但「宾语」是什么不同：
  //   depends_on: from 等 → to 是前置，所以 asFrom 读作「等这些做完」
  //   parent:     from 子 → to 是父，所以 asFrom 读作「上级」、asTo 读作「子项」
  // 两处标签别写反 —— 写反了会把「我的上级」显示成「我的子项」。
  group(asFrom.filter(l => l.kind === 'parent'), '上级');
  group(asFrom.filter(l => l.kind === 'depends_on'), '等这些做完');
  group(asTo.filter(l => l.kind === 'merge_parent'), '被合并进');
  group(asTo.filter(l => l.kind === 'split_of'), '来自拆分');
  group(asTo.filter(l => l.kind === 'parent'), '子项');
  group(asTo.filter(l => l.kind === 'depends_on'), '挡住谁');

  // 前置断了（被删除 / 被合并）：关系区顶部挂一条警告，用户点了才清。
  const warn = t.link_warn
    ? '<div class="rel-warn"><span>' + esc(t.link_warn) + '</span>'
      + '<button type="button" class="mini-btn" data-warn-clear="1">知道了</button></div>'
    : '';

  // 四个动作。被合并的卡只读：不给任何改动入口（撤销在头部单独给，
  // 因为撤销合并是对「新卡」的操作，不是对旧卡）。
  const acts = t.merged_into ? '' :
    '<div class="rel-act">'
    + '<button type="button" class="mini-btn" data-merge="1" title="把这张卡和别的卡合并成一张新卡">合并到别的卡</button>'
    + '<button type="button" class="mini-btn" data-split="1" title="把这张卡拆成几条（原卡会标成已完成）">拆成几条</button>'
    + '<button type="button" class="mini-btn" data-add-dep="1" title="加一条前置：它做完这张才能开工">加前置</button>'
    + '<button type="button" class="mini-btn" data-set-parent="1" title="把这张卡挂到另一张卡下面">挂到父卡下</button>'
    + '</div>';

  const body = empty
    ? '<span class="rel-empty">还没有关系和这张卡关联。'
      + (t.merged_into ? '' : '可以把它和别的卡合并、拆成几条，或者给它加前置。') + '</span>'
    : '<div class="rel-list">' + rows.join('') + '</div>';

  return {
    key: 'rel',
    // 依赖也计入条数，否则「关系 2」点开看到四行会让人以为哪里错了
    title: empty ? '关系' : '关系 ' + (asFrom.length + asTo.length),
    body: warn + body + acts
  };
}

/* 「还缺这些」：只有待澄清、且初判真的说了缺什么时才出现。
   它跟原始描述分开放 —— 一个是用户抄进来的原话，一个是模型给的疑问，
   混在一个 section 里会让人以为那些疑问也是自己写的。 */
function gapsSection(t){
  if (t.dev_ready !== false || !(t.dev_gaps || []).length) return null;
  return {
    key: 'gaps',
    title: '还缺这些',
    body: '<ul class="dr-gaps">'
      + t.dev_gaps.map(g => '<li>' + esc(g) + '</li>').join('')
      + '</ul>'
  };
}

/* 查证授权由项目决定，卡片可以覆盖分类给出的自动查证默认值。 */
/* 自动查证覆盖：从主视线移进「··· → 自动送审设置」同级的高级菜单。 */
function autoVerifyBlock(t){
  const project = projectForTask(t);
  const devLike = ['开发', '运维'].includes(String(t.category || '').trim());
  const canVerify = !!(project && project.verify_enabled && (project.verify_dirs || []).length);
  return '<div class="auto-review">'
    + '<label>自动查证覆盖 <select class="sel-native" data-sel="field" data-verify-auto>'
    + '<option value=""' + (t.verify_auto == null ? ' selected' : '') + '>按分类（' + (devLike ? '开启' : '关闭') + '）</option>'
    + '<option value="on"' + (t.verify_auto === true ? ' selected' : '') + '>开启</option>'
    + '<option value="off"' + (t.verify_auto === false ? ' selected' : '') + '>关闭</option>'
    + '</select></label>'
    + '<div class="ver-status">' + (canVerify
      ? '默认按任务分类决定是否自动查证；这里可以只对这张卡覆盖。'
      : '项目还没开启只读查证授权，自动查证不会运行。') + '</div></div>';
}

function verificationSection(t){
  const v = t.verification || null;
  const project = projectForTask(t);
  const devLike = ['开发', '运维'].includes(String(t.category || '').trim());
  const hasDirs = !!((project && project.dirs || []).some(d => d.path));
  const canVerify = !!(!t.merged_into && !t.archived_at && project && project.verify_enabled
    && (project.verify_dirs || []).length);
  if (!v && !devLike && !canVerify && !hasDirs && t.verify_auto == null) return null;
  if (!v && !canVerify) {
    // 老项目默认没开查证：不让用户去设置里绕一圈，这里直接给一键开启。
    const enable = hasDirs && !t.merged_into && !t.archived_at
      ? '<div class="rel-act"><button type="button" class="mini-btn primary" data-verify-enable="1">开启本项目只读查证并查库</button></div>'
      : '';
    return {
      key: 'verify',
      title: '仓库查证',
      body: '<div class="ver-status">这个项目还没有开启查证授权。'
        + (hasDirs ? '点下面的按钮，授权范围就是项目现有源目录。'
          : '先到「设置 → 编辑项目」给项目配一个源目录。') + '</div>' + enable
    };
  }

  const btn = '<button class="mini-btn" data-verify="1">' + (v ? '重新查证' : '查仓库') + '</button>';
  if (!v) {
    return {
      key: 'verify',
      title: '仓库查证',
      action: btn,
      body: '<div class="ver-status">还没有查证。会把项目目录做成只读快照，'
        + '在独立会话里查事实、建议和仍需你确认的问题。</div>'
    };
  }

  const f = v.findings || {};
  const parts = [];
  if (v.state === 'pending' || v.state === 'running') {
    parts.push('<div class="ver-status"><b>查证中…</b> 只读分析会话正在读项目仓库，'
      + '不会修改文件，也不会执行项目脚本。</div>');
  } else if (v.state === 'failed') {
    parts.push('<div class="ver-status"><b>查证失败</b>，原需求和缺口都保留。</div>');
    if (v.error) parts.push('<div class="ver-err">' + esc(v.error) + '</div>');
  } else {
    if (t.verification_current === false) {
      parts.push('<div class="ver-err">这份结果已经被新的需求、工作区或授权版本取代，'
        + '不能作为当前依据；请重新查证。</div>');
    }
    if (f.facts?.length) {
      parts.push('<div class="ver-group"><div class="ver-h">仓库已回答</div><ul class="ver-list">'
        + f.facts.map(x => '<li>' + esc(x.claim)
          + (x.path ? '<span class="ver-src">' + esc(x.path + (x.line ? ':' + x.line : '')) + '</span>' : '')
          + (x.quote ? '<span class="ver-quote">' + esc(x.quote) + '</span>' : '')
          + '</li>').join('')
        + '</ul></div>');
    }
    if (f.suggestions?.length) {
      parts.push('<div class="ver-group"><div class="ver-h">建议方案（未确认）</div><ul class="ver-list">'
        + f.suggestions.map(x => '<li>' + esc(x.text)
          + (x.basis ? '<span class="ver-quote">' + esc(x.basis) + '</span>' : '')
          + '</li>').join('')
        + '</ul></div>');
    }
    if (f.questions?.length) {
      parts.push('<div class="ver-group"><div class="ver-h">仍需确认</div>'
        + f.questions.map((x, i) => '<div class="ver-q">· ' + esc(x.question)
          + (x.options?.length ? x.options.map(o => '<div class="ver-opt">' + esc(o) + '</div>').join('') : '')
          + (x.impact ? '<div class="ver-opt">影响：' + esc(x.impact) + '</div>' : '')
          + (t.merged_into ? '' : '<button class="mini-btn" data-decision-question="' + i + '">建决策</button>')
          + '</div>').join('')
        + '</div>');
    }
    if (f.unverified?.length) {
      parts.push('<div class="ver-group"><div class="ver-h">运行环境未核实</div><ul class="ver-list">'
        + f.unverified.map(x => '<li>' + esc(x) + '</li>').join('')
        + '</ul></div>');
    }
    if (!parts.length) {
      parts.push('<div class="ver-status">查证完成，但没有解析出可展示的结论。'
        + '原始回答已保留，可重新查证。</div>');
    }
    if (v.state === 'partial') {
      parts.push('<div class="ver-err">模型返回的结构不完整，以上是能解析的部分。</div>');
    }
    if (f.questions?.length && t.verify_blocked && !t.merged_into) {
      parts.push('<div class="ver-decision">'
        + '<div class="ver-h">这些业务取舍未决，会阻塞开工</div>'
        + '<div class="ver-opt">确认可开工会记录你的决定；转为待澄清会回到「待澄清」。</div>'
        + '<div class="rel-act">'
        + '<button type="button" class="mini-btn" data-verify-decision="proceed">确认可开工</button>'
        + '<button type="button" class="mini-btn" data-verify-decision="blocked">转为待澄清</button>'
        + '<button type="button" class="mini-btn" data-verify-decision="skip">本次跳过（留依据）</button>'
        + '</div></div>');
    }
  }

  if (v.session_id) {
    parts.push('<div class="ver-foot">来源会话：' + esc(v.session_id)
      + (v.finished_at ? ' · ' + esc(ago(v.finished_at)) : '') + '</div>');
  }
  // 查证中不给「重新查证」，否则同一版本会被用户手动叠出第二条。
  const action = ['pending', 'running'].includes(v.state) || !canVerify ? '' : btn;
  return { key: 'verify', title: '仓库查证', action, body: parts.join('') };
}

/* 1B-1：当前共识。版本只追加，保存时带 expectedVersion 做 CAS。 */
function contextSection(t){
  const c = drEvidence.context;
  const v = c ? c.version : 0;
  return {
    key: 'context',
    title: '当前共识' + (c ? ' v' + v : ''),
    action: '<button class="mini-btn" data-context-save="1">保存共识</button>',
    body: '<div class="ctx-wrap">'
      + '<textarea class="ctx-body" rows="6" placeholder="目标、已确认约束、当前进展、还差什么…">'
      + esc(c?.body || '') + '</textarea>'
      + '<div class="ctx-hint">' + (c
        ? '版本 v' + v + ' · ' + esc(c.source || 'manual') + ' · ' + esc(ago(c.created_at))
        : '还没有共识版本；保存后成为 v1，旧版本不会被改写。')
      + '</div></div>'
  };
}

function artifactsSection(t){
  const list = drEvidence.artifacts || [];
  if (!list.length) return null;
  const rows = list.map(a => {
    const src = a.source_kind + (a.source_id ? ' · ' + String(a.source_id).slice(0, 18) : '');
    const testMeta = a.kind === 'test' && a.meta
      ? ' · ' + (a.meta.test_origin === 'cabinet' ? 'Cabinet 执行' : '人工登记')
        + ' · ' + esc(a.meta.command || '') + ' · exit ' + esc(String(a.meta.exitCode))
      : '';
    return '<div class="art-row">'
      + '<a href="/api/artifacts/' + encodeURIComponent(a.id) + '" target="_blank" rel="noopener">'
      + esc(a.kind) + '</a>'
      + '<span class="art-meta">' + esc(a.path) + ' · ' + esc(src) + ' · '
      + esc(a.sha256.slice(0, 10)) + ' · ' + esc(humanSize(a.bytes)) + ' · '
      + esc(a.check_state) + testMeta
      + (a.check_note ? ' · ' + esc(a.check_note) : '')
      + (a.meta?.unattributed_paths?.length ? ' · 归属待确认：' + esc(a.meta.unattributed_paths.slice(0, 8).join('、'))
        + (a.meta.unattributed_paths.length > 8 ? ' 等 ' + a.meta.unattributed_paths.length + ' 项' : '') : '')
      + '</span></div>';
  }).join('');
  return { key: 'artifacts', title: '证据 ' + list.length, body: '<div class="art-list">' + rows + '</div>' };
}

/* 1B-2：角色材料预览。只生成和保存预览，不负责发送。 */
function materialsSection(t){
  const role = (drMaterial && drMaterial.role) || 'dev';
  const roles = ['plan', 'dev', 'review', 'test'];
  const opts = roles.map(r => '<option value="' + r + '"' + (r === role ? ' selected' : '') + '>'
    + '<span>' + esc(AGENT_ROLE_LABEL[r] || r) + '</span></option>').join('');
  const action = '<button class="mini-btn" data-material-preview="1">生成预览</button>';
  if (!drMaterial) {
    return {
      key: 'materials', title: '角色材料预览', action,
      body: '<div class="mat-wrap"><label class="mat-role-row"><span>接收角色</span>'
        + '<select class="mat-role sel-native" data-sel="field">' + opts + '</select></label>'
        + '<div class="ver-status">按角色汇总目标、共识、查证与证据材料；仅生成预览，不会发送给 Agent。</div></div>'
    };
  }
  return {
    key: 'materials', title: '角色材料预览 · ' + (AGENT_ROLE_LABEL[drMaterial.role] || drMaterial.role),
    action,
    body: '<div class="mat-wrap"><label class="mat-role-row"><span>接收角色</span>'
      + '<select class="mat-role sel-native" data-sel="field">' + opts + '</select></label>'
      + '<div class="mat-meta">hash ' + esc(drMaterial.hash) + ' · ' + esc(ago(drMaterial.created_at)) + '</div>'
      + '<div class="md mat-body">' + mdToHtml(drMaterial.body) + '</div>'
      + (() => {
        const targets = (drSessions.sessions || []).filter(s => s.role === drMaterial.role);
        if (!targets.length) {
          return '<div class="hint">还没有 ' + esc(drMaterial.role)
            + ' Session。请在「会话」中新建同角色会话。</div>';
        }
        const stale = drMaterialStale && drMaterialStale.previewId === drMaterial.id;
        return '<div class="mat-handoff">'
          + (stale
            ? '<div class="dec-inbox-status" role="alert"><span>'
              + esc(drMaterialStale.message || '材料依据已变化，当前预览已过期，请先刷新预览确认变更后再发送')
              + '</span><button type="button" class="mini-btn primary" data-material-refresh="1">刷新最新预览</button></div>'
            : '')
          + '<label class="mat-role-row"><span>交给</span>'
          + '<select class="handoff-target sel-native" data-sel="field">'
          + targets.map(s => '<option value="' + esc(s.id) + '">'
            + esc((s.agent === 'codex' ? 'Codex' : 'OpenCode') + ' · ' + (s.model || '默认模型'))
            + '</option>').join('')
          + '</select></label><button class="mini-btn" data-handoff-send="1">发送固定材料</button></div>';
      })()
      + '</div>'
  };
}

function timelineSection(limit = 30){
  if (!drTimeline.length) return null;
  const rows = drTimeline.slice(0, limit).map(it =>
    '<div class="tl-row"><span class="tl-time">' + esc(ago(it.at)) + '</span>'
    + (limit > 3 ? '<span class="tl-kind">' + esc(it.kind) + '</span>' : '')
    + '<span class="tl-title">' + esc(it.title) + '</span>'
    + (limit > 3 && it.detail ? '<span class="tl-detail">' + esc(it.detail) + '</span>' : '')
    + '</div>').join('');
  return { key: 'timeline', title: '协作动态 ' + drTimeline.length, body: '<div class="tl-list">' + rows + '</div>' };
}

