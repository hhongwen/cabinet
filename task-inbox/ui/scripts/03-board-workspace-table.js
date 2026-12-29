/* ---------------- 看板与工作台 ---------------- */
function matches(t){
  if (navView === 'board' && navFilter !== 'all' && t.status !== navFilter) return false;
  if (filters.priority && t.priority !== filters.priority) return false;
  if (filters.category && t.category !== filters.category) return false;
  if (filters.q) {
    const q = String(filters.q).trim().toLowerCase();
    if (q && ![t.no, t.id, t.title, t.project, t.assignee, t.brief, t.payload?.text].filter(Boolean).join('\n').toLowerCase().includes(q)) return false;
  }
  return true;
}

function visibleTasks(){
  const list = (store.tasks || []).filter(t => inView(t) && matches(t));
  if (navView === 'archived') {
    list.sort((a, b) => String(b.done_at || b.archived_at || '').localeCompare(String(a.done_at || a.archived_at || '')));
  }
  return list;
}

function singleColumn(){
  if (navView === 'clarify') return { key: 'clarify', label: '待澄清', color: 'var(--draft-ink)' };
  if (navView === 'archived') return { key: 'archived', label: '归档', color: 'var(--text-3)' };
  if (isInbox(navProject)) return { key: 'inbox', label: '未分配', color: 'var(--neutral-ink)' };
  return null;
}

const LS_FOLD = 'ti.fold';
let folded = new Set();
try { folded = new Set(JSON.parse(localStorage.getItem(LS_FOLD) || '[]')); } catch { folded = new Set(); }
const childrenCache = {};

function saveFold(){ try { localStorage.setItem(LS_FOLD, JSON.stringify([...folded])); } catch {} }
function toggleFold(id){ folded.has(id) ? folded.delete(id) : folded.add(id); saveFold(); render(); }

async function loadChildren(){
  const parents = (store.tasks || []).filter(t => t.has_children);
  await Promise.all(parents.map(async p => {
    if (childrenCache[p.id]) return;
    try { childrenCache[p.id] = (await api('GET', '/api/tasks/' + enc(p.id) + '/children')).children || []; }
    catch { childrenCache[p.id] = []; }
  }));
  for (const k of Object.keys(childrenCache)) if (!parents.some(p => p.id === k)) delete childrenCache[k];
}

const FLOW_STAGE = { classifying:'正在初判', verifying:'查证仓库中', planning:'正在出方案',
  plan_reviewing:'方案审阅中', developing:'开发中', testing:'自动测试中', reviewing:'代码审阅中', blocked:'接力等待处理' };

function cardFlow(t){
  if (t.status === 'done' || t.archived_at || t.merged_into) return '';
  let label = '', tone = '';
  const live = t.live_state;
  if (live) {
    const count = live.files?.length || 0;
    label = (FLOW_STAGE[live.stage] || live.text) + (live.stage === 'developing' && count ? ' · 已改 ' + count + ' 个文件' : '');
    tone = live.stage === 'blocked' ? 'attention' : 'running';
  } else if (['pending', 'running'].includes(t.verification_state)) {
    label = FLOW_STAGE.verifying; tone = 'running';
  } else {
    tone = 'attention';
    if (t.delivery_state === 'test_failed') { label = '测试未通过 · 待修复'; tone = 'failed'; }
    else if (t.delivery_state === 'blocked') { label = '接力受阻 · 待核对'; tone = 'failed'; }
    else if (t.delivery_state === 'changes_requested') { label = '审阅有建议 (' + t.delivery_issue_count + ')'; tone = 'review'; }
    else if (t.delivery_state === 'ready') { label = t.delivery_verified ? '测试与审阅已过 · 待签字' : '交付待签字'; tone = 'ready'; }
    else if (t.dev_ready === false || t.verify_blocked) {
      const count = t.clarification_count || t.dev_gaps?.length || 0;
      label = '待点选澄清' + (count ? ' (' + count + ')' : '');
    } else if (t.open_decision_count) label = '待决定 (' + t.open_decision_count + ')';
    else if (t.review_status === 'waiting_decision') label = '待确认审理';
  }
  return label ? `<div class="card-flow${tone === 'running' ? '' : ' attention'}" data-tone="${tone}" title="${esc(live?.text || label)}">${esc(label)}</div>` : '';
}

function cardHTML(t){
  const isDraft = t.dev_ready === false, isArch = !!t.archived_at;
  const meta = [`<span class="tag pri" style="color:${PRI_INK[t.priority] || 'var(--text-3)'};background:${PRI_SOFT[t.priority] || 'var(--p3-soft)'}">${PRI_LABEL[t.priority] || '普通'}</span>`];
  if (t.category) meta.push(`<span class="tag cat">${esc(t.category)}</span>`);
  if (t.project && !isInbox(t.project)) meta.push(`<span class="tag">${esc(t.project)}</span>`);
  if (t.kind && t.kind !== 'text') meta.push(`<span class="kind">${KIND_LABEL[t.kind] || ''}</span>`);
  if (isDraft) meta.push('<span class="tag draft">待澄清</span>');
  meta.push(...relBadgesHTML(t));
  const nAgent = Number(t.agent_session_count || 0);
  if (nAgent > 0) {
    const st = t.agent_status || 'idle';
    const label = st === 'busy' ? 'Agent 运行中' : st === 'unknown' ? 'Agent 待核对' : 'Agent ' + nAgent;
    meta.push(`<span class="tag agent ${esc(st)}" title="这张卡挂着外部 Agent 会话">${esc(label)}</span>`);
  }
  const shots = t.payload?.images?.length
    ? '<div class="shots">' + t.payload.images.slice(0, 4).map(src => `<img src="${esc(imgUrl(src))}" alt="" loading="lazy">`).join('') + '</div>' : '';
  const fileCount = t.payload?.files?.length || 0;
  const fileRow = fileCount ? `<div class="files">📎 ${fileCount} 个附件</div>` : '';
  const cls = t.classify_state === 'pending' ? '<span class="tag pending">判断中…</span>'
    : t.classify_state === 'failed' ? `<span class="tag failed" title="${esc(t.classify_reason || '')}">未判断</span>` : '';
  let projBadge = '';
  if (!isDraft && !isArch) {
    if (t.needs_project) projBadge = `<span class="badge-need" data-assign="${t.id}">选项目</span>`;
    else if (isInbox(t.project)) projBadge = `<span class="badge-default" data-assign="${t.id}" title="它还在未分配筐里，点一下归到真项目">默认</span>`;
  }
  const act = isArch ? `<div class="card-foot"><button type="button" class="card-act" data-unarchive="${esc(t.id)}" title="取回：回到已完成列">取回</button></div>` : '';
  const gap = isDraft && t.dev_gaps?.length
    ? `<div class="card-gap" title="${esc(t.dev_gaps.join('；'))}">还缺：${esc(t.dev_gaps[0])}${t.dev_gaps.length > 1 ? ' …' : ''}</div>` : '';
  const warnLine = t.link_warn ? `<div class="card-warn" title="${esc(t.link_warn)}">${esc(t.link_warn.split('\n')[0])}</div>` : '';
  const klass = ['card', t.status === 'done' && 'done', isArch && 'archived', t.merged_into && 'merged'].filter(Boolean).join(' ');
  const kids = t.has_children ? (childrenCache[t.id] || []) : [], sub = t.subtree || { total: 0, done: 0 }, foldOpen = !folded.has(t.id);
  const foldHead = t.has_children
    ? `<div class="card-kids-h" role="button" tabindex="0" data-fold="${esc(t.id)}" title="展开/收起子项"><span class="card-fold">${foldOpen ? '▾' : '▸'}</span><span>子项 ${sub.done}/${sub.total}</span></div>` : '';
  const foldBody = t.has_children && foldOpen
    ? '<div class="card-kids">' + (kids.length
      ? kids.slice(0, 6).map(k => `<div class="card-kid" role="button" tabindex="0" data-goto="${esc(k.id)}"><span>${esc(k.title)}</span><span class="sub">${esc(STATUS_LABEL[k.status] || '')}</span></div>`).join('')
        + (kids.length > 6 ? `<div class="card-kid-more">还有 ${kids.length - 6} 条</div>` : '')
      : '<div class="card-kid-more">子项在别的视图里，点箭头展开看</div>') + '</div>' : '';

  return `<div class="${klass}" draggable="${!(isArch || t.merged_into)}" data-id="${esc(t.id)}" tabindex="0" style="--bar:${PRI_COLOR[t.priority] || 'var(--p3)'}">`
    + `<div class="card-heading">${t.no ? `<span class="task-no">${esc(t.no)}</span>` : ''}<div class="t">${esc(t.title)}</div></div>`
    + `${gap}${warnLine}<div class="meta">${meta.join('')}${projBadge}${cls}<span class="time">${ago(t.created_at)}</span></div>`
    + `${foldHead}${foldBody}${shots}${fileRow}${act}${cardFlow(t)}</div>`;
}

const LAST_VISIT = 'ti.workspace.leftAt';
let awaySince = Number(localStorage.getItem(LAST_VISIT)) || 0;
function rememberDeparture(){ try { localStorage.setItem(LAST_VISIT, String(Date.now())); } catch {} }
window.addEventListener('pagehide', rememberDeparture);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) rememberDeparture();
  else awaySince = Number(localStorage.getItem(LAST_VISIT)) || 0;
});

const workspaceLimits = new Map();
let workspaceOffline = false;

function workspaceRows(tasks, inbox){
  const groups = { attention:[], ready:[], doing:[], todo:[], done:[] };
  const decisions = new Map(), reviews = new Map();
  for (const d of inbox.items) {
    const prev = decisions.get(d.task_id);
    if (!prev || (prev.status !== 'pending' && d.status === 'pending')) decisions.set(d.task_id, d);
  }
  for (const r of inbox.reviews) if (!reviews.has(r.task_id)) reviews.set(r.task_id, r);
  const projects = new Map(store.projects.map(p => [p.id, p]));
  for (const t of tasks) {
    const d = decisions.get(t.id), r = reviews.get(t.id);
    const add = (group, label, action = '', detail = '', section = '', record = '') => groups[group].push({ t, label, action, detail, section, record });
    if (t.status === 'done') add('done', ago(t.done_at || t.updated_at));
    else if (d) add('attention', DECISION_LABEL[d.status] || '待决定', '查看决定', d.question, 'decisions', d.id);
    else if (r && !r.usage?.autopilot) add('attention', REVIEW_LABEL[r.status] || '待审理', '查看审理', r.acceptance, 'review', r.id);
    else if (t.open_decision_count || (!t.delivery_state && ['waiting_decision','blocked','paused'].includes(t.review_status))) add('attention', '待确认', '查看详情');
    else if (t.runtime_state === 'paused' || t.runtime_state === 'taken_over') add('attention', t.runtime_state === 'paused' ? '已暂停' : '人工接管中', '查看详情', t.runtime_note);
    else if (t.live_state?.stage === 'blocked' || t.delivery_state === 'blocked') add('attention', '接力受阻', '核对进展', t.live_state?.text);
    else if (t.live_state || t.agent_status === 'busy' || ['pending','running'].includes(t.verification_state))
      add('doing', FLOW_STAGE[t.live_state?.stage] || t.live_state?.text || (t.agent_status === 'busy' ? 'Agent 运行中' : '正在查证'));
    else if (t.delivery_state === 'ready') add('ready', t.delivery_verified ? '测试与审阅通过' : '交付待验收', '查看成果');
    else if (t.delivery_state === 'test_failed') add('attention', '测试未通过', '查看日志');
    else if (t.delivery_state === 'changes_requested') add('attention', '审阅有修改建议', '查看意见');
    else if (['unknown','unavailable'].includes(t.agent_status) || t.verification_state === 'failed' || t.classify_state === 'failed')
      add('attention', ['unknown','unavailable'].includes(t.agent_status) ? '会话待核对' : t.verification_state === 'failed' ? '查证失败' : '自动分类失败', '核对任务');
    else if (t.pending_plan && !t.delivery_state && t.runtime_state === 'active')
      add('attention', t.verify_blocked ? '方案待确认 · 查证有疑问' : '方案待确认', '查看方案');
    else if (t.verify_blocked || !t.dev_ready) add('attention', t.verify_blocked ? '查证待确认' : '需求待澄清', '查看问题', t.dev_gaps?.[0]);
    else if (t.link_warn || t.blocked) add('attention', '前置依赖', '查看依赖', t.link_warn || '等待前置任务完成');
    else if (t.needs_project) add('attention', '未分配', '查看任务');
    else if (t.status === 'doing') add('doing', '进行中');
    else {
      const p = projects.get(t.project_id);
      if (p?.dirs?.length && !p.verify_enabled && !t.agent_session_count && t.verify_auto !== false && t.category === '开发')
        add('attention', '可选授权', '查看范围', '是否允许只读查证项目目录？');
      else add('todo', '尚未开始');
    }
  }
  const recent = (a, b) => Date.parse(b.t.updated_at) - Date.parse(a.t.updated_at);
  for (const [key, rows] of Object.entries(groups)) {
    if (key === 'done') rows.sort((a, b) => Date.parse(b.t.done_at || b.t.updated_at) - Date.parse(a.t.done_at || a.t.updated_at));
    else rows.sort((a, b) => String(a.t.priority).localeCompare(String(b.t.priority)) || recent(a, b));
  }
  return groups;
}

function workspaceGroup(key, title, rows, empty = ''){
  if (!rows.length && !empty) return '';
  const limit = workspaceLimits.get(key) || (key === 'attention' ? 6 : 4);
  const list = rows.slice(0, limit).map(({ t, label, action, detail, section, record }) => {
    const meta = [t.no, isInbox(t.project) ? '未分配' : t.project, detail && t.title, label].filter(Boolean).join(' · ');
    return `<button type="button" class="ws-row" data-id="${esc(t.id)}" data-section="${esc(section)}" data-record="${esc(record)}"><span class="ws-copy"><strong>${esc(detail || t.title)}</strong><small>${esc(meta)}</small></span>${action ? `<span class="ws-action">${esc(action)} →</span>` : ''}</button>`;
  }).join('');
  const more = rows.length > limit ? `<button type="button" class="mini-btn ws-more" data-more="${key}">再看 ${Math.min(20, rows.length - limit)} 件</button>` : '';
  return `<section class="ws-group" data-group="${key}"><h2>${title} <span class="ws-number">${rows.length}</span></h2><div class="ws-list">${list || `<p class="ws-clear">${esc(empty)}</p>`}</div>${more}</section>`;
}

let lastWorkspaceHTML;
function renderWorkspace(){
  const host = $('#workspace'), inbox = decisionInboxState;
  const warning = workspaceOffline ? '任务同步失败，当前显示上次结果' : inbox.error ? '部分待办未能同步，结果可能已过期' : '';
  $('#signalText').textContent = warning ? '同步异常' : !inbox.loaded ? '正在同步'
    : 'Agent 执行中 · ' + store.tasks.filter(t => t.agent_status === 'busy' && !t.archived_at && !t.merged_into).length;
  if (navView !== 'home') { if (host.firstChild) host.replaceChildren(); lastWorkspaceHTML = ''; return; }
  const tasks = store.tasks.filter(t => !t.archived_at && !t.merged_into);
  let html = warning ? `<div role="alert" class="ws-alert">${warning}<button type="button" class="mini-btn" data-retry>重试</button></div>` : '';
  if (!tasks.length) {
    html += '<div class="ws-first"><svg viewBox="0 0 88 72" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">'
      + '<path d="M14 31V12h25l6 6h29v13M20 32V24h48v8M6 37h76l-5 25H11z" stroke-linejoin="round"/><path stroke="var(--orange)" stroke-width="4" d="M35 48h18"/></svg>'
      + '<h1>想交给 Cabinet 什么事？</h1><p>写下目标和验收要求，也可以粘贴截图或拖入文件。<br>存下后，打开任务选择项目和执行方式。</p>'
      + '<button type="button" class="mini-btn primary" data-compose>记录第一件事</button></div>';
  } else {
    const g = workspaceRows(tasks, inbox), n = g.attention.length + g.ready.length;
    const summary = awaySince && Date.now() - awaySince >= 60000
      ? `离开期间，${g.done.filter(x => Date.parse(x.t.done_at) > awaySince).length} 件完成，${tasks.filter(t => t.status !== 'done' && Date.parse(t.updated_at) > awaySince).length} 件未完成任务有更新`
      : `${g.doing.length} 件进行中 · ${g.todo.length} 件未开始 · ${g.done.length} 件已完成`;
    html += `<div class="ws-heading"><div><h1>${warning || !inbox.loaded ? '工作概览' : n ? `有 ${n} 件事等你处理` : '暂无需要你处理的事'}</h1><p>${summary}</p></div><button type="button" class="mini-btn primary" data-compose>＋ 记录任务</button></div>`
      + '<div class="ws-grid"><div>'
      + workspaceGroup('attention', '待我处理', g.attention, g.ready.length ? '' : warning || !inbox.loaded ? '待办信息尚未同步完整' : '目前没有待决定、澄清或异常事项。')
      + workspaceGroup('ready', '等待验收', g.ready) + workspaceGroup('todo', '未开始', g.todo)
      + '</div><div class="ws-side">' + workspaceGroup('doing', '正在推进', g.doing) + workspaceGroup('done', '最近完成', g.done) + '</div></div>';
  }
  if (lastWorkspaceHTML === html) return;
  const focused = host.contains(document.activeElement) ? document.activeElement.dataset : null;
  host.innerHTML = '<div class="ws-inner">' + html + '</div>';
  lastWorkspaceHTML = html;
  if (focused) Array.from(host.querySelectorAll('button')).find(b => focused.id ? b.dataset.id === focused.id
    : focused.more ? b.dataset.more === focused.more : b.hasAttribute('data-compose'))?.focus({ preventScroll: true });
}

$('#workspace').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.id) drOpen(b.dataset.id, { section: b.dataset.section, record: b.dataset.record, opener: b });
  if (b.hasAttribute('data-compose')) setCollapsed(false);
  if (b.hasAttribute('data-retry')) syncAfterDecision();
  if (b.dataset.more) {
    const key = b.dataset.more, firstNew = b.closest('section').querySelectorAll('.ws-row').length;
    workspaceLimits.set(key, (workspaceLimits.get(key) || (key === 'attention' ? 6 : 4)) + 20);
    renderWorkspace();
    $('#workspace [data-group="' + key + '"]')?.querySelectorAll('.ws-row')[firstNew]?.focus({ preventScroll: true });
  }
});

function renderColHTML(col, items){
  return `<section class="col c-${col.key}" data-col="${col.key}"><div class="col-head"><span class="dot" style="background:${col.color}"></span><span class="col-title">${col.label}</span><span class="col-num">${items.length}</span></div><div class="col-body">${items.length ? items.map(cardHTML).join('') : `<div class="empty">${emptyHint()}</div>`}</div></section>`;
}

function render(){
  const home = navView === 'home';
  if (home && $('#board').firstChild) $('#board').replaceChildren();
  $('.board-area').classList.toggle('at-home', home);
  $('#workspace').hidden = !home;
  renderWorkspace();
  if (home) { renderSidebar(); refreshSystemBox(); return; }
  const board = $('#board'), one = singleColumn();
  board.classList.toggle('board--single', !!one);
  board.classList.toggle('board--table', viewMode === 'table');
  board.closest('.board-scroll')?.classList.toggle('has-table', viewMode === 'table');
  if (viewMode === 'table') board.innerHTML = tableHTML();
  else if (one) board.innerHTML = renderColHTML(one, visibleTasks());
  else board.innerHTML = COLS.map(col => renderColHTML(col, store.tasks.filter(t => t.status === col.key && inView(t) && matches(t)))).join('');
  const shown = visibleTasks().length;
  $('#total').textContent = shown ? `${shown} 条` : '';
  bindDrag(); renderSidebar(); refreshSystemBox();
}

function emptyHint(){
  if (navView === 'clarify') return '都澄清完了';
  if (navView === 'archived') return '还没有归档的任务';
  if (isInbox(navProject)) return '筐是空的';
  if (navProject && navFilter !== 'all') return '这个项目里没有这一档';
  return '空';
}

/* ---------------- 表格视图 ---------------- */
const LS_VIEW = 'ti.viewMode';
let viewMode = localStorage.getItem(LS_VIEW) === 'table' ? 'table' : 'board';
let tableSort = { key: 'seq_no', dir: 'asc' };
let tableSortedOnce = false;
const STATUS_ORDER = ['todo', 'doing', 'done'];
const PRI_ORDER = ['p0', 'p1', 'p2', 'p3', 'p4'];

function tableRels(t){
  const out = relBadgesHTML(t);
  return out.length ? '<div class="tbl-rels">' + out.join('') + '</div>' : '<span class="tbl-dim">—</span>';
}

function editCell(t, field, cls){
  const v = t[field], shown = (v === null || v === undefined || v === '') ? '<span class="tbl-dim">—</span>' : esc(v);
  return `<td class="tbl-edit${cls ? ' ' + cls : ''}" data-edit="${field}">${shown}</td>`;
}

const TABLE_COLS = [
  { key:'seq_no', label:'编号', sort: t => t.seq_no ?? null, cell: t => `<td class="tbl-mono tbl-dim">${esc(t.no || '')}</td>` },
  { key:'title', label:'名称', sort: t => t.title || '', cell: (t, r) => `<td><div class="tbl-name" style="--depth:${Number(r.depth || 0)}">${r.children > 0 ? `<span class="tbl-fold" role="button" tabindex="0" data-fold="${esc(t.id)}" title="展开/收起子项">${folded.has(t.id) ? '▸' : '▾'}</span>` : '<span class="tbl-fold" aria-hidden="true"></span>'}<span class="tbl-title">${esc(t.title)}</span></div></td>` },
  { key:'status', label:'状态', sort: t => STATUS_ORDER.indexOf(t.status), cell: t => `<td>${esc(STATUS_LABEL[t.status] || t.status || '')}</td>` },
  { key:'priority', label:'优先级', sort: t => PRI_ORDER.indexOf(t.priority), cell: t => `<td>${esc(PRI_LABEL[t.priority] || '')}</td>` },
  { key:'project', label:'项目', sort: t => isInbox(t.project) ? '未分配' : (t.project || ''), cell: t => `<td>${esc(isInbox(t.project) ? '未分配' : (t.project || ''))}</td>` },
  { key:'owner', label:'负责人', sort: t => t.owner || null, cell: t => editCell(t, 'owner') },
  { key:'estimate_hours', label:'预估工时', sort: t => t.estimate_hours ?? null, cell: t => editCell(t, 'estimate_hours', 'tbl-num tbl-mono') },
  { key:'actual_hours', label:'实际工时', sort: t => t.actual_hours ?? null, cell: t => editCell(t, 'actual_hours', 'tbl-num tbl-mono') },
  { key:'plan_start_at', label:'计划开始', sort: t => t.plan_start_at || null, cell: t => editCell(t, 'plan_start_at', 'tbl-mono') },
  { key:'plan_end_at', label:'计划结束', sort: t => t.plan_end_at || null, cell: t => editCell(t, 'plan_end_at', 'tbl-mono') },
  { key:'rels', label:'关系', sort: null, cell: t => `<td>${tableRels(t)}</td>` }
];

function tableCmp(){
  const col = TABLE_COLS.find(c => c.key === tableSort.key);
  const val = col?.sort || TABLE_COLS[0].sort, dir = tableSort.dir === 'desc' ? -1 : 1;
  const empty = v => v === null || v === undefined || v === '';
  return (a, b) => {
    const va = val(a), vb = val(b);
    if (empty(va)) return empty(vb) ? 0 : 1;
    if (empty(vb)) return -1;
    return (typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), 'zh-CN')) * dir;
  };
}

function tableRows(){
  const all = visibleTasks(), shown = new Set(all.map(t => t.id)), kids = new Map(), roots = [];
  for (const t of all) {
    if (t.parent_id && t.parent_id !== t.id && shown.has(t.parent_id)) {
      (kids.get(t.parent_id) || kids.set(t.parent_id, []).get(t.parent_id)).push(t);
    } else roots.push(t);
  }
  const cmp = tableCmp(), rows = [], seen = new Set();
  const markHidden = list => { for (const t of list) if (!seen.has(t.id)) { seen.add(t.id); markHidden(kids.get(t.id) || []); } };
  const walk = (list, depth) => {
    for (const t of list.slice().sort(cmp)) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const ch = kids.get(t.id) || [];
      rows.push({ t, depth, children: ch.length });
      if (ch.length) folded.has(t.id) ? markHidden(ch) : walk(ch, depth + 1);
    }
  };
  walk(roots, 0);
  if (rows.length < all.length) {
    for (const t of all.filter(x => !seen.has(x.id)).sort(cmp)) { seen.add(t.id); rows.push({ t, depth: 0, children: 0 }); }
  }
  return rows;
}

function tableHTML(){
  const rows = tableRows();
  if (!rows.length) return '<div class="empty">' + emptyHint() + '</div>';
  const head = TABLE_COLS.map(c => {
    if (!c.sort) return `<th class="tbl-th">${esc(c.label)}</th>`;
    const on = tableSortedOnce && tableSort.key === c.key;
    return `<th${on ? ' class="on"' : ''}><button type="button" class="tbl-sort" data-sort="${c.key}" title="按${esc(c.label)}排序">${esc(c.label)}<span class="arw">${on && tableSort.dir === 'desc' ? '▼' : '▲'}</span></button></th>`;
  }).join('');
  const body = rows.map(r => `<tr${r.t.status === 'done' ? ' class="done"' : ''} data-id="${esc(r.t.id)}" tabindex="0">${TABLE_COLS.map(c => c.cell(r.t, r)).join('')}</tr>`).join('');
  return `<div class="tbl-wrap"><table class="tbl"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function tableOpenEdit(td){
  if (td.querySelector('input')) return;
  const tr = td.closest('tr'), field = td.dataset.edit;
  const t = tr && field && (store.tasks || []).find(x => x.id === tr.dataset.id);
  if (!t) return;
  const isDate = field === 'plan_start_at' || field === 'plan_end_at';
  const isNum = field === 'estimate_hours' || field === 'actual_hours';
  const before = t[field] == null ? '' : String(t[field]);
  td.innerHTML = `<input class="tbl-in" type="${isDate ? 'date' : 'text'}"${isNum ? ' inputmode="decimal"' : ''} value="${esc(before)}">`;
  const inp = td.querySelector('input');
  let closed = false;
  inp.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); inp.blur(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closed = true; render(); }
  });
  inp.addEventListener('blur', () => {
    if (closed) return;
    closed = true;
    if (inp.value === before) { render(); return; }
    tableCommit(t.id, field, inp.value);
  });
  inp.focus();
  if (!isDate) try { inp.setSelectionRange(before.length, before.length); } catch {}
}

async function tableCommit(id, field, raw){
  try { await api('PATCH', '/api/tasks/' + enc(id), { [field]: raw }); await refresh(); }
  catch (e) { toast('改不了：' + e.message); render(); }
}

function syncViewSwitch(){ document.querySelectorAll('#viewSwitch [data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === viewMode)); }
function setViewMode(m){
  viewMode = m === 'table' ? 'table' : 'board';
  try { localStorage.setItem(LS_VIEW, viewMode); } catch {}
  syncViewSwitch(); render();
}
$('#viewSwitch')?.addEventListener('click', e => { const b = e.target.closest('[data-view]'); if (b) setViewMode(b.dataset.view); });

(function bindTableScroll(){
  const sc = document.querySelector('.board-scroll');
  if (!sc || bindTableScroll.done) return;
  bindTableScroll.done = true;
  sc.addEventListener('scroll', () => sc.classList.toggle('is-scrolled', sc.scrollTop > 0), { passive: true });
})();

$('#board').addEventListener('click', e => {
  if (viewMode !== 'table') return;
  const sortBtn = e.target.closest('[data-sort]');
  if (sortBtn) {
    const key = sortBtn.dataset.sort;
    tableSort = tableSort.key === key ? { key, dir: tableSort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' };
    tableSortedOnce = true; render(); return;
  }
  const fold = e.target.closest('[data-fold]');
  if (fold) { e.stopPropagation(); toggleFold(fold.dataset.fold); return; }
  if (e.target.closest('[data-rel],[data-blocked],input')) return;
  const td = e.target.closest('td[data-edit]');
  if (td) { e.stopPropagation(); tableOpenEdit(td); return; }
  const tr = e.target.closest('tr[data-id]');
  if (tr) drOpen(tr.dataset.id, { opener: tr });
});
$('#board').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.card[data-id], tr[data-id]')) {
    e.preventDefault(); drOpen(e.target.dataset.id, { opener: e.target });
  }
});

function bindDrag(){
  document.querySelectorAll('.card').forEach(el => {
    if (el.getAttribute('draggable') === 'false') {
      el.addEventListener('click', e => {
        if (!e.target.closest('.shots img,[data-unarchive],[data-rel],[data-blocked]')) drOpen(el.dataset.id, { opener: el });
      });
      return;
    }
    el.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', el.dataset.id); e.dataTransfer.effectAllowed = 'move'; el.style.opacity = '.4'; });
    el.addEventListener('dragend', () => { el.style.opacity = ''; });
    el.addEventListener('click', e => {
      const fold = e.target.closest('[data-fold]');
      if (fold) { toggleFold(fold.dataset.fold); return; }
      const kid = e.target.closest('.card-kids [data-goto]');
      if (kid) { drOpen(kid.dataset.goto, { opener: el }); return; }
      if (!e.target.closest('.shots img,[data-assign],[data-unarchive],[data-rel],[data-blocked]')) drOpen(el.dataset.id, { opener: el });
    });
  });

  if (navView !== 'board' || isInbox(navProject)) return;
  document.querySelectorAll('.col').forEach(col => {
    col.addEventListener('dragover', e => { e.preventDefault(); col.classList.add('drag-over'); });
    col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
    col.addEventListener('drop', async e => {
      e.preventDefault(); col.classList.remove('drag-over');
      const id = e.dataTransfer.getData('text/plain'), status = col.dataset.col;
      if (!id || !status) return;
      const t = store.tasks.find(x => x.id === id);
      if (t?.dev_ready === false) { toast('先去「待澄清」确认可以开工'); return; }
      if (t?.archived_at) return;
      if (t?.has_children) { toast('这张卡有 ' + (t.child_count || 0) + ' 个子项，状态由它们决定'); return; }
      if (t?.blocked && (status === 'doing' || status === 'done')) { toast(await blockedText(t)); return; }
      try {
        if (!await updateTaskStatus('POST', `/api/tasks/${enc(id)}/move`, { status })) return;
        await (status === 'done' ? syncAfterDecision() : refresh());
        toast(status === 'done' ? '完成' : status === 'doing' ? '进行中' : '已挪回未开始');
      } catch (err) { toast('失败：' + err.message); }
    });
  });
}

async function pickDirectory(initial){
  const d = window.cabinet;
  if (d && typeof d.pickDirectory === 'function') return { path: await d.pickDirectory(String(initial || '')) };
  return await api('POST', '/api/pickdir', { initial: initial || '' });
}

async function api(method, url, body, signal){
  const headers = Object.assign(body ? { 'content-type': 'application/json' } : {}, authHeaders());
  const res = await fetch(url, { method, signal, headers: Object.keys(headers).length ? headers : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || ('HTTP ' + res.status)), { code: data.code, status: res.status });
  return data;
}

async function confirmCompletion(id){
  const task = store.tasks.find(t => t.id === id);
  return !task?.open_decision_count || await askConfirm('完成任务并结束待决定事项？',
    '还有 ' + task.open_decision_count + ' 条决定未处理。完成后将取消这些决定并保留记录，重开任务也不会自动续办。', '完成并取消待办');
}

async function updateTaskStatus(method, url, patch){
  if (patch.status === 'done' && !await confirmCompletion(decodeURIComponent(url.split('/')[3]))) return null;
  try { return await api(method, url, patch); }
  catch (e) {
    if (e.code !== 'EREVIEW' || patch.status !== 'done') throw e;
    const form = await askFields({ title: '跳过审理并完成任务', hint: '审理将标记为人工豁免，完成原因会保留在任务中。', fields: [{ name: 'reason', label: '豁免原因', type: 'textarea', rows: 3, required: true }] });
    if (!form?.reason.trim()) return null;
    return await api(method, url, { ...patch, completion_override_note: form.reason.trim() });
  }
}

let refreshSeq = 0, refreshAppliedSeq = 0;
async function refresh(opts){
  const seq = ++refreshSeq, since = opts?.poll ? store.revision : null;
  let next;
  try {
    next = await api('GET', '/api/state?include_archived=1' + (since ? '&since=' + enc(since) : ''));
    if (seq === refreshSeq) workspaceOffline = false;
  } catch (err) {
    if (seq === refreshSeq) { workspaceOffline = true; renderWorkspace(); }
    throw err;
  }
  if (next.unchanged) {
    if (next.build) store.build = next.build;
    if (seq >= refreshAppliedSeq) renderWorkspace();
    await drRefreshFlow();
    return false;
  }
  if (seq < refreshAppliedSeq) return false;
  refreshAppliedSeq = seq;
  store = next;
  syncFilters(); syncFilterUI();
  await loadChildren().catch(() => {});
  if (seq < refreshAppliedSeq) return false;
  render();
  await drRefreshFlow();
  return true;
}

function syncFilters(){
  const fill = (sel, allLabel, items) => {
    const el = $(sel), keep = el.value;
    el.innerHTML = `<option value="">${allLabel}</option>` + items.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
    if (items.includes(keep)) el.value = keep;
  };
  fill('#project', '全部项目', store.projects.map(p => p.name));
  fill('#category', '全部类别', [...new Set(store.tasks.map(t => t.category).filter(Boolean))].sort());
}

/* ---------------- 随手记 ---------------- */
let images = [], files = [], pending = 0, captureSubmitting = false, dockProjectOverride = null;
const SAY_TTL = 6000;

function say(t, cls){
  const el = $('#msg');
  el.textContent = t;
  el.className = 'cap-msg ' + (cls || '');
  clearTimeout(say._t);
  if (!t) return;
  say._t = setTimeout(() => { if (el.textContent === t) { el.textContent = ''; el.className = 'cap-msg'; } }, SAY_TTL);
}

function syncDockProject(){
  const sel = $('#dockProject');
  if (!sel) return;
  const projects = (store.projects || []).filter(p => !p.archived_at && !isInbox(p.name));
  if (dockProjectOverride && !projects.some(p => p.name === dockProjectOverride)) dockProjectOverride = '';
  const target = dockProjectOverride !== null ? dockProjectOverride : (navProject && !isInbox(navProject) ? navProject : '');
  const opts = optsHtml([['', '自动归类'], ...projects.map(p => [p.name, p.name])], target);
  if (sel.innerHTML !== opts) sel.innerHTML = opts;
  sel.value = projects.some(p => p.name === target) ? target : '';
  refreshGo();
}

function captureProject(){
  const name = dockProjectOverride !== null ? dockProjectOverride : navProject;
  return (store.projects || []).find(p => p.name === name && !p.archived_at);
}

function refreshGo(){
  const disabled = (!($('#text').value.trim() || images.length || files.length)) || captureSubmitting;
  $('#go').disabled = disabled;
  $('#fastGo').hidden = !captureProject()?.dirs?.length;
  $('#fastGo').disabled = disabled;
}

const humanSize = n => n < 1024 ? n + 'B' : n < 1048576 ? Math.round(n / 1024) + 'KB' : (n / 1048576).toFixed(1) + 'MB';
const renderThumbs = () => renderThumbList($('#thumbs'), images, files, refreshGo);
const readAsDataUrl = f => new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(f); });

async function uploadFile(f){
  pending++;
  try { return await uploadTo(f, images, files, renderThumbs, e => say('上传失败：' + e.message, 'err')); }
  finally { pending--; }
}

async function submit(fastTrack = false){
  if (captureSubmitting) return;
  const text = $('#text').value.trim();
  if (!text && !images.length && !files.length) return;
  if (pending) { say('还有文件正在上传…', 'err'); return; }
  const project = captureProject();
  if (fastTrack && !project?.dirs?.length) return;
  const fallback = text || (images.length ? '截图' : files[0]?.original || '附件');
  const body = {
    title: fallback.split('\n')[0].slice(0, 120), text: text || null,
    images: images.map(i => i.path), files: files.map(f => f.path), source: 'quick',
    ...(project && !isInbox(project.name) ? { project_id: project.id, project: project.name } : {}),
    ...(fastTrack ? { fastTrack: true } : {})
  };
  captureSubmitting = true; refreshGo();
  try {
    const t = await api('POST', '/api/tasks', body);
    $('#text').value = ''; images = []; files = [];
    renderThumbs(); autoGrow(); refreshGo();
    say(fastTrack ? '已提交直通开发' : '已收下，正在判断…', 'ok');
    $('#text').focus();
    await refresh();
    if (!fastTrack) watchClassify(t.id);
  } catch (err) { say(err.message, 'err'); }
  finally { captureSubmitting = false; refreshGo(); }
}

async function watchClassify(id){
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 700));
    const t = store.tasks.find(x => x.id === id);
    if (!t) { await refresh(); continue; }
    if (t.classify_state && t.classify_state !== 'pending') {
      await refresh();
      const now = store.tasks.find(x => x.id === id);
      if (now) say((PRI_LABEL[now.priority] || '') + ' · ' + (now.category || '未分类'), 'ok');
      return;
    }
  }
}

let drVerifyWatchId = null;
async function watchVerify(id){
  if (drVerifyWatchId === id) return;
  drVerifyWatchId = id;
  try {
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 1500));
      if (drTaskId !== id) return;
      let v = null;
      try { v = (await api('GET', '/api/tasks/' + enc(id))).verification || null; } catch { return; }
      if (!v || !['pending', 'running'].includes(v.state)) { if (drTaskId === id) await drLoad(); return; }
    }
  } finally { if (drVerifyWatchId === id) drVerifyWatchId = null; }
}

/* ---------------- 事件绑定 ---------------- */
initLayout(); buildSels(); selSync(); bindNavViews(); syncViewSwitch(); wireModelCombo(); ensureModelCatalogue();

$('#collapseBtn')?.addEventListener('click', () => setCollapsed(true));
$('#dockStub')?.addEventListener('click', () => setCollapsed(false));
$('#text').addEventListener('input', refreshGo);
$('#text').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
$('#text').addEventListener('paste', async e => {
  const imgs = [...(e.clipboardData?.items || [])].filter(i => i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean);
  const other = [...(e.clipboardData?.files || [])].filter(f => !f.type.startsWith('image/'));
  if (!imgs.length && !other.length) return;
  e.preventDefault();
  for (const f of [...imgs, ...other]) await uploadFile(f);
});
$('#go').addEventListener('click', () => submit());
$('#fastGo').addEventListener('click', () => submit(true));
$('#dockProject')?.addEventListener('change', e => { dockProjectOverride = e.target.value || ''; refreshGo(); });
