/* ---------------- 自定义下拉 ----------------
   原生 select 保留为状态源（.sel-native，视觉隐藏），
   上面盖一层 .sel：自定义按钮 + 实色菜单，样式可控、键盘可用。 */

const selList = [];
let selId = 0;

// root 默认是 document；动态生成还没插进文档的片段要传自己的容器，
// 否则 querySelectorAll 找不到里面的 select（目录行就踩过这个坑）。
function buildSels(root = document){
  // 筛选条用紧凑档；data-sel="field" 表单档；data-sel="inline" 行内小号。
  // 幂等：已经包过的跳过，这样动态新增的 select 可以再调一次。
  root.querySelectorAll('select.sel-native').forEach(native => {
    if (native.previousElementSibling?.classList?.contains('sel')) return;
    if (typeof HTMLElement.prototype.showPopover !== 'function') {
      native.classList.add('sel-fallback');
      return;
    }
    const wrap = document.createElement('div');
    const mode = native.dataset.sel || '';
    wrap.className = 'sel' + (mode === 'field' ? ' sel--field' : mode === 'inline' ? ' sel--inline' : '');
    wrap.innerHTML =
      '<button type="button" class="sel-btn" aria-haspopup="listbox" aria-expanded="false">'
        + '<span class="lbl"></span>'
        + '<svg class="carw" viewBox="0 0 12 12" fill="none" aria-hidden="true">'
        + '<path d="M2.6 4.6L6 8l3.4-3.4" stroke="currentColor" stroke-width="1.5" '
        + 'stroke-linecap="round" stroke-linejoin="round"/></svg>'
      + '</button>'
      + '<div class="sel-menu" role="listbox" tabindex="-1"></div>';
    native.parentNode.insertBefore(wrap, native);
    native.setAttribute('tabindex', '-1');
    native.setAttribute('aria-hidden', 'true');

    const btn = wrap.querySelector('.sel-btn');
    const menu = wrap.querySelector('.sel-menu');
    menu.id = 'sel-options-' + (++selId);
    menu.setAttribute('popover', 'manual');
    btn.setAttribute('aria-controls', menu.id);
    const caption = native.labels?.[0];
    const label = native.getAttribute('aria-label') || native.title
      || (caption?.querySelector('span') || caption)?.textContent.trim();
    if (label) menu.setAttribute('aria-label', label);
    const rec = { native, wrap, btn, menu, label, hot: -1 };
    selList.push(rec);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = wrap.classList.contains('open');
      closeAllSels();
      if (!open) openSel(rec);
    });
    menu.addEventListener('click', (e) => {
      const opt = e.target.closest('.sel-opt');
      if (!opt) return;
      // pickSel 会 dispatch change → selSync 重建 menu，把当前点击的节点从
      // DOM 里摘掉。事件继续冒泡到 document 时，relEl.contains(e.target)
      // 对已脱离节点为 false，弹窗会被误判成「点外面」而关闭（实测）。
      e.stopPropagation();
      pickSel(rec, opt.dataset.value);
    });
    wrap.addEventListener('keydown', (e) => {
      const open = wrap.classList.contains('open');
      if (!open && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
        e.preventDefault();
        openSel(rec);
      } else if (open && e.key === 'Escape') {
        e.preventDefault();
        closeAllSels();
        btn.focus();
      } else if (open && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
        e.preventDefault();
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        focusHot(rec, rec.hot + delta, delta);
      } else if (open && ['Enter', ' '].includes(e.key)) {
        e.preventDefault();
        const opt = menu.querySelectorAll('.sel-opt')[rec.hot];
        if (opt) pickSel(rec, opt.dataset.value);
      } else if (open && e.key === 'Tab') {
        closeAllSels();
        btn.focus();
      }
    });
    native.addEventListener('change', () => selSync());
  });

  // 全局收起只挂一次：buildSels 会被目录行重复调用，
  // 每次都加一对 document 监听就是内存泄漏（还会让 Escape 逻辑跑 N 遍）。
  if (!buildSels.bound) {
    buildSels.bound = true;
    document.addEventListener('click', closeAllSels);
    document.addEventListener('scroll', e => {
      const active = selList.find(rec => rec.menu.matches(':popover-open'));
      if (active && !active.menu.contains(e.target)) {
        // 滚动事件可能晚于菜单打开才派发；仅在锚点实际移动时收起。
        const rect = active.btn.getBoundingClientRect();
        if (rect.top !== active.anchorTop || rect.left !== active.anchorLeft) closeAllSels();
      }
    }, true);
    window.addEventListener('resize', () => {
      closeAllSels();
    });
  }
}

function selSync(){
  selList.forEach(rec => {
    const { native, wrap, btn, menu, label } = rec;
    const val = native.value;
    const opts = [...native.options];
    const hit = opts.find(o => o.value === val);
    btn.disabled = native.disabled;
    const valueLabel = hit ? hit.textContent : (opts[0]?.textContent || '');
    btn.querySelector('.lbl').textContent = valueLabel;
    if (label) btn.setAttribute('aria-label', [label, valueLabel].filter(Boolean).join(' · '));
    // 只有筛选条那档才有"已筛选"高亮；表单/行内档永远有值，高亮反而像报错
    const isCompact = !wrap.classList.contains('sel--field') && !wrap.classList.contains('sel--inline');
    wrap.classList.toggle('on', isCompact && !!val && !!hit && hit.value !== '');
    menu.innerHTML = opts.length
      ? opts.map((o, index) => {
          const sel = o.value === val ? 'true' : 'false';
          return '<div class="sel-opt" role="option" id="' + menu.id + '-' + index
            + '" aria-disabled="' + Boolean(o.disabled) + '" aria-selected="' + sel
            + '" data-value="' + esc(o.value) + '"><span>' + esc(o.textContent) + '</span></div>';
        }).join('')
      : '<div class="sel-empty">没有可选项</div>';
    if (rec.hot >= opts.length) rec.hot = opts.length - 1;
  });
}

function openSel(rec){
  closeAllSels();
  if (rec.btn.disabled) return;
  rec.wrap.classList.add('open');
  rec.btn.setAttribute('aria-expanded', 'true');
  const { menu, btn, wrap } = rec;
  const anchor = btn.getBoundingClientRect();
  rec.anchorTop = anchor.top;
  rec.anchorLeft = anchor.left;
  showOptions(menu, btn, wrap.classList.contains('sel--field'));
  const opts = [...menu.querySelectorAll('.sel-opt')];
  const selected = opts.findIndex(o => o.getAttribute('aria-selected') === 'true' && o.getAttribute('aria-disabled') !== 'true');
  rec.hot = -1;
  menu.focus({ preventScroll:true });
  focusHot(rec, Math.max(0, selected));
}

function showOptions(menu, anchor, field){
  const r = anchor.getBoundingClientRect();
  menu.style.width = field ? Math.min(r.width, innerWidth - 16) + 'px' : 'max-content';
  menu.style.minWidth = field ? '0' : Math.min(innerWidth - 16, Math.max(r.width, 104)) + 'px';
  menu.style.maxHeight = '288px';
  if (!menu.matches(':popover-open')) menu.showPopover();
  const below = Math.max(0, innerHeight - r.bottom - 14);
  const above = Math.max(0, r.top - 14);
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
  const el = opts[rec.hot];
  rec.menu.setAttribute('aria-activedescendant', el.id);
  scrollOptionIntoView(rec.menu, el);
}

function scrollOptionIntoView(menu, option){
  const { top, bottom } = option.getBoundingClientRect();
  const panel = menu.getBoundingClientRect();
  if (top < panel.top) menu.scrollTop -= panel.top - top;
  if (bottom > panel.bottom) menu.scrollTop += bottom - panel.bottom;
}

function pickSel(rec, value){
  if (!Array.from(rec.native.options).some(option => option.value === value && !option.disabled)) return;
  rec.native.value = value;
  rec.native.dispatchEvent(new Event('change', { bubbles: true }));
  closeAllSels();
  rec.btn.focus();
}

/* ---------------- 模型选择：可搜索组合框 ----------------
   原来是一个 input + <datalist>，弹出层是浏览器原生的，
   跟页面材质完全不搭（灰底、无圆角、条目挤成一行）。
   现在自己渲染菜单：输入即过滤，上下键选，Enter 确认，也允许自由输入。 */

let modelItems = [];        // [{ id, name, vision }]
let rolePrompts = [];
let capabilitiesInfo = [];
let modelHot = -1;
let modelOpen = false;
let modelQuery = '';

function modelFilter(q){
  const s = String(q || '').trim().toLowerCase();
  if (!s) return modelItems;
  return modelItems.filter(m =>
    String(m.id).toLowerCase().includes(s) || String(m.name || '').toLowerCase().includes(s));
}

function renderModelMenu(q){
  const menu = $('#modelMenu');
  if (!menu) return;
  const list = modelFilter(q);
  $('#c-model').removeAttribute('aria-activedescendant');
  if (!modelItems.length) {
    menu.innerHTML = '<div class="sel-empty">没有拉到模型清单</div>';
    return;
  }
  if (!list.length) {
    menu.innerHTML = '<div class="sel-empty">没有匹配的模型，回车就用你输入的这句</div>';
    return;
  }
  const cur = $('#c-model').value.trim();
  menu.innerHTML = list.map((m, i) => {
    const sel = m.id === cur ? 'true' : 'false';
    const sub = m.vision ? '<span class="sub">图片</span>' : '';
    return '<div class="sel-opt" role="option" id="model-option-' + i + '" aria-selected="' + sel
      + '" data-idx="' + i + '"><span>' + esc(m.id) + '</span>' + sub + '</div>';
  }).join('');
  modelHot = Math.min(Math.max(modelHot, 0), list.length - 1);
  markModelHot();
}

function markModelHot(){
  const opts = [...document.querySelectorAll('#modelMenu .sel-opt')];
  opts.forEach((el, k) => el.classList.toggle('hot', k === modelHot));
  const el = opts[modelHot];
  if (el) {
    $('#c-model').setAttribute('aria-activedescendant', el.id);
    scrollOptionIntoView($('#modelMenu'), el);
  }
}

function openModelMenu(q){
  const wrap = $('#modelCombo');
  if (!wrap) return;
  modelOpen = true; modelHot = 0;
  modelQuery = q;
  wrap.classList.add('open');
  $('#c-model').setAttribute('aria-expanded', 'true');
  renderModelMenu(q);
  showOptions($('#modelMenu'), wrap, true);
  markModelHot();
}

function closeModelMenu(){
  const wrap = $('#modelCombo');
  if (!wrap) return;
  modelOpen = false;
  wrap.classList.remove('open');
  $('#c-model').setAttribute('aria-expanded', 'false');
  $('#c-model').removeAttribute('aria-activedescendant');
  const menu = $('#modelMenu');
  if (typeof menu.hidePopover === 'function' && menu.matches(':popover-open')) menu.hidePopover();
}

function pickModel(id){
  $('#c-model').value = id;
  closeModelMenu();
  $('#c-model').focus();
}

function wireModelCombo(){
  const wrap = $('#modelCombo');
  const input = $('#c-model');
  const menu = $('#modelMenu');
  if (!wrap || !input || !menu) return;
  if (typeof menu.showPopover !== 'function') {
    $('#modelToggle').hidden = true;
    ['role', 'aria-controls', 'aria-expanded'].forEach(name => input.removeAttribute(name));
    const choices = document.createElement('datalist');
    choices.id = 'modelChoices';
    wrap.append(choices);
    input.setAttribute('list', choices.id);
    return;
  }
  menu.setAttribute('popover', 'manual');

  input.addEventListener('input', () => { modelHot = 0; openModelMenu(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!modelOpen) return openModelMenu(input.value);
      modelHot = Math.min(modelHot + 1, modelFilter(modelQuery).length - 1);
      markModelHot();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      modelHot = Math.max(modelHot - 1, 0);
      markModelHot();
    } else if (e.key === 'Enter') {
      const list = modelFilter(modelQuery);
      if (modelOpen && list[modelHot]) { e.preventDefault(); pickModel(list[modelHot].id); }
      else closeModelMenu();
    } else if (e.key === 'Escape' && modelOpen) {
      e.preventDefault();
      closeModelMenu();
    } else if (e.key === 'Tab') {
      closeModelMenu();
    }
  });

  $('#modelToggle')?.addEventListener('click', (e) => {
    e.preventDefault();
    if (modelOpen) closeModelMenu();
    else { input.focus(); openModelMenu(''); }
  });

  menu.addEventListener('click', (e) => {
    const opt = e.target.closest('.sel-opt');
    if (!opt) return;
    const m = modelFilter(modelQuery)[Number(opt.dataset.idx)];
    if (m) pickModel(m.id);
  });

  // 点别处收起
  document.addEventListener('click', (e) => {
    if (!modelOpen) return;
    if (!wrap.contains(e.target)) closeModelMenu();
  });
  $('#cfg').addEventListener('close', closeModelMenu);
  $('#cfg .dlg-content').addEventListener('scroll', closeModelMenu);
  window.addEventListener('resize', closeModelMenu);
}

/* ---------------- 通用「模型下拉」组件 ----------------
   设置里的 #c-model 是固定一条；项目默认模型、查证模型、会话模型
   也需要同样的搜索/键盘体验。这里抽一个实例化的组合框：
   每个实例自己管开关、热点和过滤，互不串味。

   用法：
     const combo = createModelCombo({ input, menu, toggle, getAgent });
     combo.refresh();          // 按当前 Agent 重取候选
     combo.value() / combo.setValue(v)

   候选按 Agent 过滤：opencode 用 `magpie/xxx`，codex 用 `gpt-...`，
   其它（magpie 全局通道）用不带前缀的清单。 */

const modelCatalogue = { magpie: [], opencode: [], codex: [] };

function catalogueForAgent(agent){
  const a = String(agent || '').trim();
  const list = (a === 'opencode' ? modelCatalogue.opencode
    : a === 'codex' ? modelCatalogue.codex
      : modelCatalogue.magpie) || [];
  return list.map(m => ({ id: String(m.id), name: m.name || '' }))
    .sort((x, y) => x.id.localeCompare(y.id));
}

function loadModelCatalogue(payload){
  const agents = (payload && payload.agents) || {};
  modelCatalogue.magpie = agents.magpie || payload?.data || [];
  modelCatalogue.opencode = agents.opencode || [];
  modelCatalogue.codex = agents.codex || [];
}

let modelCatalogueLoading = null;
// 项目 / 会话的模型下拉可能在用户第一次打开设置之前就被用到，按需拉一次。
async function ensureModelCatalogue(){
  if (modelCatalogue.magpie.length || modelCatalogue.opencode.length
    || modelCatalogue.codex.length) return;
  if (!modelCatalogueLoading) {
    modelCatalogueLoading = api('GET', '/api/models')
      .then(loadModelCatalogue)
      .catch(() => {})
      .finally(() => { modelCatalogueLoading = null; });
  }
  await modelCatalogueLoading;
}

// 角色的「目标 Agent」和「默认模型」要和后端 resolveRoleDefaults 同一套口径：
// 角色显式指定的 Agent 优先于项目默认；项目 default_model 只在 Agent 相同时采用。
let appRoleDefaults = null;
async function ensureRoleDefaults(){
  if (appRoleDefaults) return appRoleDefaults;
  try { appRoleDefaults = (await api('GET', '/api/settings')).role_defaults || {}; }
  catch { appRoleDefaults = {}; }
  return appRoleDefaults;
}
function roleDefaultFor(role){
  return (appRoleDefaults && appRoleDefaults[role]) || { agent: '', model: '' };
}
function agentForTaskRole(role){
  if (role === 'verification') return 'opencode';
  const p = projectForTask(drTask) || {};
  return roleDefaultFor(role).agent || p.default_agent || 'opencode';
}
function modelForTaskRole(role, agent){
  const p = projectForTask(drTask) || {};
  const rd = roleDefaultFor(role);
  const a = String(agent || '').trim();
  if (role === 'verification') {
    return p.verify_model
      || ((!p.default_agent || p.default_agent === 'opencode') ? p.default_model : '')
      || rd.model || '';
  }
  if (p.default_agent && a === p.default_agent && p.default_model) return p.default_model;
  return rd.model || '';
}

let comboSeq = 0;

function createModelCombo(opts = {}){
  const input = opts.input;
  const menu = opts.menu;
  const toggle = opts.toggle;
  const getAgent = typeof opts.getAgent === 'function' ? opts.getAgent : () => '';
  if (!input || !menu) return { refresh(){}, setValue(){}, value(){ return ''; } };
  const prefix = 'combo' + (++comboSeq);
  let items = [];
  let open = false;
  let hot = 0;
  let query = '';
  let picked = null;

  function filter(q){
    const s = String(q || '').trim().toLowerCase();
    if (!s) return items;
    return items.filter(m => m.id.toLowerCase().includes(s) || String(m.name).toLowerCase().includes(s));
  }

  function render(q){
    const list = filter(q);
    input.removeAttribute('aria-activedescendant');
    if (!items.length) {
      menu.innerHTML = '<div class="sel-empty">没有拉到这个 Agent 的模型清单</div>';
      return;
    }
    if (!list.length) {
      menu.innerHTML = '<div class="sel-empty">没有匹配的模型，回车就用你输入的这句</div>';
      return;
    }
    const cur = input.value.trim();
    menu.innerHTML = list.map((m, i) => {
      const sel = m.id === cur ? 'true' : 'false';
      return '<div class="sel-opt" role="option" id="' + prefix + '-opt-' + i + '" aria-selected="' + sel
        + '" data-idx="' + i + '"><span>' + esc(m.id) + '</span></div>';
    }).join('');
    hot = Math.min(Math.max(hot, 0), list.length - 1);
    mark();
  }

  function mark(){
    const opts = [...menu.querySelectorAll('.sel-opt')];
    opts.forEach((el, k) => el.classList.toggle('hot', k === hot));
    const el = opts[hot];
    if (el) {
      input.setAttribute('aria-activedescendant', el.id);
      scrollOptionIntoView(menu, el);
    }
  }

  function openMenu(q){
    if (typeof menu.showPopover !== 'function') return;   // 老浏览器走 datalist
    open = true; hot = 0; query = q;
    const wrap = input.closest('.combo');
    if (wrap) wrap.classList.add('open');
    input.setAttribute('aria-expanded', 'true');
    render(q);
    showOptions(menu, wrap || input, true);
    mark();
  }

  function close(){
    if (!open) return;
    open = false;
    const wrap = input.closest('.combo');
    if (wrap) wrap.classList.remove('open');
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    if (typeof menu.hidePopover === 'function' && menu.matches(':popover-open')) menu.hidePopover();
  }

  function pick(id){
    input.value = id;
    picked = id;
    opts.onPick?.();
    close();
    input.focus();
  }

  function refresh(){
    items = catalogueForAgent(getAgent());
    if (!menu.id) menu.id = prefix + '-menu';
    input.setAttribute('aria-controls', menu.id);
    if (typeof menu.showPopover !== 'function') {
      let dl = input.list ? document.getElementById(input.list) : null;
      if (!dl) {
        dl = document.createElement('datalist');
        dl.id = prefix + '-choices';
        document.body.appendChild(dl);
        input.setAttribute('list', dl.id);
      }
      dl.replaceChildren(...items.map(m => new Option(m.name || m.id, m.id)));
      return;
    }
    menu.setAttribute('popover', 'manual');
    if (toggle) toggle.hidden = false;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', open ? 'true' : 'false');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
  }

  input.addEventListener('input', () => { hot = 0; openMenu(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) return openMenu(input.value);
      hot = Math.min(hot + 1, filter(query).length - 1);
      mark();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      hot = Math.max(hot - 1, 0);
      mark();
    } else if (e.key === 'Enter') {
      const list = filter(query);
      if (open && list[hot]) { e.preventDefault(); pick(list[hot].id); }
      else close();
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') {
      close();
    }
  });
  toggle?.addEventListener('click', (e) => {
    e.preventDefault();
    if (open) close();
    else { input.focus(); openMenu(''); }
  });
  menu.addEventListener('click', (e) => {
    const opt = e.target.closest('.sel-opt');
    if (!opt) return;
    const m = filter(query)[Number(opt.dataset.idx)];
    if (m) pick(m.id);
  });
  document.addEventListener('click', (e) => {
    if (!open) return;
    const wrap = input.closest('.combo');
    const inside = wrap
      ? wrap.contains(e.target)
      : (input.contains(e.target) || menu.contains(e.target));
    if (!inside) close();
  }, { signal: opts.signal });

  return {
    refresh, close,
    setValue(v){ input.value = v || ''; picked = v || null; },
    value(){ return input.value.trim(); }
  };
}

/* 组合框的标准 DOM：输入框 + 展开按钮 + 菜单。 */
function comboMarkup(id, placeholder, extraStyle = ''){
  return '<div class="combo" id="' + id + 'Combo" style="' + extraStyle + '">'
    + '<input id="' + id + '" placeholder="' + esc(placeholder) + '" autocomplete="off" spellcheck="false">'
    + '<button type="button" class="combo-toggle" id="' + id + 'Toggle" aria-label="展开模型清单">'
    + '<svg viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.6 4.6L6 8l3.4-3.4" '
    + 'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>'
    + '<div class="sel-menu" role="listbox" id="' + id + 'Menu"></div></div>';
}

function comboFrom(id, getAgent, signal, onPick){
  return createModelCombo({
    input: document.getElementById(id),
    menu: document.getElementById(id + 'Menu'),
    toggle: document.getElementById(id + 'Toggle'),
    getAgent, signal, onPick
  });
}

function syncFilterUI(){
  const proj = $('#project');
  if (proj) proj.value = navProject;
  refreshGo();
  // 选中的筛选项高亮，未选中的低调。项目那格看 navProject ——
  // 项目筛选只有一个来源，filters.project 那一路已经删掉了
  [['#project', navProject], ['#priority', filters.priority], ['#category', filters.category], ['#fltSearch', filters.q]]
    .forEach(([sel, val]) => { const el = $(sel); if (el) el.classList.toggle('on', !!val); });
  selSync();
  const reset = $('#fltReset');
  if (reset) reset.hidden = !(navProject || filters.priority || filters.category || filters.q);
  const crumb = $('#crumbView');
  // 面包屑跟着视图走：它回答「我现在在哪一层」，不是装饰
  const VIEW_CRUMB = { home:'工作台', clarify:'待澄清', archived:'归档' };
  if (crumb) {
    crumb.textContent = navProject
      ? (isInbox(navProject) ? '未分配' : navProject)
      : (VIEW_CRUMB[navView] || '任务');
  }
  const h1 = document.querySelector('header.top h1');
  if (h1) {
    const map = { all: '全部任务', todo: '未开始', doing: '进行中', done: '已完成',
      clarify: '待澄清', archived: '归档' };
    // 「默认」是收件筐，标题不能只写「默认」两个字 —— 那看起来像个普通项目
    const projName = isInbox(navProject) ? '未分配' : navProject;
    // 项目和状态是两个独立的维度，可以叠加。堆着的时候标题必须两个都说，
    // 否则「诺华 + 未开始」会写成「未开始」，看着像项目筛选丢了。
    const statusName = navFilter && navFilter !== 'all' ? map[navFilter] : '';
    h1.textContent = (projName && statusName) ? (projName + ' · ' + statusName)
      : (projName || (navView === 'board'
        ? (map[navFilter] || '全部任务')
        : (map[navView] || '全部任务')));
  }
}

/* 顶部状态导航（全部 / 未开始 / 进行中 / 已完成）
   这里以前有 `navProject = ''` —— 点一下「未开始」，刚选的项目就被清掉了，
   于是「选了项目再点状态」等于两件事互相取消。项目和状态本来可以叠加：
   留项目、换状态；再点一次当前状态 = 退回「全部」。
   「全部任务」这一行仍然清空项目（它的语义就是"什么都别筛"）。 */
document.querySelectorAll('#navMenu .nav-link[data-filter]').forEach(el => {
  el.addEventListener('click', () => {
    const next = el.dataset.filter;
    navFilter = (next !== 'all' && navFilter === next) ? 'all' : next;
    navView = 'board';
    if (navFilter === 'all') { navProject = ''; dockProjectOverride = null; }
    syncFilterUI();
    render();
    renderSidebar();
  });
});

/* ---------------- 布局：底栏收起 / 自动撑高 ---------------- */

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

