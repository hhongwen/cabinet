const COLS = [
  { key:'todo', label:'未开始', color:'var(--todo)' },
  { key:'doing', label:'进行中', color:'var(--doing)' },
  { key:'done', label:'已完成', color:'var(--done)' }
];
const PRI_LABEL = { p0:'P0 阻塞', p1:'P1 紧急', p2:'P2 常规', p3:'P3 低', p4:'P4 待定' };
const PRI_INK = { p0:'var(--p0)', p1:'var(--p1)', p2:'var(--p2)', p3:'var(--p3)', p4:'var(--p4)' };
const PRI_SOFT = { p0:'var(--p0-soft)', p1:'var(--p1-soft)', p2:'var(--p2-soft)', p3:'var(--p3-soft)', p4:'var(--p4-soft)' };
const PRI_COLOR = PRI_INK;
const KIND_LABEL = { text:'文字', image:'图片', image_text:'图文', link:'链接', file:'附件', mixed:'混合' };
const STATUS_LABEL = { todo:'未开始', doing:'进行中', done:'已完成' };
const AGENT_ROLE_LABEL = { plan:'规划', dev:'开发', review:'审阅', test:'测试', verification:'查证' };
const DECISION_LABEL = { pending:'待决定', needs_evidence:'待补证', deferred:'已暂缓', resolved:'已确认', cancelled:'已取消', superseded:'已过期' };
const REVIEW_LABEL = { waiting_decision:'待验收', blocked:'审理受阻', paused:'审理已暂停', running:'审理中', closed:'已结案', cancelled:'已取消', superseded:'已过期' };
const AGENT_STATUS_LABEL = { idle:'空闲', busy:'执行中', unknown:'待核对', unavailable:'不可用' };
const TURN_STATUS_LABEL = { queued:'排队中', running:'执行中', completed:'已完成', failed:'失败', interrupted:'已停止', unknown:'待核对' };

const SOLO = new URLSearchParams(location.search).has('solo');
let store = { projects:['默认'], tasks:[], counts:{}, total:0 };
let filters = { priority:'', category:'' };

const $ = s => document.querySelector(s);
const enc = s => encodeURIComponent(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

function optsHtml(pairs, selected){
  return pairs.map(([v, label]) =>
    '<option value="' + esc(v) + '"' + (v === selected ? ' selected' : '') + '>' + esc(label) + '</option>'
  ).join('');
}

function chkHtml(attrs, label, cls = 'chk'){
  return '<label class="' + cls + '"><input type="checkbox" ' + attrs + '><span class="box" aria-hidden="true"></span><span class="chk-text">' + label + '</span></label>';
}

function placeFloat(el, anchor){
  const r = anchor.getBoundingClientRect();
  el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 8)) + 'px';
  const below = r.bottom + 6;
  el.style.top = (below + el.offsetHeight > window.innerHeight - 8 ? Math.max(8, r.top - el.offsetHeight - 6) : below) + 'px';
}

function relBadgesHTML(t){
  const out = [];
  if (t.has_merge) out.push('<span class="tag rel merge" role="button" tabindex="0" data-rel="' + esc(t.id) + '" title="合并自 ' + Number(t.link_counts?.merge_parent || 0) + ' 张卡，点开看原始记录">【合】</span>');
  if (t.has_split) out.push('<span class="tag rel split" role="button" tabindex="0" data-rel="' + esc(t.id) + '" title="拆出 ' + Number(t.link_counts?.split_of || 0) + ' 条，点开看子卡">【拆】</span>');
  const nWait = Number(t.waiting_count || 0);
  if (t.blocked && nWait > 0) out.push('<span class="tag rel dep" role="button" tabindex="0" data-blocked="' + esc(t.id) + '" title="还等 ' + nWait + ' 条前置做完，点开看">【等 ' + nWait + '】</span>');
  return out;
}

async function withBtn(btn, busyText, fn, errPrefix = '操作失败：'){
  const old = btn.textContent;
  btn.disabled = true;
  if (busyText) btn.textContent = busyText;
  try {
    return await fn();
  } catch (err) {
    toast(errPrefix + err.message);
    btn.disabled = false;
    btn.textContent = old;
  }
}

function renderThumbList(host, imgs, fls, onChange){
  if (!host) return;
  const parts = imgs.map((im, k) =>
    `<div class="thumb"><img src="${esc(im.url)}" alt=""><button data-k="img" data-i="${k}" title="移除">✕</button></div>`
  ).concat(fls.map((f, k) => {
    const ext = (f.original || f.name || '').split('.').pop()?.slice(0, 4) || 'FILE';
    return `<div class="thumb file" title="${esc(f.original || f.name)}"><span class="fext">${esc(ext)}</span><small>${esc(humanSize(f.size || 0))}</small><button data-k="file" data-i="${k}" title="移除">✕</button></div>`;
  }));
  host.innerHTML = parts.join('');
  host.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
    (b.dataset.k === 'img' ? imgs : fls).splice(+b.dataset.i, 1);
    renderThumbList(host, imgs, fls, onChange);
    onChange?.();
  }));
  onChange?.();
}

async function uploadTo(f, imgs, fls, onDone, onErr){
  try {
    const dataUrl = await readAsDataUrl(f);
    const isImage = f.type.startsWith('image/');
    const d = await api('POST', '/api/upload', isImage ? { dataUrl } : { dataUrl, filename: f.name });
    if (isImage) imgs.push({ path: d.path, url: d.url, name: f.name });
    else fls.push({ path: d.path, name: d.name, original: d.original || d.name, size: d.size || f.size });
    onDone();
    return true;
  } catch (e) {
    onErr(e);
    return false;
  }
}

function toast(msg){
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('on'), 1600);
}

function dialogError(form, msg = ''){
  let notice = form.querySelector('.dlg-error');
  if (!notice && msg) {
    notice = document.createElement('p');
    notice.className = 'dlg-error';
    notice.setAttribute('role', 'alert');
    form.querySelector('.dlg-foot').before(notice);
  }
  if (notice) notice.textContent = msg;
}

function askFields({ title, hint = '', fields = [], okText = '确定', danger = false } = {}) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.setAttribute('aria-label', title || '请输入');
    dlg.innerHTML = `<form class="dlg"><h2>${esc(title || '请输入')}</h2><div class="ask-fields dlg-content">${hint ? `<div class="hint">${esc(hint)}</div>` : ''}</div><div class="dlg-foot"><button type="button" data-cancel>取消</button><button type="submit" class="${danger ? 'btn--danger' : 'primary'}">${esc(okText)}</button></div></form>`;
    const form = dlg.querySelector('form'), body = dlg.querySelector('.ask-fields'), inputs = {};
    for (const f of fields) {
      const row = document.createElement('div');
      row.className = 'ask-field';
      let el;
      if (f.type === 'checkbox') {
        row.innerHTML = chkHtml('', esc(f.label || f.name));
        el = row.querySelector('input');
        el.checked = !!f.value;
      } else {
        const label = document.createElement('label');
        label.textContent = f.label || f.name;
        if (f.type === 'textarea') { el = document.createElement('textarea'); el.rows = f.rows || 4; }
        else if (f.type === 'select') {
          el = document.createElement('select');
          el.append(new Option('请选择', ''), ...f.options.map(c => new Option(c.label, c.id)));
        } else {
          el = document.createElement('input');
          el.type = f.type === 'number' ? 'number' : 'text';
          if (f.min !== undefined) el.min = f.min;
          if (f.max !== undefined) el.max = f.max;
        }
        el.required = !!f.required;
        if (f.value !== undefined && f.value !== null) el.value = String(f.value);
        if (f.placeholder) el.placeholder = f.placeholder;
        label.htmlFor = el.id = 'ask-' + f.name;
        row.append(label, el);
      }
      body.append(row);
      inputs[f.name] = el;
    }
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      try { dlg.close(); } catch {}
      dlg.remove();
      resolve(value);
    };
    dlg.querySelector('[data-cancel]').addEventListener('click', () => finish(null));
    form.addEventListener('submit', e => {
      e.preventDefault();
      const out = {};
      for (const f of fields) {
        out[f.name] = f.type === 'checkbox' ? inputs[f.name].checked
          : f.type === 'number' ? inputs[f.name].valueAsNumber : inputs[f.name].value;
      }
      finish(out);
    });
    dlg.addEventListener('close', () => finish(null));
    document.body.append(dlg);
    dlg.showModal();
    if (fields.length) inputs[fields[0].name].focus();
  });
}

const askText = (title, hint = '') =>
  askFields({ title, hint, fields: [{ name: 'value', label: title }] }).then(v => (v ? v.value : null));
const askConfirm = async (title, hint, okText) =>
  (await askFields({ title, hint, okText, danger: true })) !== null;

function ago(iso){
  if (!iso) return '';
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (d < 60) return '刚刚';
  if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
  if (d < 86400) return Math.floor(d / 3600) + ' 小时前';
  if (d < 86400 * 30) return Math.floor(d / 86400) + ' 天前';
  return new Date(iso).toLocaleDateString();
}

const authToken = () => (window.cabinet && window.cabinet.authToken) || '';
const authHeaders = () => { const t = authToken(); return t ? { 'x-cabinet-token': t } : {}; };
const imgUrl = p => !p ? '' : /^https?:/i.test(p) ? p : '/images/' + enc(String(p).split(/[\\/]/).pop());
const fileHref = name => authToken() ? '#' : '/files/' + enc(name);
const fileAttrs = name => authToken() ? ' data-file="' + esc(name) + '"' : ' target="_blank" rel="noopener"';

document.addEventListener('click', async (e) => {
  const el = e.target?.closest?.('[data-file]');
  if (!el) return;
  e.preventDefault();
  const name = el.getAttribute('data-file') || '';
  try {
    const r = await fetch('/files/' + enc(name), { headers: authHeaders() });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await r.blob());
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (err) {
    toast('附件打开失败：' + err.message);
  }
});

/* ---------------- 左下角状态条 ---------------- */
let backendName = '';

async function refreshSystemBox(){
  const sc = sidebarCounts(), state = $('#sysState'), sum = $('#sysSum');
  const { todo, doing } = sc.counts;
  if (state) state.textContent = navProject ? '当前项目' : '看板';
  if (sum) {
    sum.textContent = (todo || doing)
      ? [todo && todo + ' 待办', doing && doing + ' 进行中'].filter(Boolean).join(' · ')
      : '暂无进行中任务';
  }
  if (!backendName) {
    try {
      const up = Object.entries((await api('GET', '/api/backend')) || {}).filter(([, v]) => v).map(([k]) => k);
      backendName = up.length ? up[0] : 'none';
    } catch { backendName = 'unknown'; }
  }
  const model = String(store.settings?.model || '').replace(/^auto\//, '');
  if (sum) sum.title = model ? (backendName + ' · ' + model) : backendName;
  const fp = $('#sideFootPath');
  if (fp) { const v = String(store.build?.version || '').trim(); fp.textContent = v ? 'v' + v : ''; }
}

/* ---------------- 全局待决定列表 ---------------- */
const decisionInboxState = {
  items: [], reviews: [], error: '', loaded: false,
  ready: { decisions: false, reviews: false },
  errors: { decisions: '', reviews: '' },
  stale: { decisions: false, reviews: false },
  updatedAt: { decisions: 0, reviews: 0 }
};
const DECISION_INBOX_PAGE = 200;
const DECISION_INBOX_RENDER_STEP = 200;
const decisionInboxSeq = { decisions: 0, reviews: 0 };
const decisionInboxLoading = { decisions: null, reviews: null };
let decisionInboxRenderLimit = DECISION_INBOX_PAGE;
let decisionInboxSig = '';

const decisionInboxKindLabel = kind => kind === 'decisions' ? '决策' : '审理';
const decisionInboxCountUnknown = () => !decisionInboxState.ready.decisions || !decisionInboxState.ready.reviews;

function syncDecisionInboxBadge(){
  const s = decisionInboxState, cnt = $('#cntDecisions'), nav = $('#navDecisions');
  const failed = [s.errors.decisions && '决策：' + s.errors.decisions, s.errors.reviews && '审理：' + s.errors.reviews].filter(Boolean);
  const unknown = decisionInboxCountUnknown();
  if (cnt) {
    cnt.textContent = unknown ? '—' : String(s.items.length + s.reviews.length);
    cnt.title = unknown ? '待决定数量未知（部分数据未加载）'
      : failed.length ? '待决定数量可能已过期（' + failed.join('；') + '）' : '';
  }
  if (nav) {
    nav.title = unknown || failed.length
      ? '跨任务聚合的待决定事项 · ' + (unknown ? '部分数据未加载' : '数据可能已过期') + (failed.length ? '（' + failed.join('；') + '）' : '')
      : '跨任务聚合的待决定事项';
  }
}

function decisionInboxStatusHTML(){
  const s = decisionInboxState;
  return ['decisions', 'reviews'].map(kind => {
    if (!s.errors[kind]) return '';
    const msg = decisionInboxKindLabel(kind) + (s.ready[kind] ? '加载失败，显示上次数据（可能已过期）' : '加载失败，暂无可显示数据');
    return '<div class="dec-inbox-status" data-inbox-stale="' + kind + '" role="status">'
      + '<span>' + esc(msg) + (s.ready[kind] ? ' · 上次同步 ' + new Date(s.updatedAt[kind]).toLocaleTimeString('zh-CN') : '') + '<span class="dec-inbox-error"> · ' + esc(s.errors[kind]) + '</span></span>'
      + '<button type="button" class="mini-btn" data-inbox-retry="' + kind + '">重试</button></div>';
  }).join('');
}

function renderDecisionInbox(force = false){
  const s = decisionInboxState, host = $('#decInbox');
  if (!host) return;
  const sig = JSON.stringify([s.items, s.reviews, s.errors, s.ready, s.stale, s.loaded, decisionInboxRenderLimit]);
  if (!force && sig === decisionInboxSig) return;
  decisionInboxSig = sig;
  const shownReviews = s.reviews.slice(0, decisionInboxRenderLimit);
  const shownDecisions = s.items.slice(0, decisionInboxRenderLimit);
  const rows = [
    ...shownReviews.map(r =>
      `<button type="button" class="mini-btn dec-inbox-row" data-task="${esc(r.task_id)}" data-record="${esc(r.id)}" data-section="review">`
      + `<span class="dec-inbox-q">审理待确认：${esc([r.task_no, r.task_title || r.task_id].filter(Boolean).join(' · '))}</span>`
      + `<span class="dec-inbox-meta">${esc(r.project || '')} · ${esc(REVIEW_LABEL[r.status] || r.status)}${r.acceptance ? ' · 验收：' + esc(r.acceptance) : ''}</span></button>`),
    ...shownDecisions.map(d =>
      `<button type="button" class="mini-btn dec-inbox-row" data-task="${esc(d.task_id)}" data-record="${esc(d.id)}" data-section="decisions">`
      + `<span class="dec-inbox-q">${esc(d.question)}</span>`
      + `<span class="dec-inbox-meta">${esc([d.task_no, d.task_title, d.project].filter(Boolean).join(' · '))} · ${esc(DECISION_LABEL[d.status] || d.status)} · ${esc(d.next_action || '')} · ${esc(ago(d.created_at))}</span>`
      + (d.duplicate_count > 1 ? `<span class="dec-inbox-meta">合并 ${d.duplicate_count} 条重复决策</span>` : '') + '</button>')
  ];
  const remaining = (s.reviews.length - shownReviews.length) + (s.items.length - shownDecisions.length);
  const more = remaining ? `<div class="dec-inbox-more"><button type="button" class="mini-btn" data-inbox-more>显示更多（剩余 ${remaining} 条）</button></div>` : '';
  const empty = !rows.length
    ? `<div class="dr-empty">${!s.loaded && !s.error ? '正在加载待决定事项…' : decisionInboxCountUnknown() || s.error ? '暂时没有可显示的事项' : '没有待决定事项'}</div>` : '';
  host.innerHTML = decisionInboxStatusHTML() + (rows.length ? rows.join('') : empty) + more;
  host.querySelectorAll('[data-task]').forEach(row => row.addEventListener('click', () => {
    $('#decDlg')?.close();
    drOpen(row.dataset.task, {
      section: row.dataset.section,
      record: row.dataset.section === 'review' && s.reviews.find(r => r.id === row.dataset.record)?.usage?.autopilot ? undefined : row.dataset.record,
      opener: $('#navDecisions')
    });
  }));
  host.querySelectorAll('[data-inbox-retry]').forEach(btn => btn.addEventListener('click', async () => {
    btn.disabled = true; btn.textContent = '重试中…'; decisionInboxSig = '';
    await loadDecisionInbox(btn.dataset.inboxRetry, true);
  }));
  host.querySelectorAll('[data-inbox-more]').forEach(btn => btn.addEventListener('click', () => {
    const shown = host.querySelectorAll('.dec-inbox-row').length;
    decisionInboxRenderLimit += DECISION_INBOX_RENDER_STEP;
    renderDecisionInbox(true);
    host.querySelectorAll('.dec-inbox-row')[shown]?.focus({ preventScroll: true });
  }));
}

async function loadDecisionInboxPart(kind, fresh = false){
  if (!fresh && decisionInboxLoading[kind]) return decisionInboxLoading[kind];
  const task = (async () => {
    const seq = ++decisionInboxSeq[kind], s = decisionInboxState;
    const listKey = kind === 'decisions' ? 'items' : 'reviews';
    const base = kind === 'decisions' ? '/api/decisions/open' : '/api/reviews/open';
    try {
      const collected = [], seen = new Set();
      const append = list => {
        for (const item of list) {
          if (item?.id != null) { if (seen.has(item.id)) throw new Error('分页数据重复'); seen.add(item.id); }
          collected.push(item);
        }
      };
      let offset = 0, snapshot = '', total = null;
      for (;;) {
        const first = offset === 0;
        const r = await api('GET', first ? base : `${base}?offset=${offset}&snapshot=${enc(snapshot)}`, undefined, AbortSignal.timeout(8000));
        if (seq !== decisionInboxSeq[kind]) return;
        const list = kind === 'decisions' ? r.items : r.reviews;
        if (!Array.isArray(list)) throw new Error('返回格式异常');
        const paged = ['total', 'snapshot', 'nextOffset'].some(k => Object.prototype.hasOwnProperty.call(r, k));
        if (first && !paged) { append(list); break; }
        if (typeof r.snapshot !== 'string' || !r.snapshot) throw new Error('分页快照缺失');
        if (!Number.isSafeInteger(r.total) || r.total < 0) throw new Error('分页总数异常');
        if (snapshot && r.snapshot !== snapshot) throw new Error('数据在加载期间已变化，请手动重试');
        if (total !== null && r.total !== total) throw new Error('分页总数发生变化，请手动重试');
        snapshot = r.snapshot; total = r.total;
        append(list);
        if (collected.length > total) throw new Error('分页数据超出总数');
        if (collected.length === total) { if (r.nextOffset !== null) throw new Error('分页偏移异常'); break; }
        if (!list.length) throw new Error('分页返回空页');
        if (r.nextOffset !== collected.length) throw new Error('分页偏移异常');
        offset = r.nextOffset;
      }
      if (seq !== decisionInboxSeq[kind]) return;
      s[listKey] = collected; s.errors[kind] = ''; s.ready[kind] = true; s.stale[kind] = false; s.updatedAt[kind] = Date.now();
    } catch (err) {
      if (seq !== decisionInboxSeq[kind]) return;
      const conflict = err?.status === 409 || /snapshot|conflict|快照|已变化/i.test(String(err?.code || '') + ' ' + String(err?.message || ''));
      s.errors[kind] = conflict ? '数据在加载期间已变化，请手动重试' : String(err?.message || '加载失败');
      s.stale[kind] = s.ready[kind];
    }
  })();
  decisionInboxLoading[kind] = task;
  try { return await task; } finally { if (decisionInboxLoading[kind] === task) decisionInboxLoading[kind] = null; }
}

function publishDecisionInbox(){
  const s = decisionInboxState;
  s.error = [s.errors.decisions && '决策：' + s.errors.decisions, s.errors.reviews && '审理：' + s.errors.reviews].filter(Boolean).join('；');
  s.loaded = (s.ready.decisions || !!s.errors.decisions) && (s.ready.reviews || !!s.errors.reviews);
  syncDecisionInboxBadge(); renderDecisionInbox(); renderWorkspace();
}

async function loadDecisionInbox(kind, fresh = false){
  const kinds = kind === 'decisions' || kind === 'reviews' ? [kind] : ['decisions', 'reviews'];
  await Promise.all(kinds.map(async part => { await loadDecisionInboxPart(part, fresh); publishDecisionInbox(); }));
  return decisionInboxState;
}

const syncAfterDecision = () => Promise.allSettled([refresh(), loadDecisionInbox(undefined, true)]);

$('#navDecisions')?.addEventListener('click', async () => { renderDecisionInbox(true); $('#decDlg')?.showModal(); await loadDecisionInbox(); });
$('#navDecisions')?.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } });
$('#decClose')?.addEventListener('click', () => $('#decDlg')?.close());

/* ---------------- 侧栏收起与导航 ---------------- */
const LS_SIDE = 'ti.sideCollapsed';
let collapsedSide = false;

function setSidebar(collapsed){
  collapsedSide = !!collapsed;
  $('#app').classList.toggle('side-collapsed', collapsedSide);
  localStorage.setItem(LS_SIDE, collapsedSide ? '1' : '0');
  const btn = $('#sideToggle');
  if (btn) btn.title = collapsedSide ? '展开侧栏' : '收起侧栏';
}
$('#sideToggle')?.addEventListener('click', () => setSidebar(!collapsedSide));

let navView = location.hash === '#board' ? 'board' : 'home';
let navFilter = 'all';
let navProject = '';
const INBOX = '默认';
const isInbox = p => p === INBOX;

function inView(t, opt){
  const view = opt?.view ?? navView, proj = opt?.project ?? navProject;
  if (view !== 'board') return t.board_view === view;
  if (isInbox(proj)) return t.board_view === 'inbox';
  return t.board_view === 'board' && (!proj || t.project === proj);
}

function sidebarCounts(){
  const tasks = store.tasks || [];
  const n = (view, status, proj) => tasks.filter(t => inView(t, { view, project: proj }) && (!status || t.status === status)).length;
  const c = { todo: n('board', 'todo', navProject), doing: n('board', 'doing', navProject), done: n('board', 'done', navProject) };
  return { counts: c, total: c.todo + c.doing + c.done, draft: n('clarify', null, ''), archived: n('archived', null, '') };
}

function renderSidebar(){
  const sc = sidebarCounts(), tasks = store.tasks || [];
  const set = (id, v) => { const el = $('#' + id); if (el) el.textContent = v; };
  set('cntAll', sc.total); set('cntTodo', sc.counts.todo); set('cntDoing', sc.counts.doing);
  set('cntDone', sc.counts.done); set('cntDraft', sc.draft); set('cntArchNum', sc.archived);

  document.querySelectorAll('#navMenu .nav-link[data-view], #navMenu .nav-link[data-filter]').forEach(el => {
    el.classList.toggle('active', el.dataset.view ? navView === el.dataset.view : navView === 'board' && el.dataset.filter === navFilter);
  });
  const statusMore = $('#navStatusMore');
  if (statusMore && navView === 'board' && ['todo', 'doing', 'done'].includes(navFilter)) statusMore.open = true;
  const archive = $('#cntArch');
  archive.classList.toggle('active', navView === 'archived');
  archive.setAttribute('aria-pressed', String(navView === 'archived'));

  const host = $('#navProjects');
  if (!host) return;
  host.innerHTML = (store.projects || []).map(p => {
    const inbox = isInbox(p.name);
    const n = tasks.filter(t => inView(t, { view: 'board', project: p.name })).length;
    const initial = (p.name || '?').trim().slice(0, 1).toUpperCase();
    const ico = inbox
      ? '<svg class="ico-folder" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M3 13h4l1.5 2.5h7L17 13h4"/><path d="M5.2 5.6h13.6l2.2 7.4v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4z"/></svg>'
      : '<svg class="ico-folder" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
    return `<div class="nav-link${navProject === p.name ? ' active' : ''}${inbox ? ' nav-link--inbox proj-fixed' : ''}" data-proj="${esc(p.name)}" data-pid="${esc(p.id)}" title="${esc(inbox ? '未分配收件筐：还没定项目的任务落在这里' : p.name)}"${inbox ? '' : ' draggable="true"'}><span class="name">${ico}<span class="ico-initial">${esc(initial)}</span><span class="ico-text">${esc(p.name)}</span>${inbox ? '<span class="nav-sub">未分配</span>' : ''}</span><span class="cnt">${n}</span></div>`;
  }).join('') || '<div class="nav-link" style="color:var(--text-3)">（暂无项目）</div>';

  host.querySelectorAll('[data-proj]').forEach(el => el.addEventListener('click', () => {
    const name = el.dataset.proj;
    navProject = navProject === name ? '' : name;
    if (typeof dockProjectOverride !== 'undefined') dockProjectOverride = null;
    navView = 'board';
    navFilter = navProject ? 'all' : navFilter;
    syncFilterUI(); render(); renderSidebar();
  }));
  bindProjectDrag();
  if (typeof syncDockProject === 'function') syncDockProject();
}

/* ---------------- 侧栏项目拖拽排序 ---------------- */
const PROJ_DRAG_SLOP = 4;
let projDrag = null;

function bindProjectDrag(){
  const host = $('#navProjects');
  if (!host) return;
  host.querySelectorAll('[data-proj][draggable="true"]').forEach(el => {
    el.addEventListener('mousedown', e => { if (e.button === 0) projDrag = { el, x: e.clientX, y: e.clientY, id: el.dataset.pid, armed: false }; });
    el.addEventListener('dragstart', e => {
      if (!projDrag || projDrag.el !== el || !projDrag.armed) { e.preventDefault(); return; }
      e.dataTransfer.setData('text/plain', el.dataset.pid);
      e.dataTransfer.effectAllowed = 'move';
      el.classList.add('proj-drag');
    });
    el.addEventListener('dragend', () => { el.classList.remove('proj-drag'); clearProjDrop(); projDrag = null; });
  });
  if (!bindProjectDrag.bound) {
    bindProjectDrag.bound = true;
    document.addEventListener('mousemove', e => {
      if (projDrag && !projDrag.armed && Math.hypot(e.clientX - projDrag.x, e.clientY - projDrag.y) > PROJ_DRAG_SLOP) projDrag.armed = true;
    });
    document.addEventListener('mouseup', () => { if (projDrag && !projDrag.armed) projDrag = null; });
  }
  host.querySelectorAll('[data-proj]').forEach(el => {
    const fixed = el.classList.contains('proj-fixed');
    el.addEventListener('dragover', e => {
      if (fixed) { e.dataTransfer.dropEffect = 'none'; return; }
      if (!projDrag?.armed) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      clearProjDrop();
      const r = el.getBoundingClientRect();
      el.classList.add('proj-drop');
      el.dataset.drop = e.clientY > r.top + r.height / 2 ? 'after' : 'before';
    });
    el.addEventListener('dragleave', () => { el.classList.remove('proj-drop'); delete el.dataset.drop; });
    el.addEventListener('drop', async e => {
      if (fixed) return;
      const movedId = e.dataTransfer.getData('text/plain') || projDrag?.id;
      if (!movedId) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      clearProjDrop();
      await reorderProject(movedId, el.dataset.pid, e.clientY > r.top + r.height / 2);
    });
  });
  host.addEventListener('mouseup', () => { projDrag = null; });
}

function clearProjDrop(){
  document.querySelectorAll('#navProjects .proj-drop').forEach(el => { el.classList.remove('proj-drop'); delete el.dataset.drop; });
}

async function reorderProject(movedId, targetId, after){
  const list = (store.projects || []).slice();
  const from = list.findIndex(p => p.id === movedId);
  if (from < 0) return;
  const [moved] = list.splice(from, 1);
  let to = list.findIndex(p => p.id === targetId);
  if (to < 0) return;
  list.splice(after ? to + 1 : to, 0, moved);
  list.sort((a, b) => (isInbox(a.name) ? -1 : 0) - (isInbox(b.name) ? -1 : 0));
  store.projects = list;
  renderSidebar();
  try {
    const r = await api('POST', '/api/projects/reorder', { ids: list.filter(p => !isInbox(p.name)).map(p => p.id) });
    if (r.projects) { store.projects = r.projects; renderSidebar(); }
  } catch (e) { toast('排序没存上：' + e.message); await refresh(); }
}

/* ---------------- 项目选择浮层 & 关系浮层 ---------------- */
let pickerEl = null, pickerTaskId = null;
const normName = s => String(s == null ? '' : s).trim().toLowerCase();

function findProjectByName(name){
  const k = normName(name);
  if (!k) return null;
  return (store.projects || []).find(p => normName(p.name) === k || (p.aliases || []).some(a => normName(a) === k)) || null;
}

function closePicker(){ if (pickerEl) { pickerEl.remove(); pickerEl = null; } pickerTaskId = null; }

function projectPicker(taskId, anchor){
  closePicker();
  pickerTaskId = taskId;
  const wrap = document.createElement('div');
  wrap.className = 'sel-menu picker';
  wrap.innerHTML = '<input class="picker-in" placeholder="搜项目，或输入新名字回车新建" autocomplete="off" spellcheck="false" aria-label="选项目"><div class="picker-list" role="listbox"></div>';
  document.body.appendChild(wrap);
  pickerEl = wrap;
  const input = wrap.querySelector('.picker-in'), list = wrap.querySelector('.picker-list');
  let hot = 0;

  const rows = () => {
    const q = normName(input.value);
    return (store.projects || [])
      .filter(p => !q || normName(p.name).includes(q) || (p.aliases || []).some(a => normName(a).includes(q)))
      .map(p => ({ name: p.name, count: Number(p.taskCount || 0) }));
  };
  const newName = () => input.value.trim();

  function render(){
    const items = rows(), nn = newName(), exists = !!findProjectByName(nn);
    list.innerHTML = items.map((p, i) =>
      `<div class="sel-opt${i === hot ? ' hot' : ''}" role="option" data-name="${esc(p.name)}"><span>${esc(p.name)}</span><span class="sub">${p.count}</span></div>`).join('')
      + (items.length ? '' : '<div class="sel-empty">没有匹配的项目</div>')
      + (nn && !exists ? `<div class="sel-opt picker-new" role="option" data-new="1"><span>+ 新建「${esc(nn)}」</span></div>` : '');
    hot = Math.min(hot, Math.max(0, items.length - 1));
  }

  async function choose(name){
    const nn = String(name || '').trim();
    if (!nn) return;
    const hit = findProjectByName(nn);
    try {
      const p = hit || await api('POST', '/api/projects', { name: nn });
      await api('PATCH', '/api/tasks/' + enc(pickerTaskId), { project_id: p.id, project: p.name, needs_project: false });
      closePicker(); await refresh(); toast('已归到 ' + p.name);
    } catch (e) { toast('失败：' + e.message); }
  }

  input.addEventListener('input', () => { hot = 0; render(); });
  input.addEventListener('keydown', e => {
    const items = rows();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      hot = (hot + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render(); list.querySelector('.sel-opt.hot')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const nn = newName();
      if (items.length) choose(items[Math.min(hot, items.length - 1)].name);
      else if (nn && !findProjectByName(nn)) choose(nn);
    } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(); }
  });
  list.addEventListener('click', e => {
    const opt = e.target.closest('.sel-opt');
    if (opt) choose(opt.dataset.new ? newName() : opt.dataset.name);
  });
  render();
  placeFloat(wrap, anchor);
  input.focus();
}

let relEl = null;

function closeRel(){
  if (relEl) {
    const layer = relEl; relEl = null;
    if (layer instanceof HTMLDialogElement) layer.close();
    layer.remove();
  }
  document.querySelectorAll('.tag.rel.open').forEach(el => el.classList.remove('open'));
}

const REL_KIND_LABEL = { merge_parent: '合并来源', split_of: '拆出去的', parent: '子项', depends_on: '依赖' };

function relRowsHTML(links, selfId){
  const byKind = new Map();
  for (const l of links) { (byKind.get(l.kind) || byKind.set(l.kind, []).get(l.kind)).push(l); }
  const out = [];
  for (const [kind, list] of byKind) {
    out.push('<div class="link-cap">' + esc(REL_KIND_LABEL[kind] || kind) + ' ' + list.length + '</div>');
    for (const l of list) {
      const other = (l.from_id === selfId ? l.to : l.from) || {};
      out.push(`<div class="sel-opt" role="option" tabindex="0" data-goto="${esc(other.id)}"><span>${esc(other.title || other.id)}</span><span class="sub">${esc(STATUS_LABEL[other.status] || other.status || '')}</span></div>`);
    }
  }
  return out.join('');
}

async function openFloatList(anchor, url, renderFn){
  closeRel(); closePicker();
  const wrap = document.createElement('div');
  wrap.className = 'sel-menu links-pick';
  wrap.innerHTML = '<div class="link-list"><div class="sel-empty">读取中…</div></div>';
  document.body.appendChild(wrap);
  relEl = wrap;
  anchor.classList.add('open');
  const list = wrap.querySelector('.link-list');
  try {
    list.innerHTML = renderFn(await api('GET', url));
  } catch (e) {
    list.innerHTML = '<div class="sel-empty">读不到：' + esc(e.message) + '</div>';
    return;
  }
  const jump = e => {
    const row = e.target.closest('[data-goto]');
    if (!row) return;
    closeRel(); drOpen(row.dataset.goto);
  };
  list.addEventListener('click', jump);
  list.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jump(e); } });
  placeFloat(wrap, anchor);
}

const relPicker = (taskId, anchor) => openFloatList(anchor, '/api/tasks/' + enc(taskId) + '/links',
  data => (relRowsHTML(data.asFrom || [], taskId) + relRowsHTML(data.asTo || [], taskId)) || '<div class="sel-empty">没有关系记录</div>');

function bindNavViews(){
  for (const el of document.querySelectorAll('#navMenu .nav-link:not(button):not(#navDecisions)')) {
    el.setAttribute('role', 'button'); el.tabIndex = 0;
    el.setAttribute('aria-label', el.querySelector('.ico-text').textContent);
    el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); } });
  }
  const go = view => {
    navView = view;
    if (navView === 'home') navFilter = 'all';
    navProject = ''; dockProjectOverride = null;
    syncFilterUI(); render(); renderSidebar();
  };
  document.querySelectorAll('#navMenu .nav-link[data-view]').forEach(el => el.addEventListener('click', () => go(el.dataset.view)));
  $('#cntArch')?.addEventListener('click', () => go(navView === 'archived' ? 'board' : 'archived'));
}
