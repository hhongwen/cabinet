/* ---------------- 自定义下拉 ---------------- */
const selList = [];
let selId = 0;

function buildSels(root = document){
  root.querySelectorAll('select.sel-native').forEach(native => {
    if (native.previousElementSibling?.classList?.contains('sel')) return;
    if (typeof HTMLElement.prototype.showPopover !== 'function') { native.classList.add('sel-fallback'); return; }
    const wrap = document.createElement('div');
    const mode = native.dataset.sel || '';
    wrap.className = 'sel' + (mode === 'field' ? ' sel--field' : mode === 'inline' ? ' sel--inline' : '');
    wrap.innerHTML = '<button type="button" class="sel-btn" aria-haspopup="listbox" aria-expanded="false">'
      + '<span class="lbl"></span><svg class="carw" viewBox="0 0 12 12" fill="none" aria-hidden="true">'
      + '<path d="M2.6 4.6L6 8l3.4-3.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      + '</button><div class="sel-menu" role="listbox" tabindex="-1"></div>';
    native.parentNode.insertBefore(wrap, native);
    native.setAttribute('tabindex', '-1');
    native.setAttribute('aria-hidden', 'true');

    const btn = wrap.querySelector('.sel-btn'), menu = wrap.querySelector('.sel-menu');
    menu.id = 'sel-options-' + (++selId);
    menu.setAttribute('popover', 'manual');
    btn.setAttribute('aria-controls', menu.id);
    const caption = native.labels?.[0];
    const label = native.getAttribute('aria-label') || native.title || (caption?.querySelector('span') || caption)?.textContent.trim();
    if (label) menu.setAttribute('aria-label', label);
    const rec = { native, wrap, btn, menu, label, hot: -1 };
    selList.push(rec);

    btn.addEventListener('click', e => {
      e.stopPropagation();
      const open = wrap.classList.contains('open');
      closeAllSels();
      if (!open) openSel(rec);
    });
    menu.addEventListener('click', e => {
      const opt = e.target.closest('.sel-opt');
      if (!opt) return;
      e.stopPropagation();
      pickSel(rec, opt.dataset.value);
    });
    wrap.addEventListener('keydown', e => {
      const open = wrap.classList.contains('open');
      if (!open && ['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); openSel(rec); }
      else if (open && e.key === 'Escape') { e.preventDefault(); closeAllSels(); btn.focus(); }
      else if (open && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
        e.preventDefault();
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        focusHot(rec, rec.hot + delta, delta);
      } else if (open && ['Enter', ' '].includes(e.key)) {
        e.preventDefault();
        const opt = menu.querySelectorAll('.sel-opt')[rec.hot];
        if (opt) pickSel(rec, opt.dataset.value);
      } else if (open && e.key === 'Tab') { closeAllSels(); btn.focus(); }
    });
    native.addEventListener('change', () => selSync());
  });

  if (!buildSels.bound) {
    buildSels.bound = true;
    document.addEventListener('click', closeAllSels);
    document.addEventListener('scroll', e => {
      const active = selList.find(rec => rec.menu.matches(':popover-open'));
      if (active && !active.menu.contains(e.target)) {
        const rect = active.btn.getBoundingClientRect();
        if (rect.top !== active.anchorTop || rect.left !== active.anchorLeft) closeAllSels();
      }
    }, true);
    window.addEventListener('resize', closeAllSels);
  }
}

function selSync(){
  selList.forEach(rec => {
    const { native, wrap, btn, menu, label } = rec, val = native.value, opts = [...native.options];
    const hit = opts.find(o => o.value === val);
    btn.disabled = native.disabled;
    const valueLabel = hit ? hit.textContent : (opts[0]?.textContent || '');
    btn.querySelector('.lbl').textContent = valueLabel;
    if (label) btn.setAttribute('aria-label', [label, valueLabel].filter(Boolean).join(' · '));
    const isCompact = !wrap.classList.contains('sel--field') && !wrap.classList.contains('sel--inline');
    wrap.classList.toggle('on', isCompact && !!val && !!hit && hit.value !== '');
    menu.innerHTML = opts.length
      ? opts.map((o, i) => `<div class="sel-opt" role="option" id="${menu.id}-${i}" aria-disabled="${Boolean(o.disabled)}" aria-selected="${o.value === val}" data-value="${esc(o.value)}"><span>${esc(o.textContent)}</span></div>`).join('')
      : '<div class="sel-empty">没有可选项</div>';
    if (rec.hot >= opts.length) rec.hot = opts.length - 1;
  });
}

function openSel(rec){
  closeAllSels();
  if (rec.btn.disabled) return;
  rec.wrap.classList.add('open');
  rec.btn.setAttribute('aria-expanded', 'true');
  const { menu, btn, wrap } = rec, anchor = btn.getBoundingClientRect();
  rec.anchorTop = anchor.top; rec.anchorLeft = anchor.left;
  showOptions(menu, btn, wrap.classList.contains('sel--field'));
  const selected = [...menu.querySelectorAll('.sel-opt')].findIndex(o => o.getAttribute('aria-selected') === 'true' && o.getAttribute('aria-disabled') !== 'true');
  rec.hot = -1;
  menu.focus({ preventScroll: true });
  focusHot(rec, Math.max(0, selected));
}

function showOptions(menu, anchor, field){
  const r = anchor.getBoundingClientRect();
  menu.style.width = field ? Math.min(r.width, innerWidth - 16) + 'px' : 'max-content';
  menu.style.minWidth = field ? '0' : Math.min(innerWidth - 16, Math.max(r.width, 104)) + 'px';
  menu.style.maxHeight = '288px';
  if (!menu.matches(':popover-open')) menu.showPopover();
  const below = Math.max(0, innerHeight - r.bottom - 14), above = Math.max(0, r.top - 14);
  const drop = below >= menu.offsetHeight || below >= above;
  menu.style.maxHeight = Math.min(288, drop ? below : above) + 'px';
  menu.style.left = Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = (drop ? r.bottom + 6 : r.top - menu.offsetHeight - 6) + 'px';
}

function closeAllSels(){
  selList.forEach(rec => {
    if (rec.menu.matches(':popover-open')) rec.menu.hidePopover();
    rec.wrap.classList.remove('open');
    rec.btn.setAttribute('aria-expanded', 'false');
    rec.menu.removeAttribute('aria-activedescendant');
    rec.menu.querySelectorAll('.hot').forEach(el => el.classList.remove('hot'));
  });
}

function focusHot(rec, i, delta = 1){
  const opts = [...rec.menu.querySelectorAll('.sel-opt')];
  while (opts[i]?.getAttribute('aria-disabled') === 'true') i += delta;
  if (!opts[i]) return;
  rec.hot = i;
  opts.forEach((el, k) => el.classList.toggle('hot', k === rec.hot));
  rec.menu.setAttribute('aria-activedescendant', opts[rec.hot].id);
  scrollOptionIntoView(rec.menu, opts[rec.hot]);
}

function scrollOptionIntoView(menu, option){
  const { top, bottom } = option.getBoundingClientRect(), panel = menu.getBoundingClientRect();
  if (top < panel.top) menu.scrollTop -= panel.top - top;
  if (bottom > panel.bottom) menu.scrollTop += bottom - panel.bottom;
}

function pickSel(rec, value){
  if (!Array.from(rec.native.options).some(o => o.value === value && !o.disabled)) return;
  rec.native.value = value;
  rec.native.dispatchEvent(new Event('change', { bubbles: true }));
  closeAllSels();
  rec.btn.focus();
}

/* ---------------- 模型组合框与目录 ---------------- */
let modelItems = [], rolePrompts = [], capabilitiesInfo = [];
const modelCatalogue = { magpie: [], opencode: [], codex: [] };

function catalogueForAgent(agent){
  const a = String(agent || '').trim();
  const list = (a === 'opencode' ? modelCatalogue.opencode : a === 'codex' ? modelCatalogue.codex : modelCatalogue.magpie) || [];
  return list.map(m => ({ id: String(m.id), name: m.name || '' })).sort((x, y) => x.id.localeCompare(y.id));
}

function loadModelCatalogue(payload){
  const agents = payload?.agents || {};
  modelCatalogue.magpie = agents.magpie || payload?.data || [];
  modelCatalogue.opencode = agents.opencode || [];
  modelCatalogue.codex = agents.codex || [];
}

let modelCatalogueLoading = null;
async function ensureModelCatalogue(){
  if (modelCatalogue.magpie.length || modelCatalogue.opencode.length || modelCatalogue.codex.length) return;
  if (!modelCatalogueLoading) {
    modelCatalogueLoading = api('GET', '/api/models').then(loadModelCatalogue).catch(() => {}).finally(() => { modelCatalogueLoading = null; });
  }
  await modelCatalogueLoading;
}

let appRoleDefaults = null;
async function ensureRoleDefaults(){
  if (appRoleDefaults) return appRoleDefaults;
  try { appRoleDefaults = (await api('GET', '/api/settings')).role_defaults || {}; } catch { appRoleDefaults = {}; }
  return appRoleDefaults;
}
const roleDefaultFor = role => (appRoleDefaults && appRoleDefaults[role]) || { agent: '', model: '' };
function agentForTaskRole(role){
  if (role === 'verification') return 'opencode';
  return roleDefaultFor(role).agent || projectForTask(drTask)?.default_agent || 'opencode';
}
function modelForTaskRole(role, agent){
  const p = projectForTask(drTask) || {}, rd = roleDefaultFor(role), a = String(agent || '').trim();
  if (role === 'verification') return p.verify_model || ((!p.default_agent || p.default_agent === 'opencode') ? p.default_model : '') || rd.model || '';
  if (p.default_agent && a === p.default_agent && p.default_model) return p.default_model;
  return rd.model || '';
}

let comboSeq = 0;

function createModelCombo(opts = {}){
  const { input, menu, toggle } = opts;
  if (!input || !menu) return { refresh(){}, close(){}, setValue(){}, value(){ return ''; } };
  const getItems = typeof opts.getItems === 'function' ? opts.getItems : () => catalogueForAgent(opts.getAgent?.() || '');
  const prefix = opts.prefix || ('combo' + (++comboSeq));
  let items = [], open = false, hot = 0, query = '';

  const filter = q => {
    const s = String(q || '').trim().toLowerCase();
    return s ? items.filter(m => String(m.id).toLowerCase().includes(s) || String(m.name || '').toLowerCase().includes(s)) : items;
  };
  const mark = () => {
    const els = [...menu.querySelectorAll('.sel-opt')];
    els.forEach((el, k) => el.classList.toggle('hot', k === hot));
    if (els[hot]) { input.setAttribute('aria-activedescendant', els[hot].id); scrollOptionIntoView(menu, els[hot]); }
  };
  function render(q){
    items = getItems();
    const list = filter(q);
    input.removeAttribute('aria-activedescendant');
    if (!items.length) { menu.innerHTML = `<div class="sel-empty">${opts.emptyMsg || '没有拉到这个 Agent 的模型清单'}</div>`; return; }
    if (!list.length) { menu.innerHTML = '<div class="sel-empty">没有匹配的模型，回车就用你输入的这句</div>'; return; }
    const cur = input.value.trim();
    menu.innerHTML = list.map((m, i) =>
      `<div class="sel-opt" role="option" id="${prefix}-opt-${i}" aria-selected="${m.id === cur}" data-idx="${i}"><span>${esc(m.id)}</span>${opts.showVision && m.vision ? '<span class="sub">图片</span>' : ''}</div>`
    ).join('');
    hot = Math.min(Math.max(hot, 0), list.length - 1);
    mark();
  }
  function openMenu(q){
    if (typeof menu.showPopover !== 'function') return;
    open = true; hot = 0; query = q;
    input.closest('.combo')?.classList.add('open');
    input.setAttribute('aria-expanded', 'true');
    render(q);
    showOptions(menu, input.closest('.combo') || input, true);
    mark();
  }
  function close(){
    if (!open) return;
    open = false;
    input.closest('.combo')?.classList.remove('open');
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    if (typeof menu.hidePopover === 'function' && menu.matches(':popover-open')) menu.hidePopover();
  }
  function pick(id){ input.value = id; opts.onPick?.(); close(); input.focus(); }
  function refresh(){
    items = getItems();
    if (!menu.id) menu.id = prefix + '-menu';
    input.setAttribute('aria-controls', menu.id);
    if (typeof menu.showPopover !== 'function') {
      let dl = input.list ? document.getElementById(input.list) : null;
      if (!dl) { dl = document.createElement('datalist'); dl.id = prefix + '-choices'; document.body.appendChild(dl); input.setAttribute('list', dl.id); }
      dl.replaceChildren(...items.map(m => new Option(m.name || m.id, m.id)));
      return;
    }
    menu.setAttribute('popover', 'manual');
    if (toggle) toggle.hidden = false;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', String(open));
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
  }

  input.addEventListener('input', () => { hot = 0; openMenu(input.value); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) return openMenu(input.value); hot = Math.min(hot + 1, filter(query).length - 1); mark(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); hot = Math.max(hot - 1, 0); mark(); }
    else if (e.key === 'Enter') { const list = filter(query); if (open && list[hot]) { e.preventDefault(); pick(list[hot].id); } else close(); }
    else if (e.key === 'Escape' && open) { e.preventDefault(); close(); }
    else if (e.key === 'Tab') close();
  });
  toggle?.addEventListener('click', e => { e.preventDefault(); if (open) close(); else { input.focus(); openMenu(''); } });
  menu.addEventListener('click', e => {
    const opt = e.target.closest('.sel-opt');
    const m = opt && filter(query)[Number(opt.dataset.idx)];
    if (m) pick(m.id);
  });
  document.addEventListener('click', e => {
    if (!open) return;
    const wrap = input.closest('.combo');
    if (!(wrap ? wrap.contains(e.target) : (input.contains(e.target) || menu.contains(e.target)))) close();
  }, { signal: opts.signal });

  return { refresh, close, setValue(v){ input.value = v || ''; }, value(){ return input.value.trim(); } };
}

let cModelCombo = null;
const closeModelMenu = () => cModelCombo?.close();

function wireModelCombo(){
  const wrap = $('#modelCombo'), input = $('#c-model'), menu = $('#modelMenu');
  if (!wrap || !input || !menu) return;
  if (typeof menu.showPopover !== 'function') {
    $('#modelToggle').hidden = true;
    ['role', 'aria-controls', 'aria-expanded'].forEach(n => input.removeAttribute(n));
    const dl = document.createElement('datalist');
    dl.id = 'modelChoices';
    wrap.append(dl);
    input.setAttribute('list', dl.id);
    return;
  }
  cModelCombo = createModelCombo({
    input, menu, toggle: $('#modelToggle'), prefix: 'model',
    getItems: () => modelItems, showVision: true, emptyMsg: '没有拉到模型清单'
  });
  cModelCombo.refresh();
  $('#cfg').addEventListener('close', closeModelMenu);
  $('#cfg .dlg-content').addEventListener('scroll', closeModelMenu);
  window.addEventListener('resize', closeModelMenu);
}

function comboMarkup(id, placeholder, extraStyle = ''){
  return `<div class="combo" id="${id}Combo" style="${extraStyle}"><input id="${id}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false"><button type="button" class="combo-toggle" id="${id}Toggle" aria-label="展开模型清单"><svg viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.6 4.6L6 8l3.4-3.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button><div class="sel-menu" role="listbox" id="${id}Menu"></div></div>`;
}

const comboFrom = (id, getAgent, signal, onPick) => createModelCombo({
  input: document.getElementById(id), menu: document.getElementById(id + 'Menu'),
  toggle: document.getElementById(id + 'Toggle'), getAgent, signal, onPick
});

/* ---------------- 筛选条同步 & 布局 ---------------- */
function syncFilterUI(){
  const proj = $('#project');
  if (proj) proj.value = navProject;
  refreshGo();
  [['#project', navProject], ['#priority', filters.priority], ['#category', filters.category], ['#fltSearch', filters.q]]
    .forEach(([sel, val]) => $(sel)?.classList.toggle('on', !!val));
  selSync();
  const reset = $('#fltReset');
  if (reset) reset.hidden = !(navProject || filters.priority || filters.category || filters.q);
  const crumb = $('#crumbView');
  const VIEW_CRUMB = { home:'工作台', clarify:'待澄清', archived:'归档' };
  if (crumb) crumb.textContent = navProject ? (isInbox(navProject) ? '未分配' : navProject) : (VIEW_CRUMB[navView] || '任务');
  const h1 = document.querySelector('header.top h1');
  if (h1) {
    const map = { all:'全部任务', todo:'未开始', doing:'进行中', done:'已完成', clarify:'待澄清', archived:'归档' };
    const projName = isInbox(navProject) ? '未分配' : navProject;
    const statusName = navFilter && navFilter !== 'all' ? map[navFilter] : '';
    h1.textContent = (projName && statusName) ? (projName + ' · ' + statusName)
      : (projName || (navView === 'board' ? (map[navFilter] || '全部任务') : (map[navView] || '全部任务')));
  }
}

document.querySelectorAll('#navMenu .nav-link[data-filter]').forEach(el => el.addEventListener('click', () => {
  const next = el.dataset.filter;
  navFilter = (next !== 'all' && navFilter === next) ? 'all' : next;
  navView = 'board';
  if (navFilter === 'all') { navProject = ''; dockProjectOverride = null; }
  syncFilterUI(); render(); renderSidebar();
}));

const LS_C = 'ti.dockCollapsed';
let collapsed = false;

function autoGrow(){
  const ta = $('#text');
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
}

function initLayout(){
  if (SOLO) { document.body.classList.add('solo'); return; }
  if (localStorage.getItem(LS_SIDE) === '1') setSidebar(true);
  collapsed = localStorage.getItem(LS_C) === '1';
  $('#app').classList.toggle('collapsed', collapsed);
  autoGrow();
  $('#text').addEventListener('input', autoGrow);
  window.addEventListener('resize', autoGrow);
}

function setCollapsed(v){
  collapsed = v;
  $('#app').classList.toggle('collapsed', v);
  localStorage.setItem(LS_C, v ? '1' : '0');
  if (!v) setTimeout(() => { autoGrow(); $('#text')?.focus(); }, 60);
}
