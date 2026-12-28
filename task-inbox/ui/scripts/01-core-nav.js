const COLS = [
  { key:'todo',  label:'未开始', color:'var(--todo)' },
  { key:'doing', label:'进行中', color:'var(--doing)' },
  { key:'done',  label:'已完成', color:'var(--done)' }
];
const PRI_LABEL = { p0:'P0 阻塞', p1:'P1 紧急', p2:'P2 常规', p3:'P3 低', p4:'P4 待定' };
// 优先级用的是**一对** token：文字色 + 同族的浅底。
// 以前这里只存文字色，底色靠 `'var(--p3)' + '22'` 拼——那是无效颜色
// （var() 后面接十六进制透明度不是合法语法），浏览器整条丢掉，
// 结果每个优先级标签都是透明底压在卡片上，浅色文字几乎看不见。
// 现在两件事都走 token，色值只在 :root 定义一次。
const PRI_INK = { p0:'var(--p0)', p1:'var(--p1)', p2:'var(--p2)', p3:'var(--p3)', p4:'var(--p4)' };
const PRI_SOFT = { p0:'var(--p0-soft)', p1:'var(--p1-soft)', p2:'var(--p2-soft)', p3:'var(--p3-soft)', p4:'var(--p4-soft)' };
// 卡片左边条仍然只要一个"色" —— 条没有文字，用 ink 就够
const PRI_COLOR = PRI_INK;
const KIND_LABEL = { text:'文字', image:'图片', image_text:'图文', link:'链接', file:'附件', mixed:'混合' };
const STATUS_LABEL = { todo:'未开始', doing:'进行中', done:'已完成' };
// 阶段 1A：Agent 会话。状态文案只做展示，判断逻辑在后端 ——
// 卡片上不出现「75%」这种没有可信来源的进度。
const AGENT_ROLE_LABEL = { plan:'规划', dev:'开发', review:'审阅', test:'测试', verification:'查证' };
const DECISION_LABEL = { pending:'待决定', needs_evidence:'待补证', deferred:'已暂缓',
  resolved:'已确认', cancelled:'已取消', superseded:'已过期' };
const REVIEW_LABEL = { waiting_decision:'待验收', blocked:'审理受阻', paused:'审理已暂停',
  running:'审理中', closed:'已结案', cancelled:'已取消', superseded:'已过期' };
const AGENT_STATUS_LABEL = { idle:'空闲', busy:'执行中', unknown:'待核对', unavailable:'不可用' };
const TURN_STATUS_LABEL = {
  queued:'排队中', running:'执行中', completed:'已完成',
  failed:'失败', interrupted:'已停止', unknown:'待核对'
};


const SOLO = new URLSearchParams(location.search).has('solo');
const LS_W = 'ti.captureWidth';

let store = { projects:['默认'], tasks:[], counts:{}, total:0 };
// 项目筛选只有一份状态（navProject）。filters 里不放 project ——
// 两份状态一定会出现「侧栏高亮 A、下拉写着 B」。
let filters = { priority:'', category:'' };

const $ = s => document.querySelector(s);

function esc(s){
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]
  ));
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

/* 桌面端没有 window.prompt：需要输入的地方统一用页面内 dialog。 */
function askFields({ title, hint = '', fields = [], okText = '确定', danger = false } = {}) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    const form = document.createElement('form');
    form.className = 'dlg';
    dlg.setAttribute('aria-label', title || '请输入');
    const h = document.createElement('h2');
    h.textContent = title || '请输入';
    form.append(h);
    const body = document.createElement('div');
    body.className = 'ask-fields dlg-content';
    if (hint) {
      const p = document.createElement('div');
      p.className = 'hint';
      p.textContent = hint;
      body.append(p);
    }
    const inputs = {};
    for (const f of fields) {
      const row = document.createElement('div');
      row.className = 'ask-field';
      const label = document.createElement('label');
      label.textContent = f.label || f.name;
      let el;
      if (f.type === 'textarea') {
        el = document.createElement('textarea');
        el.rows = f.rows || 4;
      } else if (f.type === 'select') {
        el = document.createElement('select');
        el.append(new Option('请选择', ''));
        for (const choice of f.options) el.append(new Option(choice.label,choice.id));
      } else if (f.type === 'checkbox') {
        el = document.createElement('input');
        el.type = 'checkbox';
        el.checked = !!f.value;
        const line = document.createElement('label');
        line.className = 'chk';
        line.innerHTML = '<span class="box" aria-hidden="true"></span>';
        line.prepend(el);
        line.append(document.createTextNode(f.label || f.name));
        row.append(line);
        body.append(row);
        inputs[f.name] = el;
        continue;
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
      body.append(row);
      inputs[f.name] = el;
    }
    form.append(body);
    const foot = document.createElement('div');
    foot.className = 'dlg-foot';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.className = danger ? 'btn--danger' : 'primary';
    ok.textContent = okText;
    foot.append(cancel, ok);
    form.append(foot);
    dlg.append(form);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { dlg.close(); } catch { /* 已关 */ }
      dlg.remove();
      resolve(value);
    };
    cancel.addEventListener('click', () => finish(null));
    form.addEventListener('submit', e => {
      e.preventDefault();
      const out = {};
      for (const f of fields) {
        out[f.name] = f.type === 'checkbox' ? inputs[f.name].checked
          : f.type === 'number' ? inputs[f.name].valueAsNumber
            : inputs[f.name].value;
      }
      finish(out);
    });
    dlg.addEventListener('close', () => finish(null));
    document.body.append(dlg);
    dlg.showModal();
    const first = fields.length ? inputs[fields[0].name] : null;
    if (first) first.focus();
  });
}

function askText(title, hint = '') {
  return askFields({ title, hint, fields: [{ name: 'value', label: title }] })
    .then((v) => (v ? v.value : null));
}

async function askConfirm(title, hint, okText) {
  return (await askFields({ title, hint, okText, danger: true })) !== null;
}

function ago(iso){
  if(!iso) return '';
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (d < 60) return '刚刚';
  if (d < 3600) return Math.floor(d/60) + ' 分钟前';
  if (d < 86400) return Math.floor(d/3600) + ' 小时前';
  if (d < 86400*30) return Math.floor(d/86400) + ' 天前';
  return new Date(iso).toLocaleDateString();
}

function authToken(){
  return (window.cabinet && window.cabinet.authToken) || '';
}

function authHeaders(){
  const t = authToken();
  return t ? { 'x-cabinet-token': t } : {};
}

function imgUrl(p){
  if (!p) return '';
  if (/^https?:/i.test(p)) return p;
  const name = String(p).split(/[\\/]/).pop();
  return '/images/' + encodeURIComponent(name);
}

// 附件链接：桌面模式靠一次认证后的 HttpOnly Cookie 也打不开新窗口（导航被限制），
// 所以改成点击后带 Header 拉取再下载；浏览器模式保持原来的新窗口打开。
function fileHref(name){
  return authToken() ? '#' : '/files/' + encodeURIComponent(name);
}

function fileAttrs(name){
  if (!authToken()) return ' target="_blank" rel="noopener"';
  return ' data-file="' + esc(name) + '"';
}

// 桌面模式的附件下载：Header 带凭据，URL 里不出现 token。
document.addEventListener('click', async (e) => {
  const el = e.target && e.target.closest ? e.target.closest('[data-file]') : null;
  if (!el) return;
  e.preventDefault();
  const name = el.getAttribute('data-file') || '';
  try {
    const r = await fetch('/files/' + encodeURIComponent(name), { headers: authHeaders() });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (err) {
    toast('附件打开失败：' + err.message);
  }
});

/* ---------------- 左下角状态条 ----------------
   以前这里是 150px 高的卡：标题、大号文案、模型名、七段进度条、整行设置按钮。
   三件事都在重复 navMenu 已经说过的数字（待办/进行中/总数），进度条在
   13 条任务时只有 2 段亮着，看不出任何趋势。现在压成一条：
   状态灯 + 一句话 + 齿轮。信息没丢（数字在导航行上），纵向省下约 110px。 */

let backendName = '';

async function refreshSystemBox(){
  const set = (id, v) => { const el = $('#' + id); if (el) el.textContent = v; };

  // 状态灯 + 一句话。文案只保留「现在要不要动手」这一层判断。
  // 数字从 sidebarCounts() 来，和上面导航行是同一份 —— 以前这里读后端的
  // store.counts，于是底部写「2 待办」而导航行写「9」，同一个面板两个答案。
  const sc = sidebarCounts();
  const state = $('#sysState');
  const sum = $('#sysSum');
  const todo = sc.counts.todo, doing = sc.counts.doing;
  if (state) state.textContent = navProject ? '当前项目' : '看板';
  if (sum) {
    if (todo || doing) {
      sum.textContent = (todo ? todo + ' 待办' : '')
        + (todo && doing ? ' · ' : '')
        + (doing ? doing + ' 进行中' : '');
    } else sum.textContent = '暂无进行中任务';
  }

  // 模型通道：探一次就缓存。它现在只在 tooltip 里出现 ——
  // 侧栏那行宽度放不下「backend · model」，硬塞会把汇总挤掉
  if (!backendName) {
    try {
      const b = await api('GET', '/api/backend');
      const up = Object.entries(b || {}).filter(([, v]) => v).map(([k]) => k);
      backendName = up.length ? up[0] : 'none';
    } catch { backendName = 'unknown'; }
  }
  const st = store.settings || {};
  const model = String(st.model || '').replace(/^auto\//, '');
  if (sum) sum.title = model ? (backendName + ' · ' + model) : backendName;

  // 底部只留版本号。
  // 以前写的是「26 条任务 / SQLite」：条数在「全部任务」那行已经有同一个数字，
  // 存储引擎是实现细节 —— 两样都是给开发者看的，不该占用户的位置。
  // 版本号本身有用：看到 v0.2.0 就知道装的是哪一版，排查时第一个问的就是它。
  const fp = $('#sideFootPath');
  if (fp) {
    const v = String(store.build?.version || '').trim();
    fp.textContent = v ? 'v' + v : '';
  }
}

/* 2B：全局待决定列表。只聚合，不复制 Decision。
   决策与审理两个接口各自加载、各自失败：一个挂了只影响自己，
   旧数据保留并标记可能过期；数量未知时显示「—」，不把失败当 0。 */
const decisionInboxState = {
  items: [],
  reviews: [],
  error: '',
  loaded: false,
  // 拆分加载的附加状态，首页可按需读取：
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

function decisionInboxKindLabel(kind){
  return kind === 'decisions' ? '决策' : '审理';
}

function decisionInboxCountUnknown(){
  return !decisionInboxState.ready.decisions || !decisionInboxState.ready.reviews;
}

function syncDecisionInboxBadge(){
  const s = decisionInboxState;
  const cnt = $('#cntDecisions');
  const nav = $('#navDecisions');
  const failed = [
    s.errors.decisions ? '决策：' + s.errors.decisions : '',
    s.errors.reviews ? '审理：' + s.errors.reviews : ''
  ].filter(Boolean);
  const unknown = decisionInboxCountUnknown();
  if (cnt) {
    cnt.textContent = unknown ? '—' : String(s.items.length + s.reviews.length);
    cnt.title = unknown ? '待决定数量未知（部分数据未加载）'
      : failed.length ? '待决定数量可能已过期（' + failed.join('；') + '）' : '';
  }
  if (nav) {
    nav.title = unknown || failed.length
      ? '跨任务聚合的待决定事项 · ' + (unknown ? '部分数据未加载' : '数据可能已过期')
        + (failed.length ? '（' + failed.join('；') + '）' : '')
      : '跨任务聚合的待决定事项';
  }
}

function decisionInboxStatusHTML(){
  const s = decisionInboxState;
  return ['decisions', 'reviews'].map(kind => {
    if (!s.errors[kind]) return '';
    const msg = s.ready[kind]
      ? decisionInboxKindLabel(kind) + '加载失败，显示上次数据（可能已过期）'
      : decisionInboxKindLabel(kind) + '加载失败，暂无可显示数据';
    return '<div class="dec-inbox-status" data-inbox-stale="' + kind + '" role="status">'
      + '<span>' + esc(msg) + (s.ready[kind] ? ' · 上次同步 ' + new Date(s.updatedAt[kind]).toLocaleTimeString('zh-CN') : '') + '<span class="dec-inbox-error"> · ' + esc(s.errors[kind]) + '</span></span>'
      + '<button type="button" class="mini-btn" data-inbox-retry="' + kind + '">重试</button></div>';
  }).join('');
}

function renderDecisionInbox(force = false){
  const s = decisionInboxState;
  const host = $('#decInbox');
  if (!host) return;
  const sig = JSON.stringify([s.items, s.reviews, s.errors, s.ready, s.stale, s.loaded, decisionInboxRenderLimit]);
  if (!force && sig === decisionInboxSig) return;
  decisionInboxSig = sig;
  // 上千条时只渲染首批，其余由「显示更多」追加；决策与审理各自保留首批，
  // 避免先加载完的审理把决策挤到很后面。
  const shownReviews = s.reviews.slice(0, decisionInboxRenderLimit);
  const shownDecisions = s.items.slice(0, decisionInboxRenderLimit);
  const reviewRows = shownReviews.map(r =>
    '<button type="button" class="mini-btn dec-inbox-row" data-task="' + esc(r.task_id)
    + '" data-record="' + esc(r.id) + '" data-section="review">'
    + '<span class="dec-inbox-q">审理待确认：' + esc([r.task_no, r.task_title || r.task_id].filter(Boolean).join(' · ')) + '</span>'
    + '<span class="dec-inbox-meta">' + esc(r.project || '') + ' · ' + esc(REVIEW_LABEL[r.status] || r.status)
    + (r.acceptance ? ' · 验收：' + esc(r.acceptance) : '')
    + '</span></button>');
  const decisionRows = shownDecisions.map(d =>
    '<button type="button" class="mini-btn dec-inbox-row" data-task="' + esc(d.task_id)
    + '" data-record="' + esc(d.id) + '" data-section="decisions">'
    + '<span class="dec-inbox-q">' + esc(d.question) + '</span>'
    + '<span class="dec-inbox-meta">' + esc([d.task_no,d.task_title,d.project].filter(Boolean).join(' · '))
    + ' · ' + esc(DECISION_LABEL[d.status] || d.status) + ' · ' + esc(d.next_action || '') + ' · ' + esc(ago(d.created_at)) + '</span>'
    + (d.duplicate_count > 1 ? '<span class="dec-inbox-meta">合并 ' + d.duplicate_count + ' 条重复决策</span>' : '')
    + '</button>');
  const rows = [...reviewRows, ...decisionRows];
  const remaining = (s.reviews.length - shownReviews.length) + (s.items.length - shownDecisions.length);
  const more = remaining
    ? '<div class="dec-inbox-more"><button type="button" class="mini-btn" data-inbox-more>显示更多（剩余 ' + remaining + ' 条）</button></div>'
    : '';
  const empty = !rows.length
    ? (!s.loaded && !s.error
      ? '<div class="dr-empty">正在加载待决定事项…</div>'
      : decisionInboxCountUnknown() || s.error
        ? '<div class="dr-empty">暂时没有可显示的事项</div>'
        : '<div class="dr-empty">没有待决定事项</div>')
    : '';
  host.innerHTML = decisionInboxStatusHTML() + (rows.length ? rows.join('') : empty) + more;
  host.querySelectorAll('[data-task]').forEach(row => {
    row.addEventListener('click', () => {
      $('#decDlg')?.close();
      drOpen(row.dataset.task, { section: row.dataset.section, record: row.dataset.section === 'review' && s.reviews.find(r => r.id === row.dataset.record)?.usage?.autopilot
          ? undefined : row.dataset.record, opener: $('#navDecisions') });
    });
  });
  host.querySelectorAll('[data-inbox-retry]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const kind = btn.dataset.inboxRetry;
      btn.disabled = true;
      btn.textContent = '重试中…';
      decisionInboxSig = '';
      await loadDecisionInbox(kind, true);
    });
  });
  host.querySelectorAll('[data-inbox-more]').forEach(btn => {
    btn.addEventListener('click', () => {
      const shown = host.querySelectorAll('.dec-inbox-row').length;
      decisionInboxRenderLimit += DECISION_INBOX_RENDER_STEP;
      renderDecisionInbox(true);
      host.querySelectorAll('.dec-inbox-row')[shown]?.focus({preventScroll:true});
    });
  });
}

async function loadDecisionInboxPart(kind, fresh = false){
  if (!fresh && decisionInboxLoading[kind]) return decisionInboxLoading[kind];
  const task = (async () => {
    const seq = ++decisionInboxSeq[kind];
    const s = decisionInboxState;
    const listKey = kind === 'decisions' ? 'items' : 'reviews';
    const base = kind === 'decisions' ? '/api/decisions/open' : '/api/reviews/open';
    try {
      // 全量分页先收在本地数组里，最后一页成功后再一次性发布；
      // 任一步失败都保留上一次完整数据，重试从 offset=0 重新取快照。
      const collected = [];
      const seen = new Set();
      const append = list => {
        for (const item of list) {
          const id = item && item.id;
          if (id != null) {
            if (seen.has(id)) throw new Error('分页数据重复');
            seen.add(id);
          }
          collected.push(item);
        }
      };
      let offset = 0;
      let snapshot = '';
      let total = null;
      for (;;) {
        const first = offset === 0;
        const url = first
          ? base
          : base + '?offset=' + offset + '&snapshot=' + encodeURIComponent(snapshot);
        const r = await api('GET', url, undefined, AbortSignal.timeout(8000));
        if (seq !== decisionInboxSeq[kind]) return;
        const list = kind === 'decisions' ? r.items : r.reviews;
        if (!Array.isArray(list)) throw new Error('返回格式异常');
        const paged = Object.prototype.hasOwnProperty.call(r, 'total')
          || Object.prototype.hasOwnProperty.call(r, 'snapshot')
          || Object.prototype.hasOwnProperty.call(r, 'nextOffset');
        if (first && !paged) {
          // 仅首请求且完全无分页字段时兼容旧版接口：本次返回就是完整列表。
          append(list);
          break;
        }
        if (typeof r.snapshot !== 'string' || !r.snapshot)
          throw new Error('分页快照缺失');
        if (!Number.isSafeInteger(r.total) || r.total < 0)
          throw new Error('分页总数异常');
        if (snapshot && r.snapshot !== snapshot)
          throw new Error('数据在加载期间已变化，请手动重试');
        if (total !== null && r.total !== total)
          throw new Error('分页总数发生变化，请手动重试');
        snapshot = r.snapshot;
        total = r.total;
        append(list);
        if (collected.length > total) throw new Error('分页数据超出总数');
        if (collected.length === total) {
          if (r.nextOffset !== null) throw new Error('分页偏移异常');
          break;
        }
        if (!list.length) throw new Error('分页返回空页');
        if (r.nextOffset !== collected.length) throw new Error('分页偏移异常');
        offset = r.nextOffset;
      }
      if (seq !== decisionInboxSeq[kind]) return;
      s[listKey] = collected;
      s.errors[kind] = '';
      s.ready[kind] = true;
      s.stale[kind] = false;
      s.updatedAt[kind] = Date.now();
    } catch (err) {
      if (seq !== decisionInboxSeq[kind]) return;
      const conflict = err?.status === 409
        || /snapshot|conflict|快照|已变化/i.test(String(err?.code || '') + ' ' + String(err?.message || ''));
      s.errors[kind] = conflict ? '数据在加载期间已变化，请手动重试' : String(err?.message || '加载失败');
      s.stale[kind] = s.ready[kind];
    }
  })();
  decisionInboxLoading[kind] = task;
  try { return await task; }
  finally { if (decisionInboxLoading[kind] === task) decisionInboxLoading[kind] = null; }
}

function publishDecisionInbox(){
  const s = decisionInboxState;
  s.error = [
    s.errors.decisions ? '决策：' + s.errors.decisions : '',
    s.errors.reviews ? '审理：' + s.errors.reviews : ''
  ].filter(Boolean).join('；');
  s.loaded = (s.ready.decisions || !!s.errors.decisions)
    && (s.ready.reviews || !!s.errors.reviews);
  syncDecisionInboxBadge();
  renderDecisionInbox();
  renderWorkspace();
}

async function loadDecisionInbox(kind, fresh = false){
  const kinds = kind === 'decisions' || kind === 'reviews' ? [kind] : ['decisions', 'reviews'];
  await Promise.all(kinds.map(async part => { await loadDecisionInboxPart(part, fresh); publishDecisionInbox(); }));
  return decisionInboxState;
}

// 写入成功后分别同步列表与徽标。读取失败由各自的过期提示呈现，避免误报为写入失败。
async function syncAfterDecision(){
  await Promise.allSettled([refresh(), loadDecisionInbox(undefined, true)]);
}

$('#navDecisions')?.addEventListener('click', async () => {
  renderDecisionInbox(true);
  $('#decDlg')?.showModal();
  await loadDecisionInbox();
});
$('#navDecisions')?.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); }
});
$('#decClose')?.addEventListener('click', () => $('#decDlg')?.close());

/* ---------------- 侧栏收起 ---------------- */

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

/* ---------------- 侧栏：状态导航 / 项目导航 ---------------- */

/* 视图轴：一条流水线，不是两个并列维度（见 ISSUES.md「共用判断 2」）
     board    → 看板三列（未开始 / 进行中 / 已完成）
     clarify  → 待澄清，单列
     archived → 归档，单列
   navProject 只在 board 视图里有意义；「默认」是一个特殊项目 = 未分配收件筐。 */
let navView = location.hash === '#board' ? 'board' : 'home';
let navFilter = 'all';        // board 视图内部：all | todo | doing | done
let navProject = '';          // 项目名，空表示全部；'默认' = 未分配筐
const INBOX = '默认';          // 收件筐的项目名（后端 core.mjs 同一个常量）

/* 组内重复出现的项目名：'默认' 走收件筐语义，其余按名字比对。
   放在一处，免得过滤、计数、徽章三处各写一遍判断。 */
function isInbox(p){ return p === INBOX; }

/* 视图归属由 core 返回，前端只叠加当前项目。 */
function inView(t, opt){
  const view = opt?.view ?? navView;
  const proj = opt?.project ?? navProject;
  if (view !== 'board') return t.board_view === view;
  if (isInbox(proj)) return t.board_view === 'inbox';
  return t.board_view === 'board' && (!proj || t.project === proj);
}

/* 侧栏那五个数字。口径直接调 inView()，所以永远等于「点进去能看到的」。
   选了项目就只数这个项目 —— 否则又是一屏两套账。 */
function sidebarCounts(){
  const tasks = store.tasks || [];
  const n = (view, status, proj) => tasks.filter(t => inView(t, { view, project: proj })
    && (!status || t.status === status)).length;
  const c = {
    todo: n('board', 'todo', navProject),
    doing: n('board', 'doing', navProject),
    done: n('board', 'done', navProject)
  };
  // 「待澄清」和「归档」是流水线之外的独立视图，永远是全量：
  // 点它们会清掉项目筛选（见 bindNavViews），所以数字也必须按全量算，
  // 否则「侧栏写 2、点进去看到 6」——又是那种对不上的账。
  return {
    counts: c,
    total: c.todo + c.doing + c.done,
    draft: n('clarify', null, ''),
    archived: n('archived', null, '')
  };
}

function renderSidebar(){
  // 全部数字都由 sidebarCounts() 现算，口径就是 inView()。
  // 以前这里读 store.counts（后端另算的一份），两份口径迟早会分叉 ——
  // 「侧栏写 9、列头写 2」就是这么来的。
  const sc = sidebarCounts();
  const tasks = store.tasks || [];
  const set = (id, v) => { const el = $('#' + id); if (el) el.textContent = v; };
  set('cntAll', sc.total);
  set('cntTodo', sc.counts.todo);
  set('cntDoing', sc.counts.doing);
  set('cntDone', sc.counts.done);
  // 待澄清 / 归档：各是一个独立视图，跟着当前项目一起收窄
  set('cntDraft', sc.draft);
  set('cntArchNum', sc.archived);

  // 状态高亮。以前 `&& !navProject` 让「选了项目就谁都不高亮」——
  // 项目行自己有一份高亮，状态行不该因为项目被选中就集体熄灭。
  document.querySelectorAll('#navMenu .nav-link[data-view], #navMenu .nav-link[data-filter]').forEach(el => {
    const isView = !!el.dataset.view;
    el.classList.toggle('active',
      isView ? navView === el.dataset.view
             : navView === 'board' && el.dataset.filter === navFilter);
  });
  const statusMore = $('#navStatusMore');
  if (statusMore && navView === 'board' && ['todo', 'doing', 'done'].includes(navFilter)) {
    statusMore.open = true;
  }
  const archive = $('#cntArch');
  archive.classList.toggle('active', navView === 'archived');
  archive.setAttribute('aria-pressed', String(navView === 'archived'));

  // 项目列表
  const host = $('#navProjects');
  if (!host) return;
  const projects = store.projects || [];
  host.innerHTML = projects.map(p => {
    const inbox = isInbox(p.name);
    // 计数 = 点进这个项目**能看到几张卡**。直接问 inView，不另写条件 ——
    // 以前这里自己写了一套（只排归档），于是侧栏写 13、点进去只有 6。
    const n = tasks.filter(t => inView(t, { view: 'board', project: p.name })).length;
    const active = navProject === p.name ? ' active' : '';
    const initial = (p.name || '?').trim().slice(0, 1).toUpperCase();
    // 「默认」用收件筐图标，不用文件夹 —— 它不是一个装文件的目录
    const ico = inbox
      ? '<svg class="ico-folder" fill="none" stroke="currentColor" viewBox="0 0 24 24">'
        + '<path d="M3 13h4l1.5 2.5h7L17 13h4"/><path d="M5.2 5.6h13.6l2.2 7.4v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4z"/></svg>'
      : '<svg class="ico-folder" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
    const sub = inbox ? '<span class="nav-sub">未分配</span>' : '';
    // 「默认」不可拖：它永远是第一位，是流水线的最后一道落点
    return `<div class="nav-link${active}${inbox ? ' nav-link--inbox proj-fixed' : ''}"`
      + ` data-proj="${esc(p.name)}" data-pid="${esc(p.id)}" title="${esc(inbox ? '未分配收件筐：还没定项目的任务落在这里' : p.name)}"`
      + (inbox ? '' : ' draggable="true"') + `>
      <span class="name">
        ${ico}
        <span class="ico-initial">${esc(initial)}</span>
        <span class="ico-text">${esc(p.name)}</span>${sub}
      </span>
      <span class="cnt">${n}</span>
    </div>`;
  }).join('') || '<div class="nav-link" style="color:var(--text-3)">（暂无项目）</div>';

  host.querySelectorAll('[data-proj]').forEach(el => {
    el.addEventListener('click', () => {
      const name = el.dataset.proj;
      navProject = navProject === name ? '' : name;
      if (typeof dockProjectOverride !== 'undefined') dockProjectOverride = null;
      navView = 'board';
      navFilter = navProject ? 'all' : navFilter;
      syncFilterUI();
      render();
      renderSidebar();
    });
  });

  bindProjectDrag();
  if (typeof syncDockProject === 'function') syncDockProject();
}

/* ---------------- 侧栏项目拖拽排序 ----------------
   和看板卡片是两个手势：项目行点一下是筛选，按住拖才是排序。
   所以 mousedown 之后移动超过 4px 才算拖拽 —— 没有这个阈值，
   点一下就触发一次 reorder（SIDE-1 明确提过）。 */
const PROJ_DRAG_SLOP = 4;
let projDrag = null;

function bindProjectDrag(){
  const host = $('#navProjects');
  if (!host) return;

  host.querySelectorAll('[data-proj][draggable="true"]').forEach(el => {
    el.addEventListener('mousedown', e => {
      // 只认左键；按下时的坐标留着，mousemove 里量位移
      if (e.button !== 0) return;
      projDrag = { el, x: e.clientX, y: e.clientY, id: el.dataset.pid, armed: false };
    });
    el.addEventListener('dragstart', e => {
      // 阈值必须由 mousemove 来判，不能在这量：
      // Chrome 的 dragstart 里 clientX/Y 恒为 0，拿它算位移永远是 0，
      // 于是 armed 永远置不上、每条拖拽都被 preventDefault 掉 —— 拖不动。
      if (!projDrag || projDrag.el !== el || !projDrag.armed) { e.preventDefault(); return; }
      e.dataTransfer.setData('text/plain', el.dataset.pid);
      e.dataTransfer.effectAllowed = 'move';
      el.classList.add('proj-drag');
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('proj-drag');
      clearProjDrop();
      projDrag = null;
    });
  });

  // 位移超过阈值才把这次按下列为「拖拽」，否则算点击（点一下是筛选）。
  // 挂 document 上而不是行上：手指/鼠标可能在按下的那一刻就已经离开那一行了。
  if (!bindProjectDrag.bound) {
    bindProjectDrag.bound = true;
    document.addEventListener('mousemove', e => {
      if (!projDrag || projDrag.armed) return;
      if (Math.hypot(e.clientX - projDrag.x, e.clientY - projDrag.y) > PROJ_DRAG_SLOP) {
        projDrag.armed = true;
      }
    });
    document.addEventListener('mouseup', () => {
      // 拖拽中松手由 dragend 收尾；这里只负责清掉「按了没动」的状态
      if (projDrag && !projDrag.armed) projDrag = null;
    });
  }

  host.querySelectorAll('[data-proj]').forEach(el => {
    const fixed = el.classList.contains('proj-fixed');

    el.addEventListener('dragover', e => {
      // 「默认」不接受插入：它永远在第一位，落点画在它上面会让人以为可以
      if (fixed) { e.dataTransfer.dropEffect = 'none'; return; }
      if (!projDrag?.armed) return;              // 没真在拖就什么都不画
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearProjDrop();
      const r = el.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      el.classList.add('proj-drop');
      el.dataset.drop = after ? 'after' : 'before';
    });
    el.addEventListener('dragleave', () => {
      el.classList.remove('proj-drop');
      delete el.dataset.drop;
    });
    el.addEventListener('drop', async e => {
      if (fixed) return;
      const movedId = e.dataTransfer.getData('text/plain') || projDrag?.id;
      if (!movedId) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      clearProjDrop();
      await reorderProject(movedId, el.dataset.pid, after);
    });
  });

  host.addEventListener('mouseup', () => { projDrag = null; });
}

function clearProjDrop(){
  document.querySelectorAll('#navProjects .proj-drop').forEach(el => {
    el.classList.remove('proj-drop');
    delete el.dataset.drop;
  });
}

/* 先改本地顺序并重绘，再提交。等请求回来才动的话，拖完会有一次可见的跳回。 */
async function reorderProject(movedId, targetId, after){
  const list = (store.projects || []).slice();
  const from = list.findIndex(p => p.id === movedId);
  if (from < 0) return;
  const [moved] = list.splice(from, 1);
  let to = list.findIndex(p => p.id === targetId);
  if (to < 0) return;
  if (after) to += 1;
  list.splice(to, 0, moved);
  // 「默认」固定第一位，前端自己也不许把它挪下来
  list.sort((a, b) => (isInbox(a.name) ? -1 : 0) - (isInbox(b.name) ? -1 : 0));
  store.projects = list;
  renderSidebar();

  try {
    const r = await api('POST', '/api/projects/reorder',
      { ids: list.filter(p => !isInbox(p.name)).map(p => p.id) });
    if (r.projects) { store.projects = r.projects; renderSidebar(); }
  } catch (e) {
    toast('排序没存上：' + e.message);
    await refresh();                    // 服务端才是真的，拉回来对齐
  }
}

/* ---------------- 项目选择浮层 ----------------
   原来这里是 prompt()：系统对话框做不了搜索、带不了任务数、也长不出「新建」那一行。
   现在复用 .sel-menu 的实色材质 + .sel-opt 的行，只多一个过滤框 —— 项目超过
   十来个的时候就该能搜，而不是让人在滚动条里找。 */
let pickerEl = null;
let pickerTaskId = null;

// 名字比较要先归一：尾随空格 / 大小写 / 别名都算命中，
// 否则「cabinet 」会走去新建，后端回一句「项目已存在」，人只看到一句失败。
function normName(s){ return String(s == null ? '' : s).trim().toLowerCase(); }

function findProjectByName(name){
  const k = normName(name);
  if (!k) return null;
  return (store.projects || []).find(p =>
    normName(p.name) === k || (p.aliases || []).some(a => normName(a) === k)) || null;
}

function closePicker(){
  if (pickerEl) { pickerEl.remove(); pickerEl = null; }
  pickerTaskId = null;
}

function projectPicker(taskId, anchor){
  closePicker();
  pickerTaskId = taskId;

  const wrap = document.createElement('div');
  wrap.className = 'sel-menu picker';
  wrap.innerHTML = '<input class="picker-in" placeholder="搜项目，或输入新名字回车新建" '
    + 'autocomplete="off" spellcheck="false" aria-label="选项目">'
    + '<div class="picker-list" role="listbox"></div>';
  document.body.appendChild(wrap);
  pickerEl = wrap;

  const input = wrap.querySelector('.picker-in');
  const list = wrap.querySelector('.picker-list');
  let hot = 0;

  function rows(){
    const q = normName(input.value);
    const items = (store.projects || [])
      .filter(p => !q || normName(p.name).includes(q) || (p.aliases || []).some(a => normName(a).includes(q)))
      .map(p => ({ name: p.name, count: Number(p.taskCount || 0) }));
    return items;
  }

  function newName(){ return input.value.trim(); }

  function render(){
    const items = rows();
    const nn = newName();
    // 「新建」只在名字真的要新建时才出现：已经存在就变灰，不发出去让后端报错
    const exists = !!findProjectByName(nn);
    const html = items.map((p, i) =>
      '<div class="sel-opt' + (i === hot ? ' hot' : '') + '" role="option" data-name="'
      + esc(p.name) + '"><span>' + esc(p.name) + '</span><span class="sub">'
      + p.count + '</span></div>').join('')
      + (items.length ? '' : '<div class="sel-empty">没有匹配的项目</div>')
      + (nn && !exists
        ? '<div class="sel-opt picker-new" role="option" data-new="1"><span>+ 新建「'
          + esc(nn) + '」</span></div>'
        : '');
    list.innerHTML = html;
    hot = Math.min(hot, Math.max(0, items.length - 1));
  }

  function move(d){
    // 只在真项目之间移动；「新建」靠「没有匹配项时它自动成为唯一选项」来选
    const n = rows().length;
    if (!n) return;
    hot = (hot + d + n) % n;
    render();
    list.querySelector('.sel-opt.hot')?.scrollIntoView({ block: 'nearest' });
  }

  async function choose(name){
    const nn = String(name || '').trim();
    if (!nn) return;
    const hit = findProjectByName(nn);
    try {
      let body;
      if (hit) body = { project_id: hit.id, project: hit.name };
      else {
        const np = await api('POST', '/api/projects', { name: nn });
        body = { project_id: np.id, project: np.name };
      }
      await api('PATCH', '/api/tasks/' + encodeURIComponent(pickerTaskId),
        { ...body, needs_project: false });
      closePicker();
      await refresh();
      toast('已归到 ' + body.project);
    } catch (e) { toast('失败：' + e.message); }
  }

  input.addEventListener('input', () => { hot = 0; render(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const items = rows();
      const nn = newName();
      if (items.length) choose(items[Math.min(hot, items.length - 1)].name);
      else if (nn && !findProjectByName(nn)) choose(nn);
    } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(); }
  });
  list.addEventListener('click', e => {
    const opt = e.target.closest('.sel-opt');
    if (!opt) return;
    if (opt.dataset.new) choose(newName());
    else choose(opt.dataset.name);
  });

  render();

  // 贴着徽章放，但要留在视口里 —— 900px 宽时往右铺会出屏
  const r = anchor.getBoundingClientRect();
  wrap.style.left = Math.max(8, Math.min(r.left, window.innerWidth - wrap.offsetWidth - 8)) + 'px';
  const below = r.bottom + 6;
  wrap.style.top = (below + wrap.offsetHeight > window.innerHeight - 8
    ? Math.max(8, r.top - wrap.offsetHeight - 6) : below) + 'px';
  input.focus();
}

/* ---------------- 关系浮层（【合】/【拆】徽章）----------------
   合并完的旧卡在看板上不占位（inView 排掉了），所以这块浮层是它们唯一的入口 ——
   它是「历史记录的入口」，不是导航。材质和层级复用 .picker：
   都是挂在 body 上的选择浮层、都要盖住抽屉。
   分组按「我从哪来 / 我拆出了什么」：合并卡看到的是 asFrom 的 merge_parent，
   被拆的原卡看到的是 asFrom 的 split_of；反方向的边（谁合并了我）不列，
   因为它只出现在旧卡上，而旧卡不进看板。 */
let relEl = null;

function closeRel(){
  if (relEl) {
    const layer = relEl;
    relEl = null;
    if (layer instanceof HTMLDialogElement) layer.close();
    layer.remove();
  }
  document.querySelectorAll('.tag.rel.open').forEach(el => el.classList.remove('open'));
}

const REL_KIND_LABEL = { merge_parent: '合并来源', split_of: '拆出去的', parent: '子项', depends_on: '依赖' };

/* side: 'from' = 我指向的那一端（看 to），'to' = 指向我的那一端（看 from）。
   不传 side 就按「另一端是谁」自己判断 —— 两边都列的时候不用调用方操心。 */
function relRowsHTML(links, selfId){
  // 同一个 kind 归一组；组间保持后端返回的顺序（created_at）——
  // 那正好是「先合并的先列出」，读起来是时间顺序
  const byKind = new Map();
  for (const l of links) {
    if (!byKind.has(l.kind)) byKind.set(l.kind, []);
    byKind.get(l.kind).push(l);
  }
  const out = [];
  for (const [kind, list] of byKind) {
    out.push('<div class="link-cap">' + esc(REL_KIND_LABEL[kind] || kind) + ' ' + list.length + '</div>');
    for (const l of list) {
      // 对端 = 两端里不是自己的那一个
      const other = (l.from_id === selfId ? l.to : l.from) || {};
      out.push('<div class="sel-opt" role="option" tabindex="0" data-goto="' + esc(other.id) + '">'
        + '<span>' + esc(other.title || other.id) + '</span>'
        + '<span class="sub">' + esc(STATUS_LABEL[other.status] || other.status || '') + '</span></div>');
    }
  }
  return out.join('');
}

async function relPicker(taskId, anchor){
  closeRel();
  closePicker();
  const wrap = document.createElement('div');
  wrap.className = 'sel-menu links-pick';
  wrap.innerHTML = '<div class="link-list"><div class="sel-empty">读取中…</div></div>';
  document.body.appendChild(wrap);
  relEl = wrap;
  anchor.classList.add('open');

  let data;
  try {
    data = await api('GET', '/api/tasks/' + encodeURIComponent(taskId) + '/links');
  } catch (e) {
    wrap.querySelector('.link-list').innerHTML = '<div class="sel-empty">读不到：' + esc(e.message) + '</div>';
    return;
  }

  // asFrom 是「我指向谁」——合并卡看旧卡、被拆的原卡看子卡；
  // asTo 是「谁指向我」，也一并列出（比如一张卡既是合并产物又被拆过）
  const list = wrap.querySelector('.link-list');
  const html = relRowsHTML(data.asFrom || [], taskId) + relRowsHTML(data.asTo || [], taskId);
  list.innerHTML = html || '<div class="sel-empty">没有关系记录</div>';

  list.addEventListener('click', e => {
    const row = e.target.closest('[data-goto]');
    if (!row) return;
    closeRel();
    drOpen(row.dataset.goto);
  });
  list.addEventListener('keydown', e => {
    const row = e.target.closest('[data-goto]');
    if (!row) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      closeRel();
      drOpen(row.dataset.goto);
    }
  });

  // 贴着徽章放，留在视口里 —— 和 .picker 同一套算法
  const r = anchor.getBoundingClientRect();
  wrap.style.left = Math.max(8, Math.min(r.left, window.innerWidth - wrap.offsetWidth - 8)) + 'px';
  const below = r.bottom + 6;
  wrap.style.top = (below + wrap.offsetHeight > window.innerHeight - 8
    ? Math.max(8, r.top - wrap.offsetHeight - 6) : below) + 'px';
}

/* 导航点击：视图切换是纯本地操作，不打服务端 */
function bindNavViews(){
  for (const el of document.querySelectorAll('#navMenu .nav-link:not(button):not(#navDecisions)')) {
    el.setAttribute('role','button');
    el.tabIndex = 0;
    el.setAttribute('aria-label',el.querySelector('.ico-text').textContent);
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
    });
  }
  document.querySelectorAll('#navMenu .nav-link[data-view]').forEach(el => {
    el.addEventListener('click', () => {
      navView = el.dataset.view;
      if (navView === 'home') navFilter = 'all';
      navProject = ''; dockProjectOverride = null; // 视图切换退出项目筛选，否则会看到空列表
      syncFilterUI();
      render();
      renderSidebar();
    });
  });
  $('#cntArch')?.addEventListener('click', () => {
    navView = navView === 'archived' ? 'board' : 'archived';
    navProject = ''; dockProjectOverride = null;
    syncFilterUI();
    render();
    renderSidebar();
  });
}

