/* ---------------- 看板 ---------------- */

/* 视图内部还要过的两道门：状态列（只在 board 有意义）+ 顶部筛选条的优先级 / 类别。
   项目筛选不在这里 —— 它已经由 inView() 按「默认」的收件筐语义处理过了。 */
function matches(t){
  if (navView === 'board' && navFilter !== 'all' && t.status !== navFilter) return false;
  if (filters.priority && t.priority !== filters.priority) return false;
  if (filters.category && t.category !== filters.category) return false;
  if (filters.q) {
    const q = String(filters.q).trim().toLowerCase();
    if (q) {
      const hay = [t.no, t.id, t.title, t.project, t.assignee, t.brief, t.payload?.text].filter(Boolean).join('\n').toLowerCase();
      if (!hay.includes(q)) return false;
    }
  }
  return true;
}

/* 当前视图里该看见的任务。归档视图按 done_at 倒序 —— 那是个"翻旧账"的清单，
   新的在上面才符合直觉。 */
function visibleTasks(){
  const list = (store.tasks || []).filter(t => inView(t) && matches(t));
  if (navView === 'archived') {
    list.sort((a, b) => String(b.done_at || b.archived_at || '')
      .localeCompare(String(a.done_at || a.archived_at || '')));
  }
  return list;
}

/* 单列铺开：待澄清 / 归档 / 未分配筐都不是流水线三列，只是一串任务 */
function singleColumn(){
  if (navView === 'clarify') return { key: 'clarify', label: '待澄清', color: 'var(--draft-ink)' };
  if (navView === 'archived') return { key: 'archived', label: '归档', color: 'var(--text-3)' };
  if (isInbox(navProject)) return { key: 'inbox', label: '未分配', color: 'var(--neutral-ink)' };
  return null;
}

/* 折叠状态：只记「被折叠掉的」id 集合，默认展开。
   存 localStorage 而不是 store —— 它是纯视觉偏好，库里不该有它。
   子项内容另存一份缓存：卡片渲染是同步的，而 /children 要发请求，
   所以由 refresh() 拉一次全量后填空，渲染时只读缓存。 */
const LS_FOLD = 'ti.fold';
let folded = new Set();
try { folded = new Set(JSON.parse(localStorage.getItem(LS_FOLD) || '[]')); } catch { folded = new Set(); }
const childrenCache = {};

function saveFold(){
  try { localStorage.setItem(LS_FOLD, JSON.stringify([...folded])); } catch { /* 隐私模式写不了，忽略 */ }
}

/* 折叠只重画看板，不重新拉数据 —— 它是纯视觉开关。 */
function toggleFold(id){
  if (folded.has(id)) folded.delete(id); else folded.add(id);
  saveFold();
  render();
}

/* 一次性把「有子项的卡」的子项都拉下来。张数很少（多数卡没有子项），
   所以并发几条就够，不做队列。失败就当没有子项 —— 卡片少一行比打不开强。 */
async function loadChildren(){
  const parents = (store.tasks || []).filter(t => t.has_children);
  await Promise.all(parents.map(async (p) => {
    if (childrenCache[p.id]) return;
    try {
      const r = await api('GET', '/api/tasks/' + encodeURIComponent(p.id) + '/children');
      childrenCache[p.id] = r.children || [];
    } catch { childrenCache[p.id] = []; }
  }));
  // 子项的状态变了要重拉：只按「父卡有没有子项」缓存会读到过期状态
  for (const k of Object.keys(childrenCache)) {
    if (!parents.some(p => p.id === k)) delete childrenCache[k];
  }
}

const FLOW_STAGE = { classifying: '正在初判', verifying: '查证仓库中', planning: '正在出方案',
  plan_reviewing: '方案审阅中', developing: '开发中',
  testing: '自动测试中', reviewing: '代码审阅中', blocked: '接力等待处理' };

function cardFlow(t){
  if (t.status === 'done' || t.archived_at || t.merged_into) return '';
  let label = '', tone = '';
  const live = t.live_state;
  if (live) {
    const count = live.files?.length || 0;
    label = FLOW_STAGE[live.stage] || live.text;
    if (live.stage === 'developing' && count) label += ' · 已改 ' + count + ' 个文件';
    tone = live.stage === 'blocked' ? 'attention' : 'running';
  } else if (['pending', 'running'].includes(t.verification_state)) {
    label = FLOW_STAGE.verifying;
    tone = 'running';
  } else {
    tone = 'attention';
    if (t.delivery_state === 'test_failed') { label = '测试未通过 · 待修复'; tone = 'failed'; }
    else if (t.delivery_state === 'blocked') { label = '接力受阻 · 待核对'; tone = 'failed'; }
    else if (t.delivery_state === 'changes_requested') { label = '审阅有建议 (' + t.delivery_issue_count + ')'; tone = 'review'; }
    else if (t.delivery_state === 'ready') {
      label = t.delivery_verified ? '测试与审阅已过 · 待签字' : '交付待签字';
      tone = 'ready';
    }
    else if (t.dev_ready === false || t.verify_blocked) {
      const count = t.clarification_count || t.dev_gaps?.length || 0;
      label = '待点选澄清' + (count ? ' (' + count + ')' : '');
    } else if (t.open_decision_count) label = '待决定 (' + t.open_decision_count + ')';
    else if (t.review_status === 'waiting_decision') label = '待确认审理';
  }
  return label ? '<div class="card-flow' + (tone === 'running' ? '' : ' attention') + '" data-tone="' + tone + '" title="'
    + esc(live?.text || label) + '">' + esc(label) + '</div>' : '';
}

function cardHTML(t){
  const meta = [];
  const isDraft = t.dev_ready === false;
  const isArch = !!t.archived_at;
  meta.push(`<span class="tag pri" style="color:${PRI_INK[t.priority] || 'var(--text-3)'};background:${PRI_SOFT[t.priority] || 'var(--p3-soft)'}">${PRI_LABEL[t.priority] || '普通'}</span>`);
  if (t.category) meta.push(`<span class="tag cat">${esc(t.category)}</span>`);
  if (t.project && !isInbox(t.project)) meta.push(`<span class="tag">${esc(t.project)}</span>`);
  if (t.kind && t.kind !== 'text') meta.push(`<span class="kind">${KIND_LABEL[t.kind] || ''}</span>`);
  // 待澄清：淡紫标签。它表示"卡住了等人"，不是待办也不是完成
  if (isDraft) meta.push('<span class="tag draft">待澄清</span>');
  // 关系徽章：能点，点开是关系浮层（合并来源 / 拆出去的子卡）。
  // 这两个都是「历史事实」，可读不可改 —— 所以是标签而不是按钮。
  const nMerge = Number(t.link_counts?.merge_parent || 0);
  const nSplit = Number(t.link_counts?.split_of || 0);
  if (t.has_merge) meta.push('<span class="tag rel merge" role="button" tabindex="0"'
    + ' data-rel="' + esc(t.id) + '" title="合并自 ' + nMerge + ' 张卡，点开看原始记录">【合】</span>');
  if (t.has_split) meta.push('<span class="tag rel split" role="button" tabindex="0"'
    + ' data-rel="' + esc(t.id) + '" title="拆出 ' + nSplit + ' 条，点开看子卡">【拆】</span>');
  // 依赖徽章：还欠着前置。数字 = 没做完的前置条数，点开看是哪几条。
  // 和【合】【拆】同一套材质（.tag.rel），只换配色 —— 三者都是"关于这张卡的
  // 一条事实"，区别只在事实的种类。
  const nWait = Number(t.waiting_count || 0);
  if (t.blocked && nWait > 0) {
    meta.push('<span class="tag rel dep" role="button" tabindex="0"'
      + ' data-blocked="' + esc(t.id) + '" title="还等 ' + nWait + ' 条前置做完，点开看">【等 ' + nWait + '】</span>');
  }
  // Agent 会话徽标：卡片上只露「在谁手上、什么状态」，不展开会话内容。
  // 0 条不渲染 —— 大多数卡还没挂 Agent，不该每张都多一个空标签。
  const nAgent = Number(t.agent_session_count || 0);
  if (nAgent > 0) {
    const st = t.agent_status || 'idle';
    const label = st === 'busy' ? 'Agent 运行中'
      : st === 'unknown' ? 'Agent 待核对'
      : 'Agent ' + nAgent;
    meta.push('<span class="tag agent ' + esc(st) + '" title="这张卡挂着外部 Agent 会话">'
      + esc(label) + '</span>');
  }
  const shots = (t.payload && t.payload.images && t.payload.images.length)
    ? '<div class="shots">' + t.payload.images.slice(0, 4).map(src => `<img src="${esc(imgUrl(src))}" alt="" loading="lazy">`).join('') + '</div>'
    : '';
  const fileCount = (t.payload && t.payload.files && t.payload.files.length) || 0;
  const fileRow = fileCount
    ? `<div class="files">📎 ${fileCount} 个附件</div>` : '';
  const cls = t.classify_state === 'pending'
    ? '<span class="tag pending">判断中…</span>'
    : t.classify_state === 'failed'
      ? `<span class="tag failed" title="${esc(t.classify_reason||'')}">未判断</span>` : '';
  /* 项目入口：两种状态都要有，位置也必须在同一处。
     - 模型判不出项目（needs_project）→ 橙色「选项目」，是"来处理一下"
     - 明确归到「默认」但没标 needs_project → 灰色「默认」，是"记着它未分配"
     待澄清的卡片不给这个入口：它还没到分项目那一步，给出来会让人以为能跳过澄清。 */
  let projBadge = '';
  if (!isDraft && !isArch) {
    if (t.needs_project) projBadge = '<span class="badge-need" data-assign="' + t.id + '">选项目</span>';
    else if (isInbox(t.project)) projBadge = '<span class="badge-default" data-assign="' + t.id + '" title="它还在未分配筐里，点一下归到真项目">默认</span>';
  }
  // 归档视图里唯一要干的事就是取回。单独一行 —— meta 行是 nowrap+18px 定高，
  // 塞进去会被 overflow 裁掉，正好落在"最该点的按钮点不到"这个坑里
  const act = isArch
    ? '<div class="card-foot"><button type="button" class="card-act" data-unarchive="'
      + esc(t.id) + '" title="取回：回到已完成列">取回</button></div>'
    : '';
  // 待澄清卡片：只露第一条缺什么，其余去抽屉里看。整串塞进卡片会把高度撑爆
  const gap = (isDraft && t.dev_gaps && t.dev_gaps.length)
    ? `<div class="card-gap" title="${esc(t.dev_gaps.join('；'))}">还缺：${esc(t.dev_gaps[0])}${t.dev_gaps.length > 1 ? ' …' : ''}</div>`
    : '';
  // 前置断了的提示：和「还缺：…」同一行位置、同一字号，只是颜色不同。
  // 它是「人得回来看一眼」的东西，只藏在抽屉里等于没有 —— 抽屉要专门点开。
  const warnLine = t.link_warn
    ? `<div class="card-warn" title="${esc(t.link_warn)}">${esc(t.link_warn.split('\n')[0])}</div>`
    : '';
  const klass = ['card', t.status === 'done' ? 'done' : '', isArch ? 'archived' : '',
    t.merged_into ? 'merged' : '']
    .filter(Boolean).join(' ');
  // 归档 / 被合并的卡都不可拖：它们已经出了流水线，要回去得显式操作
  const draggable = (isArch || t.merged_into) ? 'false' : 'true';

  /* 有子项的卡：标题前一个折叠箭头 + 「3/5」进度。
     折叠展开的不是树 —— 看板是三列，父子很可能跨列，缩进树在这里没意义。
     展开的是**就地一张子清单**（最多 6 条），点一条跳过去。 */
  const kids = t.has_children ? (childrenCache[t.id] || []) : [];
  const sub = t.subtree || { total: 0, done: 0 };
  const foldOpen = !folded.has(t.id);
  const foldHead = t.has_children
    ? `<div class="card-kids-h" role="button" tabindex="0" data-fold="${esc(t.id)}" title="展开/收起子项">
         <span class="card-fold">${foldOpen ? '▾' : '▸'}</span>
         <span>子项 ${sub.done}/${sub.total}</span>
       </div>`
    : '';
  const foldBody = (t.has_children && foldOpen)
    ? '<div class="card-kids">'
      + (kids.length
        ? kids.slice(0, 6).map(k =>
            '<div class="card-kid" role="button" tabindex="0" data-goto="' + esc(k.id) + '">'
            + '<span>' + esc(k.title) + '</span>'
            + '<span class="sub">' + esc(STATUS_LABEL[k.status] || '') + '</span></div>').join('')
          + (kids.length > 6 ? '<div class="card-kid-more">还有 ' + (kids.length - 6) + ' 条</div>' : '')
        : '<div class="card-kid-more">子项在别的视图里，点箭头展开看</div>')
      + '</div>'
    : '';

  return `
    <div class="${klass}" draggable="${draggable}" data-id="${esc(t.id)}" tabindex="0"
         style="--bar:${PRI_COLOR[t.priority] || 'var(--p3)'}">
      <div class="card-heading">${t.no ? `<span class="task-no">${esc(t.no)}</span>` : ''}<div class="t">${esc(t.title)}</div></div>
      ${gap}${warnLine}
      <div class="meta">${meta.join('')}${projBadge}${cls}<span class="time">${ago(t.created_at)}</span></div>
      ${foldHead}${foldBody}
      ${shots}${fileRow}${act}${cardFlow(t)}
    </div>`;
}

// 只在此设备上记录离开时间。刷新后的摘要按完成时间及任务更新时间计算。
const LAST_VISIT = 'ti.workspace.leftAt';
let awaySince = Number(localStorage.getItem(LAST_VISIT)) || 0;
function rememberDeparture(){
  try { localStorage.setItem(LAST_VISIT, String(Date.now())); } catch {}
}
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
    const previous = decisions.get(d.task_id);
    if (!previous || (previous.status !== 'pending' && d.status === 'pending')) decisions.set(d.task_id,d);
  }
  for (const r of inbox.reviews) if (!reviews.has(r.task_id)) reviews.set(r.task_id,r);
  const projects = new Map(store.projects.map(p => [p.id,p]));
  for (const t of tasks) {
    const d = decisions.get(t.id), r = reviews.get(t.id);
    const add = (group, label, action='', detail='', section='', record='') =>
      groups[group].push({t,label,action,detail,section,record});
    if (t.status === 'done') add('done', ago(t.done_at || t.updated_at));
    else if (d) add('attention', DECISION_LABEL[d.status] || '待决定', '查看决定', d.question, 'decisions', d.id);
    else if (r && !r.usage?.autopilot) add('attention', REVIEW_LABEL[r.status] || '待审理', '查看审理', r.acceptance, 'review', r.id);
    else if (t.open_decision_count || (!t.delivery_state && ['waiting_decision','blocked','paused'].includes(t.review_status))) add('attention','待确认','查看详情');
    else if (t.runtime_state === 'paused' || t.runtime_state === 'taken_over')
      add('attention', t.runtime_state === 'paused' ? '已暂停' : '人工接管中', '查看详情',t.runtime_note);
    else if (t.live_state?.stage === 'blocked' || t.delivery_state === 'blocked')
      add('attention','接力受阻','核对进展',t.live_state?.text);
    else if (t.live_state || t.agent_status === 'busy' || ['pending','running'].includes(t.verification_state))
      add('doing',FLOW_STAGE[t.live_state?.stage] || t.live_state?.text || (t.agent_status === 'busy' ? 'Agent 运行中' : '正在查证'));
    else if (t.delivery_state === 'ready') add('ready',t.delivery_verified ? '测试与审阅通过' : '交付待验收','查看成果');
    else if (t.delivery_state === 'test_failed') add('attention','测试未通过','查看日志');
    else if (t.delivery_state === 'changes_requested') add('attention','审阅有修改建议','查看意见');
    else if (['unknown','unavailable'].includes(t.agent_status) || t.verification_state === 'failed' || t.classify_state === 'failed')
      add('attention',['unknown','unavailable'].includes(t.agent_status) ? '会话待核对' : t.verification_state === 'failed' ? '查证失败' : '自动分类失败','核对任务');
    else if (t.pending_plan && !t.delivery_state && t.runtime_state === 'active')
      add('attention',t.verify_blocked ? '方案待确认 · 查证有疑问' : '方案待确认','查看方案');
    else if (t.verify_blocked || !t.dev_ready)
      add('attention',t.verify_blocked ? '查证待确认' : '需求待澄清','查看问题',t.dev_gaps?.[0]);
    else if (t.link_warn || t.blocked) add('attention','前置依赖','查看依赖',t.link_warn || '等待前置任务完成');
    else if (t.needs_project) add('attention','未分配','查看任务');
    else if (t.status === 'doing') add('doing','进行中');
    else {
      const project = projects.get(t.project_id);
      if (project?.dirs?.length && !project.verify_enabled && !t.agent_session_count && t.verify_auto !== false && t.category === '开发')
        add('attention','可选授权','查看范围','是否允许只读查证项目目录？');
      else add('todo','尚未开始');
    }
  }
  const recent = (a,b) => Date.parse(b.t.updated_at) - Date.parse(a.t.updated_at);
  for (const [key,rows] of Object.entries(groups)) {
    if (key === 'done') rows.sort((a,b) => Date.parse(b.t.done_at || b.t.updated_at) - Date.parse(a.t.done_at || a.t.updated_at));
    else rows.sort((a,b) => String(a.t.priority).localeCompare(String(b.t.priority)) || recent(a,b));
  }
  return groups;
}

function workspaceGroup(key,title,rows,empty=''){
  if (!rows.length && !empty) return '';
  const limit = workspaceLimits.get(key) || (key === 'attention' ? 6 : 4);
  const list = rows.slice(0,limit).map(({t,label,action,detail,section,record}) => {
    const project = isInbox(t.project) ? '未分配' : t.project;
    const meta = [t.no,project,detail && t.title,label].filter(Boolean).join(' · ');
    return '<button type="button" class="ws-row" data-id="' + esc(t.id)
      + '" data-section="' + esc(section) + '" data-record="' + esc(record) + '">'
      + '<span class="ws-copy"><strong>' + esc(detail || t.title) + '</strong><small>' + esc(meta) + '</small></span>'
      + (action ? '<span class="ws-action">' + esc(action) + ' →</span>' : '') + '</button>';
  }).join('');
  const more = rows.length > limit ? '<button type="button" class="mini-btn ws-more" data-more="' + key
    + '">再看 ' + Math.min(20,rows.length-limit) + ' 件</button>' : '';
  return '<section class="ws-group" data-group="' + key + '"><h2>' + title + ' <span class="ws-number">' + rows.length + '</span></h2>'
    + '<div class="ws-list">' + (list || '<p class="ws-clear">' + esc(empty) + '</p>') + '</div>' + more + '</section>';
}

let lastWorkspaceHTML;
function renderWorkspace(){
  const host = $('#workspace');
  const inbox = decisionInboxState;
  const warning = workspaceOffline ? '任务同步失败，当前显示上次结果' : inbox.error ? '部分待办未能同步，结果可能已过期' : '';
  $('#signalText').textContent = warning ? '同步异常' : !inbox.loaded ? '正在同步' :
    'Agent 执行中 · ' + store.tasks.filter(t => t.agent_status === 'busy' && !t.archived_at && !t.merged_into).length;
  if (navView !== 'home') {
    if (host.firstChild) host.replaceChildren();
    lastWorkspaceHTML = '';
    return;
  }
  const tasks = store.tasks.filter(t => !t.archived_at && !t.merged_into);
  let html = warning ? '<div role="alert" class="ws-alert">' + warning
    + '<button type="button" class="mini-btn" data-retry>重试</button></div>' : '';
  if (!tasks.length) {
    html += '<div class="ws-first"><svg viewBox="0 0 88 72" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">'
      + '<path d="M14 31V12h25l6 6h29v13M20 32V24h48v8M6 37h76l-5 25H11z" stroke-linejoin="round"/>'
      + '<path stroke="var(--orange)" stroke-width="4" d="M35 48h18"/></svg>'
      + '<h1>想交给 Cabinet 什么事？</h1><p>写下目标和验收要求，也可以粘贴截图或拖入文件。<br>存下后，打开任务选择项目和执行方式。</p>'
      + '<button type="button" class="mini-btn primary" data-compose>记录第一件事</button></div>';
  } else {
    const g = workspaceRows(tasks,inbox);
    const n = g.attention.length + g.ready.length;
    const summary = awaySince && Date.now()-awaySince >= 60000
      ? '离开期间，' + g.done.filter(x => Date.parse(x.t.done_at)>awaySince).length + ' 件完成，'
        + tasks.filter(t => t.status !== 'done' && Date.parse(t.updated_at)>awaySince).length + ' 件未完成任务有更新'
      : g.doing.length + ' 件进行中 · ' + g.todo.length + ' 件未开始 · ' + g.done.length + ' 件已完成';
    html += '<div class="ws-heading"><div><h1>' + (warning || !inbox.loaded ? '工作概览' : n ? '有 ' + n + ' 件事等你处理' : '暂无需要你处理的事')
      + '</h1><p>' + summary + '</p></div><button type="button" class="mini-btn primary" data-compose>＋ 记录任务</button></div>'
      + '<div class="ws-grid"><div>'
      + workspaceGroup('attention','待我处理',g.attention, g.ready.length ? '' : warning || !inbox.loaded ? '待办信息尚未同步完整' : '目前没有待决定、澄清或异常事项。')
      + workspaceGroup('ready','等待验收',g.ready)
      + workspaceGroup('todo','未开始',g.todo)
      + '</div><div class="ws-side">' + workspaceGroup('doing','正在推进',g.doing)
      + workspaceGroup('done','最近完成',g.done) + '</div></div>';
  }
  if (lastWorkspaceHTML === html) return;
  const focused = host.contains(document.activeElement) ? document.activeElement.dataset : null;
  host.innerHTML = '<div class="ws-inner">' + html + '</div>';
  lastWorkspaceHTML = html;
  if (focused) Array.from(host.querySelectorAll('button')).find(b => focused.id ? b.dataset.id === focused.id :
    focused.more ? b.dataset.more === focused.more : b.hasAttribute('data-compose'))?.focus({preventScroll:true});
}
$('#workspace').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.id) drOpen(b.dataset.id,{section:b.dataset.section,record:b.dataset.record,opener:b});
  if (b.hasAttribute('data-compose')) setCollapsed(false);
  if (b.hasAttribute('data-retry')) syncAfterDecision();
  if (b.dataset.more) {
    const key = b.dataset.more;
    const firstNew = b.closest('section').querySelectorAll('.ws-row').length;
    workspaceLimits.set(key,(workspaceLimits.get(key) || (key === 'attention' ? 6 : 4))+20);
    renderWorkspace();
    $('#workspace [data-group="' + key + '"]')?.querySelectorAll('.ws-row')[firstNew]?.focus({preventScroll:true});
  }
});

function render(){
  const home = navView === 'home';
  if (home && $('#board').firstChild) $('#board').replaceChildren();
  $('.board-area').classList.toggle('at-home',home);
  $('#workspace').hidden = !home;
  renderWorkspace();
  if (home) {
    renderSidebar();
    refreshSystemBox();
    return;
  }
  const board = $('#board');
  const one = singleColumn();
  board.classList.toggle('board--single', !!one);
  // 表格视图：整块换成一张表，但**数据源和过滤完全一样**
  // （可见行仍然来自 visibleTasks()，点行仍然开 drOpen）
  board.classList.toggle('board--table', viewMode === 'table');
  // 滚动容器的顶部内边距只在表格模式下归零 —— 表头 sticky 会停在那条
  // padding 里，padding 区不裁剪，滚过去的行就从表头上方露出来（见 CSS 注释）
  board.closest('.board-scroll')?.classList.toggle('has-table', viewMode === 'table');

  if (viewMode === 'table') {
    board.innerHTML = tableHTML();
  } else if (one) {
    const items = visibleTasks();
    board.innerHTML = `
      <section class="col c-${one.key}" data-col="${one.key}">
        <div class="col-head">
          <span class="dot" style="background:${one.color}"></span>
          <span class="col-title">${one.label}</span>
          <span class="col-num">${items.length}</span>
        </div>
        <div class="col-body">
          ${items.length ? items.map(cardHTML).join('') : `<div class="empty">${emptyHint()}</div>`}
        </div>
      </section>`;
  } else {
    board.innerHTML = COLS.map(col => {
      const items = store.tasks.filter(t => t.status === col.key && inView(t) && matches(t));
      return `
        <section class="col c-${col.key}" data-col="${col.key}">
          <div class="col-head">
            <span class="dot" style="background:${col.color}"></span>
            <span class="col-title">${col.label}</span>
            <span class="col-num">${items.length}</span>
          </div>
          <div class="col-body">
            ${items.length ? items.map(cardHTML).join('') : '<div class="empty">' + emptyHint() + '</div>'}
          </div>
        </section>`;
    }).join('');
  }

  // 计数只报「这个视图里看得见多少条」，不是全库总数 —— 后者在归档视图里会吓人
  const shown = visibleTasks().length;
  $('#total').textContent = shown ? `${shown} 条` : '';
  bindDrag();
  renderSidebar();
  refreshSystemBox();
}

function emptyHint(){
  if (navView === 'clarify') return '都澄清完了';
  if (navView === 'archived') return '还没有归档的任务';
  if (isInbox(navProject)) return '筐是空的';
  // 项目 + 状态叠着筛出 0 条时，光写「空」会让人以为筛选坏了
  if (navProject && navFilter !== 'all') return '这个项目里没有这一档';
  return '空';
}

/* ==========================================================================
   表格视图
   --------------------------------------------------------------------------
   它是**同一份数据的第二种渲染**，不是新页面。三条硬规则：

     1. 数据源就是 store.tasks，该看见哪些行由 visibleTasks() 说了算 ——
        筛选条、项目、待澄清 / 归档 / 未分配这些视图全部沿用，这里不另起过滤。
     2. 点一行 → drOpen(id)，还是那一个抽屉，不另做编辑面板。
     3. 折叠只影响渲染（folded 集合是第 3 步就有的），不改数据。

   和看板共用的部分（一处都不重写）：
     visibleTasks() / inView() / matches() / emptyHint() / folded + toggleFold /
     drOpen() / api() / refresh() / syncFilterUI() 的标题与面包屑
   ========================================================================== */

const LS_VIEW = 'ti.viewMode';
let viewMode = localStorage.getItem(LS_VIEW) === 'table' ? 'table' : 'board';

/* 排序：默认 seq_no 升序。只存内存 —— 刷新页面回到默认，
   否则「我明明设过默认排序」这种状态过一次就找不回来了。 */
let tableSort = { key: 'seq_no', dir: 'asc' };
let tableSortedOnce = false;   // 用户手动点过表头（用来决定默认箭头要不要显示）

const STATUS_ORDER = ['todo', 'doing', 'done'];
const PRI_ORDER = ['p0', 'p1', 'p2', 'p3', 'p4'];

/* 关系列的小徽章：和卡片上那一排**同一套材质、同一套事件**
   （data-rel / data-blocked 由 document 那个浮层处理器接），
   所以表格里的【合】点开也是同一个关系浮层。 */
function tableRels(t){
  const out = [];
  if (t.has_merge) {
    out.push('<span class="tag rel merge" role="button" tabindex="0" data-rel="' + esc(t.id)
      + '" title="合并自 ' + Number(t.link_counts?.merge_parent || 0) + ' 张卡，点开看原始记录">【合】</span>');
  }
  if (t.has_split) {
    out.push('<span class="tag rel split" role="button" tabindex="0" data-rel="' + esc(t.id)
      + '" title="拆出 ' + Number(t.link_counts?.split_of || 0) + ' 条，点开看子卡">【拆】</span>');
  }
  const nWait = Number(t.waiting_count || 0);
  if (t.blocked && nWait > 0) {
    out.push('<span class="tag rel dep" role="button" tabindex="0" data-blocked="' + esc(t.id)
      + '" title="还等 ' + nWait + ' 条前置做完，点开看">【等 ' + nWait + '】</span>');
  }
  return out.length ? '<div class="tbl-rels">' + out.join('') + '</div>'
    : '<span class="tbl-dim">—</span>';
}

/* 可编辑格子。空的画一个「—」，点下去仍然是同一个输入框 ——
   空态不该变成点不动的地方（那正是「填工时」最常发生的位置）。 */
function editCell(t, field, cls){
  const v = t[field];
  const shown = (v === null || v === undefined || v === '')
    ? '<span class="tbl-dim">—</span>'
    : esc(v);
  return '<td class="tbl-edit' + (cls ? ' ' + cls : '') + '" data-edit="' + field + '">' + shown + '</td>';
}

/* 列定义。`sort` 为空的列（关系）不可排序：它没有单一可比的值，
   点了只会让顺序看着随机。 */
const TABLE_COLS = [
  {
    key: 'seq_no', label: '编号',
    sort: (t) => (t.seq_no === null || t.seq_no === undefined ? null : t.seq_no),
    cell: (t) => '<td class="tbl-mono tbl-dim">' + esc(t.no || '') + '</td>'
  },
  {
    key: 'title', label: '名称',
    sort: (t) => t.title || '',
    cell: (t, r) => '<td><div class="tbl-name" style="--depth:' + Number(r.depth || 0) + '">'
      + (r.children > 0
        ? '<span class="tbl-fold" role="button" tabindex="0" data-fold="' + esc(t.id)
          + '" title="展开/收起子项">' + (folded.has(t.id) ? '▸' : '▾') + '</span>'
        : '<span class="tbl-fold" aria-hidden="true"></span>')
      + '<span class="tbl-title">' + esc(t.title) + '</span></div></td>'
  },
  {
    key: 'status', label: '状态',
    sort: (t) => STATUS_ORDER.indexOf(t.status),
    cell: (t) => '<td>' + esc(STATUS_LABEL[t.status] || t.status || '') + '</td>'
  },
  {
    key: 'priority', label: '优先级',
    sort: (t) => PRI_ORDER.indexOf(t.priority),
    cell: (t) => '<td>' + esc(PRI_LABEL[t.priority] || '') + '</td>'
  },
  {
    key: 'project', label: '项目',
    sort: (t) => (isInbox(t.project) ? '未分配' : (t.project || '')),
    // 「默认」这个内部名字对用户是一句黑话，界面上一直叫「未分配」
    cell: (t) => '<td>' + esc(isInbox(t.project) ? '未分配' : (t.project || '')) + '</td>'
  },
  {
    key: 'owner', label: '负责人',
    sort: (t) => t.owner || null,
    cell: (t) => editCell(t, 'owner')
  },
  {
    key: 'estimate_hours', label: '预估工时',
    sort: (t) => (t.estimate_hours === null || t.estimate_hours === undefined ? null : t.estimate_hours),
    cell: (t) => editCell(t, 'estimate_hours', 'tbl-num tbl-mono')
  },
  {
    key: 'actual_hours', label: '实际工时',
    sort: (t) => (t.actual_hours === null || t.actual_hours === undefined ? null : t.actual_hours),
    cell: (t) => editCell(t, 'actual_hours', 'tbl-num tbl-mono')
  },
  {
    key: 'plan_start_at', label: '计划开始',
    sort: (t) => t.plan_start_at || null,
    cell: (t) => editCell(t, 'plan_start_at', 'tbl-mono')
  },
  {
    key: 'plan_end_at', label: '计划结束',
    sort: (t) => t.plan_end_at || null,
    cell: (t) => editCell(t, 'plan_end_at', 'tbl-mono')
  },
  {
    key: 'rels', label: '关系', sort: null,
    cell: (t) => '<td>' + tableRels(t) + '</td>'
  }
];

/* 当前排序的比较器。null / 空串一律排最后（不管升还是降）——
   把「没填工时」的行顶到最上面，看排序时第一屏就是一堆空，没有意义。 */
function tableCmp(){
  const col = TABLE_COLS.find((c) => c.key === tableSort.key);
  const val = col && col.sort ? col.sort : TABLE_COLS[0].sort;
  const dir = tableSort.dir === 'desc' ? -1 : 1;
  const empty = (v) => v === null || v === undefined || v === '';
  return (a, b) => {
    const va = val(a);
    const vb = val(b);
    if (empty(va)) return empty(vb) ? 0 : 1;
    if (empty(vb)) return -1;
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va).localeCompare(String(vb), 'zh-CN') * dir;
  };
}

/**
 * 当前视图里该画的行，带缩进深度。
 *
 * 层级只在**当前视图内部**成立：父卡不在这一屏，子卡就当根行排 ——
 * 否则会冒出一堆从第 2 层开始的孤儿缩进，看着像表格坏了。
 *
 * 排序作用在**同级之间**，不打散树：按负责人排的时候，
 * 「子项跟着它的父卡走」比「全表按人名重排」更接近人看需求的方式。
 */
function tableRows(){
  const all = visibleTasks();
  const shown = new Set(all.map((t) => t.id));
  const kids = new Map();
  const roots = [];
  for (const t of all) {
    const pid = t.parent_id;
    if (pid && pid !== t.id && shown.has(pid)) {
      if (!kids.has(pid)) kids.set(pid, []);
      kids.get(pid).push(t);
    } else {
      roots.push(t);
    }
  }

  const cmp = tableCmp();
  const rows = [];
  const seen = new Set();
  // 折叠掉的子孙也要记进 seen：它们「在树里但被藏起来了」，
  // 不是「成环漏掉的」。不区分的话，下面那个兜底会把它们当成孤儿行
  // 重新平铺出来 —— 折叠箭头变成了纯装饰（实测过）。
  const markHidden = (list) => {
    for (const t of list) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      markHidden(kids.get(t.id) || []);
    }
  };
  const walk = (list, depth) => {
    for (const t of list.slice().sort(cmp)) {
      if (seen.has(t.id)) continue;      // 脏数据成环时兜底，别死循环
      seen.add(t.id);
      const ch = kids.get(t.id) || [];
      rows.push({ t, depth, children: ch.length });
      if (!ch.length) continue;
      if (folded.has(t.id)) markHidden(ch);   // 藏起来但记账
      else walk(ch, depth + 1);
    }
  };
  walk(roots, 0);

  // 成环的卡（A 的父是 B、B 的父是 A）两边都不是根，上面一轮会漏掉它们。
  // 兜底补成根行 —— 表格可以显示得"平"，但不能把行弄丢。
  if (rows.length < all.length) {
    for (const t of all.filter((x) => !seen.has(x.id)).sort(cmp)) {
      seen.add(t.id);
      rows.push({ t, depth: 0, children: 0 });
    }
  }
  return rows;
}

function tableHTML(){
  const rows = tableRows();
  if (!rows.length) return '<div class="empty">' + emptyHint() + '</div>';

  const head = TABLE_COLS.map((c) => {
    if (!c.sort) return '<th class="tbl-th">' + esc(c.label) + '</th>';
    const on = tableSortedOnce && tableSort.key === c.key;
    const arw = on && tableSort.dir === 'desc' ? '▼' : '▲';
    return '<th' + (on ? ' class="on"' : '') + '>'
      + '<button type="button" class="tbl-sort" data-sort="' + c.key + '"'
      + ' title="按' + esc(c.label) + '排序">' + esc(c.label)
      + '<span class="arw">' + arw + '</span></button></th>';
  }).join('');

  const body = rows.map((r) => {
    const cls = r.t.status === 'done' ? ' class="done"' : '';
    return '<tr' + cls + ' data-id="' + esc(r.t.id) + '" tabindex="0">'
      + TABLE_COLS.map((c) => c.cell(r.t, r)).join('') + '</tr>';
  }).join('');

  return '<div class="tbl-wrap"><table class="tbl"><thead><tr>' + head
    + '</tr></thead><tbody>' + body + '</tbody></table></div>';
}

/* ---------------- 行内编辑 ----------------
   五个可编辑列（负责人 / 预估工时 / 实际工时 / 计划开始 / 计划结束）点格子
   变成输入框，blur 或 Enter 提交 PATCH，Esc 放弃。其余列只读 ——
   改它们要开抽屉（那里有完整的上下文和对话）。

   归一化全在后端：这里把用户敲的原文原样送上去，
   '' / 'abc' / 负数存 NULL、日期非法抛错，都是 core.patch 的事 ——
   前端各写一份就一定会和后端分叉。 */
function tableOpenEdit(td){
  if (td.querySelector('input')) return;
  const tr = td.closest('tr');
  const field = td.dataset.edit;
  if (!tr || !field) return;
  const t = (store.tasks || []).find((x) => x.id === tr.dataset.id);
  if (!t) return;

  const isDate = field === 'plan_start_at' || field === 'plan_end_at';
  const isNum = field === 'estimate_hours' || field === 'actual_hours';
  const cur = t[field];
  const before = (cur === null || cur === undefined) ? '' : String(cur);

  td.innerHTML = '<input class="tbl-in" type="' + (isDate ? 'date' : 'text') + '"'
    + (isNum ? ' inputmode="decimal"' : '')
    + ' value="' + esc(before) + '">';
  const inp = td.querySelector('input');
  let closed = false;

  inp.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      inp.blur();                      // 提交统一走 blur，只有一条路径
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closed = true;
      render();                        // 放弃：直接用库里的值重画
    }
  });

  inp.addEventListener('blur', () => {
    if (closed) return;
    closed = true;
    const raw = inp.value;
    if (raw === before) { render(); return; }   // 没改就别发请求
    tableCommit(t.id, field, raw);
  });

  inp.focus();
  if (!isDate) {
    // 光标落在末尾：多数情况是「在已有值后面补一点」
    try { inp.setSelectionRange(before.length, before.length); } catch { /* 某些类型不支持 */ }
  }
}

async function tableCommit(id, field, raw){
  try {
    await api('PATCH', '/api/tasks/' + encodeURIComponent(id), { [field]: raw });
    await refresh();                    // 后端归一化过的值才是真值（'' → NULL）
  } catch (e) {
    toast('改不了：' + e.message);
    render();                           // 失败就把格子恢复成库里的值
  }
}

/* ---------------- 视图切换 ---------------- */
function syncViewSwitch(){
  document.querySelectorAll('#viewSwitch [data-view]').forEach((b) => {
    b.classList.toggle('on', b.dataset.view === viewMode);
  });
}

function setViewMode(m){
  viewMode = m === 'table' ? 'table' : 'board';
  try { localStorage.setItem(LS_VIEW, viewMode); } catch { /* 隐私模式写不了，忽略 */ }
  syncViewSwitch();
  render();
}

$('#viewSwitch')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]');
  if (b) setViewMode(b.dataset.view);
});

/* 表格滚动时切 .is-scrolled：表头的上圆角只在贴顶时收起来
   （否则它圆掉的角会露出后面滚过去的白行，见 CSS 里那段说明）。
   整段只绑一次 —— .board-scroll 不在 render 里重建。 */
(function bindTableScroll(){
  const sc = document.querySelector('.board-scroll');
  if (!sc || bindTableScroll.done) return;
  bindTableScroll.done = true;
  const sync = () => sc.classList.toggle('is-scrolled', sc.scrollTop > 0);
  sc.addEventListener('scroll', sync, { passive: true });
})();

/* 表格里的事件都用委托：整张表每次 render 都重建，
   逐行绑监听会漏、也会越绑越多（看板那边是逐卡绑的，但它一次只有几十张卡）。 */
$('#board').addEventListener('click', (e) => {
  if (viewMode !== 'table') return;

  const sortBtn = e.target.closest('[data-sort]');
  if (sortBtn) {
    const key = sortBtn.dataset.sort;
    if (tableSort.key === key) {
      tableSort.dir = tableSort.dir === 'asc' ? 'desc' : 'asc';
    } else {
      tableSort = { key, dir: 'asc' };
    }
    tableSortedOnce = true;
    render();
    return;
  }

  const fold = e.target.closest('[data-fold]');
  if (fold) {
    e.stopPropagation();
    toggleFold(fold.dataset.fold);      // 第 3 步就有的集合，表格和看板共用
    return;
  }

  // 关系徽章交给 document 上那个浮层处理器，这里不抢
  if (e.target.closest('[data-rel]') || e.target.closest('[data-blocked]')) return;

  const td = e.target.closest('td[data-edit]');
  if (td) {
    e.stopPropagation();
    tableOpenEdit(td);
    return;
  }
  if (e.target.closest('input')) return;

  const tr = e.target.closest('tr[data-id]');
  if (tr) drOpen(tr.dataset.id, { opener: tr });
});
$('#board').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.card[data-id], tr[data-id]')) {
    e.preventDefault();
    drOpen(e.target.dataset.id, { opener: e.target });
  }
});

function bindDrag(){
  document.querySelectorAll('.card').forEach(el => {
    // 归档 / 被合并的卡片不可拖：它们已经出了流水线，回去要显式操作
    if (el.getAttribute('draggable') === 'false') {
      el.addEventListener('click', (e) => {
        if (e.target.closest('.shots img') || e.target.closest('[data-unarchive]')
          || e.target.closest('[data-rel]') || e.target.closest('[data-blocked]')) return;
        drOpen(el.dataset.id, { opener: el });
      });
      return;
    }
    el.addEventListener('dragstart', e => {
      e.dataTransfer.setData('text/plain', el.dataset.id);
      e.dataTransfer.effectAllowed = 'move';
      el.style.opacity = '.4';
    });
    el.addEventListener('dragend', () => { el.style.opacity = ''; });
    el.addEventListener('click', (e) => {
      // 折叠箭头和子项行有自己的行为，别抢
      const fold = e.target.closest('[data-fold]');
      if (fold) { toggleFold(fold.dataset.fold); return; }
      const kid = e.target.closest('.card-kids [data-goto]');
      if (kid) { drOpen(kid.dataset.goto, { opener: el }); return; }
      // 缩略图、徽章（选项目 / 合 / 拆 / 等 N）、取回按钮有自己的行为，别抢
      if (e.target.closest('.shots img') || e.target.closest('[data-assign]')
        || e.target.closest('[data-unarchive]') || e.target.closest('[data-rel]')
        || e.target.closest('[data-blocked]')) return;
      drOpen(el.dataset.id, { opener: el });
    });
  });

  // 单列视图（待澄清 / 归档 / 未分配）没有「列」可落，就不绑 dragover/drop
  if (navView !== 'board' || isInbox(navProject)) return;
  document.querySelectorAll('.col').forEach(col => {
    col.addEventListener('dragover', e => { e.preventDefault(); col.classList.add('drag-over'); });
    col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
    col.addEventListener('drop', async e => {
      e.preventDefault();
      col.classList.remove('drag-over');
      const id = e.dataTransfer.getData('text/plain');
      const status = col.dataset.col;
      if (!id || !status) return;
      const t = store.tasks.find(x => x.id === id);
      // 待澄清的任务还没到能开工那一步：拖到进行中/已完成一律不动
      if (t && t.dev_ready === false) { toast('先去「待澄清」确认可以开工'); return; }
      if (t && t.archived_at) return;
      // 有子项的卡状态由子项派生，拖不动 —— 否则会拖出一个和子项矛盾的父卡
      if (t && t.has_children) {
        toast('这张卡有 ' + (t.child_count || 0) + ' 个子项，状态由它们决定');
        return;
      }
      // 前置没做完就不能往前推。后端也会拒（core.applyStatus），
      // 这里拦只是省一次往返 + 说清楚是哪几条 —— 不是唯一的关卡。
      // 标题要再问一次 /blocked：state 里只带条数，不带标题（那会让每张卡的
      // 返回体都挂一串对象），而被拦的时候只有这一次额外请求，很划算。
      if (t && t.blocked && (status === 'doing' || status === 'done')) {
        toast(await blockedText(t));
        return;
      }
      try {
        const changed = await updateTaskStatus('POST', `/api/tasks/${encodeURIComponent(id)}/move`, { status });
        if (!changed) return;
        if (status === 'done') await syncAfterDecision();
        else await refresh();
        toast(status === 'done' ? '完成' : status === 'doing' ? '进行中' : '已挪回未开始');
      } catch (err) { toast('失败：' + err.message); }
    });
  });
}

async function pickDirectory(initial){
  // 桌面模式直接走 IPC 的原生对话框；Node/浏览器模式仍用服务端 PowerShell / osascript。
  const d = window.cabinet;
  if (d && typeof d.pickDirectory === 'function') {
    return { path: await d.pickDirectory(String(initial || '')) };
  }
  return await api('POST', '/api/pickdir', { initial: initial || '' });
}

async function api(method, url, body, signal){
  const headers = body ? { 'content-type': 'application/json' } : {};
  Object.assign(headers, authHeaders());
  const res = await fetch(url, {
    method, signal,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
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
    const form = await askFields({
      title: '跳过审理并完成任务',
      hint: '审理将标记为人工豁免，完成原因会保留在任务中。',
      fields: [{ name: 'reason', label: '豁免原因', type: 'textarea', rows: 3, required: true }]
    });
    if (!form?.reason.trim()) return null;
    return await api(method, url, { ...patch, completion_override_note: form.reason.trim() });
  }
}

// 轮询带 since=上次的 revision。库里没变时后端只回几十字节，
// 前端直接跳过 —— 不做 syncFilters/render，滚动位置也就不会被重置。
//
// 全量一次拿（include_archived=1），视图过滤全在前端做：轮询只发一条请求，
// 切视图是纯本地操作，不用来回打服务端。只有这一个 URL，所以 since 逻辑不会串。
// 请求序号保证后到的旧快照不会覆盖更新的看板状态；每次拿到状态（包括 unchanged）
// 都让抽屉对齐一次，避免抽屉停在旧阶段而卡片已更新。
let refreshSeq = 0;
let refreshAppliedSeq = 0;
async function refresh(opts){
  const seq = ++refreshSeq;
  const since = opts && opts.poll ? store.revision : null;
  const qs = ['include_archived=1'];
  if (since) qs.push('since=' + encodeURIComponent(since));
  const url = '/api/state?' + qs.join('&');
  let next;
  try {
    next = await api('GET', url);
    if (seq === refreshSeq) workspaceOffline = false;
  } catch (err) {
    if (seq === refreshSeq) {
      workspaceOffline = true;
      renderWorkspace();
    }
    throw err;
  }
  if (next.unchanged) {
    // 库没变，但 build 信息可能变了（比如磁盘代码被改了）——顺手更新一下
    if (next.build) store.build = next.build;
    if (seq >= refreshAppliedSeq) renderWorkspace();
    await drRefreshFlow();
    return false;
  }
  if (seq < refreshAppliedSeq) return false;
  refreshAppliedSeq = seq;
  store = next;
  syncFilters();
  syncFilterUI();
  // 有子项的卡要先把子项拉下来，卡片渲染是同步的、读的是 childrenCache。
  // 拉失败就当没子项（卡片少一行，比整块打不开强），所以 catch 在这里吞掉。
  await loadChildren().catch(() => {});
  if (seq < refreshAppliedSeq) return false;
  render();
  await drRefreshFlow();
  return true;
}

function syncFilters(){
  const proj = $('#project');
  const keep = proj.value;
  proj.innerHTML = '<option value="">全部项目</option>' +
    store.projects.map(p => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('');
  const names = store.projects.map(p => p.name);
  if (names.includes(keep)) proj.value = keep;

  const cats = [...new Set(store.tasks.map(t => t.category).filter(Boolean))].sort();
  const cat = $('#category');
  const keepCat = cat.value;
  cat.innerHTML = '<option value="">全部类别</option>' +
    cats.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  if (cats.includes(keepCat)) cat.value = keepCat;


}

/* ---------------- 随手记 ---------------- */

let images = [];   // {path,url,name}
let files = [];    // {path,name,original,size}
let pending = 0;
let captureSubmitting = false;

// 提示只活 6 秒。以前只写不清，判完那条「P2 常规 · 工作」会一直卡在底栏，
// 看着像默认标签 —— 其实它是上一次判断的回声（DOCK-1）。
const SAY_TTL = 6000;
function say(t, cls){
  const el = $('#msg');
  el.textContent = t;
  el.className = 'cap-msg ' + (cls||'');
  clearTimeout(say._t);
  if (!t) return;
  say._t = setTimeout(() => {
    // 只清自己写的那句：这 6 秒里可能又有新提示写进来了，别把新的抹掉
    if (el.textContent === t) { el.textContent = ''; el.className = 'cap-msg'; }
  }, SAY_TTL);
}

let dockProjectOverride = null;

function syncDockProject(){
  const sel = $('#dockProject');
  if (!sel) return;
  const projects = (store.projects || []).filter(p => !p.archived_at && !isInbox(p.name));
  if (dockProjectOverride && !projects.some(p => p.name === dockProjectOverride)) dockProjectOverride = '';
  const target = dockProjectOverride !== null ? dockProjectOverride : (navProject && !isInbox(navProject) ? navProject : '');
  const opts = ['<option value="">自动归类</option>'].concat(
    projects.map(p => '<option value="' + esc(p.name) + '"' + (p.name === target ? ' selected' : '') + '>' + esc(p.name) + '</option>')
  ).join('');
  if (sel.innerHTML !== opts) sel.innerHTML = opts;
  sel.value = projects.some(p => p.name === target) ? target : '';
  refreshGo();
}

function refreshGo(){
  const empty = !$('#text').value.trim() && !images.length && !files.length;
  $('#go').disabled = empty || captureSubmitting;
  $('#fastGo').hidden = !captureProject()?.dirs?.length;
  $('#fastGo').disabled = $('#go').disabled;
}

function captureProject(){
  const name = dockProjectOverride !== null ? dockProjectOverride : navProject;
  return (store.projects || []).find(p => p.name === name && !p.archived_at);
}

function humanSize(n){
  if (n < 1024) return n + 'B';
  if (n < 1024*1024) return Math.round(n/1024) + 'KB';
  return (n/1024/1024).toFixed(1) + 'MB';
}

function renderThumbs(){
  const parts = [];
  images.forEach((im, k) => {
    parts.push(`<div class="thumb"><img src="${esc(im.url)}" alt="">
      <button data-k="img" data-i="${k}" title="移除">✕</button></div>`);
  });
  files.forEach((f, k) => {
    parts.push(`<div class="thumb file" title="${esc(f.original || f.name)}">
      <span class="fext">${esc((f.original||'').split('.').pop()?.slice(0,4) || 'FILE')}</span>
      <small>${esc(humanSize(f.size||0))}</small>
      <button data-k="file" data-i="${k}" title="移除">✕</button></div>`);
  });
  $('#thumbs').innerHTML = parts.join('');
  $('#thumbs').querySelectorAll('button').forEach(b => {
    b.addEventListener('click', () => {
      if (b.dataset.k === 'img') images.splice(+b.dataset.i, 1);
      else files.splice(+b.dataset.i, 1);
      renderThumbs(); refreshGo();
    });
  });
  refreshGo();
}

function readAsDataUrl(f){
  return new Promise(res => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.readAsDataURL(f);
  });
}

// 图片走 /api/upload（会自动落到 images/），其他文件带 filename
async function uploadFile(f){
  pending++;
  try {
    const dataUrl = await readAsDataUrl(f);
    const isImage = f.type.startsWith('image/');
    const body = isImage ? { dataUrl } : { dataUrl, filename: f.name };
    const d = await api('POST', '/api/upload', body);
    if (isImage) images.push({ path: d.path, url: d.url, name: f.name });
    else files.push({ path: d.path, name: d.name, original: d.original || d.name, size: d.size || f.size });
    renderThumbs();
    return true;
  } catch (e) {
    say('上传失败：' + e.message, 'err');
    return false;
  } finally {
    pending--;
  }
}

async function submit(fastTrack = false){
  if (captureSubmitting) return;
  const text = $('#text').value.trim();
  if (!text && !images.length && !files.length) return;
  if (pending) { say('还有文件正在上传…', 'err'); return; }
  const project = captureProject();
  if (fastTrack && !project?.dirs?.length) return;

  // 类型和优先级都交给模型判断，这里只给个兜底标题
  const fallback = text || (images.length ? '截图' : files[0]?.original || '附件');

  const body = {
    title: fallback.split('\n')[0].slice(0, 120),
    text: text || null,
    images: images.map(i => i.path),
    files: files.map(f => f.path),
    source: 'quick',
    ...(project && !isInbox(project.name) ? { project_id: project.id, project: project.name } : {}),
    ...(fastTrack ? { fastTrack: true } : {})
  };

  captureSubmitting = true;
  refreshGo();
  try {
    const t = await api('POST', '/api/tasks', body);
    $('#text').value = '';
    images = [];
    files = [];
    renderThumbs();
    autoGrow();
    refreshGo();
    say(fastTrack ? '已提交直通开发' : '已收下，正在判断…', 'ok');
    $('#text').focus();
    await refresh();
    if (!fastTrack) watchClassify(t.id);
  } catch (err) {
    say(err.message, 'err');
  } finally {
    captureSubmitting = false;
    refreshGo();
  }
}

// 盯着这一条，分类完成后刷新看板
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

/* 1B：查证是后台异步的。抽屉打开时如果还在查，轮询到终态再刷新；
   不显示假百分比，只说「查证中」。 */
let drVerifyWatchId = null;
async function watchVerify(id){
  if (drVerifyWatchId === id) return;
  drVerifyWatchId = id;
  try {
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 1500));
      if (drTaskId !== id) return;
      let v = null;
      try {
        const r = await api('GET', '/api/tasks/' + encodeURIComponent(id));
        v = r.verification || null;
      } catch { return; }
      if (!v || !['pending', 'running'].includes(v.state)) {
        if (drTaskId === id) await drLoad();
        return;
      }
    }
  } finally {
    if (drVerifyWatchId === id) drVerifyWatchId = null;
  }
}

/* ---------------- 事件绑定 ---------------- */

initLayout();
buildSels();
selSync();
bindNavViews();
syncViewSwitch();      // 从 localStorage 恢复上次的视图（看板 / 表格）
wireModelCombo();
ensureModelCatalogue();

$('#collapseBtn')?.addEventListener('click', () => setCollapsed(true));
$('#dockStub')?.addEventListener('click', () => setCollapsed(false));
$('#focusCapture')?.addEventListener('click', () => {
  if (collapsed) setCollapsed(false);
  setTimeout(() => $('#text')?.focus(), 200);
});

$('#text').addEventListener('input', refreshGo);
$('#text').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
});
$('#text').addEventListener('paste', async e => {
  const items = [...(e.clipboardData?.items || [])];
  const imgs = items.filter(i => i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean);
  const otherFiles = [...(e.clipboardData?.files || [])].filter(f => !f.type.startsWith('image/'));
  if (!imgs.length && !otherFiles.length) return;
  e.preventDefault();
  for (const f of [...imgs, ...otherFiles]) await uploadFile(f);
});
$('#go').addEventListener('click', () => submit());
$('#fastGo').addEventListener('click', () => submit(true));
$('#dockProject')?.addEventListener('change', e => {
  dockProjectOverride = e.target.value || '';
  refreshGo();
});

