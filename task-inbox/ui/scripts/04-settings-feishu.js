/* ---------------- 设置面板 & 飞书 ---------------- */
let backendStatus = null, archivedProjects = [], showArchivedProjects = false;

async function loadArchivedProjects(){
  try { archivedProjects = ((await api('GET', '/api/projects?include_archived=1')).projects || []).filter(p => p.archived_at); }
  catch { archivedProjects = []; }
}

const latestRolePrompt = role => rolePrompts.filter(p => p.role === role).sort((a, b) => b.version - a.version)[0] || null;

function renderRolePromptEditor(){
  const sel = $('#c-role');
  if (!sel) return;
  sel.innerHTML = optsHtml(['plan', 'dev', 'review', 'test', 'verification'].map(r => [r, AGENT_ROLE_LABEL[r] || r]), sel.value || 'plan');
  buildSels($('#cfgForm'));
  const p = latestRolePrompt(sel.value || 'plan');
  $('#c-role-prompt').value = p ? p.prompt : '';
  $('#c-role-hint').textContent = p ? `当前 v${p.version} · ${p.source || 'default'}` : '还没有版本';
  selSync();
}

function renderCapabilityList(){
  const host = $('#c-capabilities');
  if (!host) return;
  host.innerHTML = (capabilitiesInfo || []).map(c => {
    const caps = c.capabilities || {};
    const actions = ['session_resume', 'stop', 'export', 'read_only', 'write', 'shell']
      .filter(k => caps[k]).map(k => k + (caps[k] === true ? '' : '=' + caps[k]));
    return `<div class="cap-row"><b>${esc(c.adapter)}</b> · ${esc(c.version || 'version unknown')} · ${c.available ? '可用' : '不可用'}<div class="cap-sub">${esc(actions.join(' · ') || '能力未登记')}</div></div>`;
  }).join('') || '<div class="hint">没有能力登记</div>';
}

const ROLE_DEFAULT_LABELS = {
  plan:'规划', dev:'开发', design_review:'方案审阅', impl_review:'实现审阅',
  plan_peer:'盲写对照', design_review_strong:'强模型复核', review:'审阅（兜底）', test:'测试', verification:'查证'
};
const CFG_CORE_ROLES = ['plan', 'dev', 'design_review', 'impl_review'];
let roleDefaultCombos = [];
const ROLE_QUICK_GROUPS = [
  { key:'build', label:'规划与开发主力', roles:['plan', 'dev'], hint:'同步设置「规划」与「开发」' },
  { key:'review', label:'独立审阅把关', roles:['design_review', 'impl_review'], hint:'同步设置「方案审阅」与「实现审阅」' }
];
const AGENT_OPT_PAIRS = [['', '默认'], ['opencode', 'OpenCode'], ['codex', 'Codex']];
const EFFORT_OPT_PAIRS = [['', '默认档位'], ...['low', 'medium', 'high', 'max', 'xhigh'].map(v => [v, v])];

function syncRoleExtraVisibility(){
  const host = $('#roleDefaults'), toggle = $('#cfgRoleShowExtra');
  if (host && toggle) host.classList.toggle('role-compact', !toggle.checked);
}

function renderRoleDefaults(settings){
  const host = $('#roleDefaults'), rd = settings.role_defaults || {}, roles = Object.keys(ROLE_DEFAULT_LABELS);
  const advanced = roles.filter(r => !CFG_CORE_ROLES.includes(r)), advDetails = host.querySelector('.cfg-role-more');
  const customized = advanced.filter(r => {
    const { agent, model, effort, skill } = rd[r] || {};
    return agent || model || effort || (skill && skill !== (r === 'design_review_strong' ? 'design-review' : ''));
  }).length;
  advDetails.querySelector('summary').textContent = `进阶与兜底角色（${advanced.length} 个，已自定义 ${customized} 个）`;
  if (customized) advDetails.open = true;

  const extraToggle = $('#cfgRoleShowExtra');
  if (extraToggle) {
    extraToggle.checked = CFG_CORE_ROLES.some(r => !!(rd[r]?.effort || rd[r]?.skill));
    if (!extraToggle.dataset.wired) { extraToggle.dataset.wired = '1'; extraToggle.addEventListener('change', syncRoleExtraVisibility); }
    syncRoleExtraVisibility();
  }

  const head = '<div class="role-default-line role-default-head" aria-hidden="true"><span>角色</span><span>Agent</span><span>模型</span><span class="role-extra-col">推理档位</span><span class="role-extra-col">技能</span></div>';
  const rowMarkup = role => {
    const label = ROLE_DEFAULT_LABELS[role], v = rd[role] || {};
    return `<div class="role-default-line role-default-row" data-role="${role}"><span>${esc(label)}</span>`
      + `<div><span class="cfg-label" aria-hidden="true">Agent</span><select class="sel-native" data-sel="inline" aria-label="${esc(label)} Agent">${optsHtml(AGENT_OPT_PAIRS, v.agent || '')}</select></div>`
      + `<div><label class="cfg-label" for="c-rd-${role}">模型</label>${comboMarkup('c-rd-' + role, '留空 = 不指定')}</div>`
      + `<div class="role-extra-col"><span class="cfg-label" aria-hidden="true">推理档位</span><select class="sel-native" data-sel="inline" data-role-effort aria-label="${esc(label)} 推理档位">${optsHtml(EFFORT_OPT_PAIRS, v.effort || '')}</select></div>`
      + `<div class="role-extra-col"><span class="cfg-label" aria-hidden="true">技能</span><input data-role-skill aria-label="${esc(label)} 技能" placeholder="留空 = 内置默认" value="${esc(v.skill || '')}"></div></div>`;
  };
  const quickHost = $('#cfg-role-quick');
  if (quickHost) {
    quickHost.innerHTML = '<h3>常用快捷配置</h3>' + ROLE_QUICK_GROUPS.map(g =>
      `<div class="role-quick-row" data-quick-group="${g.key}"><div class="role-quick-label"><b>${esc(g.label)}</b><small data-quick-status="${g.key}">${esc(g.hint)}</small></div>`
      + `<select class="sel-native" data-sel="inline" data-quick-agent="${g.key}" aria-label="${esc(g.label)} Agent">${optsHtml(AGENT_OPT_PAIRS, '')}</select>`
      + `${comboMarkup('c-rq-' + g.key, '留空 = 不指定')}<button type="button" class="btn" data-quick-apply="${g.key}">应用到两个角色</button></div>`).join('');
  }
  $('#cfg-role-core').innerHTML = head + CFG_CORE_ROLES.map(rowMarkup).join('');
  $('#cfg-role-advanced').innerHTML = head + advanced.map(rowMarkup).join('');
  buildSels(host); selSync();

  let syncRoleQuickDisplay = () => {};
  roleDefaultCombos = roles.map(role => {
    const row = host.querySelector('.role-default-row[data-role="' + role + '"]');
    const agentSel = row.querySelector('select'), effortSel = row.querySelector('[data-role-effort]');
    const modelInput = row.querySelector('#c-rd-' + role);
    modelInput.setAttribute('aria-label', ROLE_DEFAULT_LABELS[role] + ' 模型');
    const combo = comboFrom('c-rd-' + role, () => agentSel.value || 'opencode', undefined, modelChanged);
    combo.setValue(rd[role]?.model);
    let previous = combo.value(), beforeMax = null;
    effortSel.addEventListener('change', () => { beforeMax = null; });
    function modelChanged(){
      const model = combo.value();
      if (model === previous) return;
      previous = model;
      if ((agentSel.value || 'opencode') === 'opencode' && /(^|\/)glm-5\.3-flash$/i.test(model)) { beforeMax ??= effortSel.value; effortSel.value = 'max'; }
      else if (beforeMax !== null) { effortSel.value = beforeMax; beforeMax = null; }
      selSync(); syncRoleQuickDisplay();
    }
    modelInput.addEventListener('change', modelChanged);
    combo.refresh();
    agentSel.addEventListener('change', () => { combo.setValue(''); modelChanged(); combo.refresh(); });
    return { role, agentSel, combo, effortSel, skillInput: row.querySelector('[data-role-skill]') };
  });

  if (quickHost) {
    const byRole = new Map(roleDefaultCombos.map(item => [item.role, item]));
    let applyingGroup = false;
    const syncQuickDisplay = () => {
      if (applyingGroup) return;
      for (const g of ROLE_QUICK_GROUPS) {
        const items = g.roles.map(r => byRole.get(r)).filter(Boolean);
        const agents = new Set(items.map(x => x.agentSel.value || '')), models = new Set(items.map(x => x.combo.value() || ''));
        const status = quickHost.querySelector('[data-quick-status="' + g.key + '"]'), qAgent = quickHost.querySelector('[data-quick-agent="' + g.key + '"]');
        const same = agents.size === 1 && models.size === 1;
        if (qAgent) qAgent.value = same ? [...agents][0] : '';
        g._combo?.setValue(same ? [...models][0] : ''); g._combo?.refresh();
        if (status) status.textContent = same ? g.hint : '各角色独立配置；点击应用才会同步覆盖 Agent 和模型';
      }
      selSync();
    };
    for (const g of ROLE_QUICK_GROUPS) {
      const qAgent = quickHost.querySelector('[data-quick-agent="' + g.key + '"]');
      g._combo = comboFrom('c-rq-' + g.key, () => qAgent.value || 'opencode', undefined, () => {});
      quickHost.querySelector('#c-rq-' + g.key)?.setAttribute('aria-label', g.label + ' 模型');
      quickHost.querySelector('[data-quick-apply="' + g.key + '"]')?.addEventListener('click', () => {
        applyingGroup = true;
        for (const r of g.roles) {
          const item = byRole.get(r);
          if (!item) continue;
          item.agentSel.value = qAgent.value || ''; item.combo.setValue(g._combo.value() || ''); item.combo.refresh();
          item.agentSel.closest('.role-default-row')?.querySelector('#c-rd-' + r)?.dispatchEvent(new Event('change', { bubbles: true }));
        }
        applyingGroup = false; selSync(); syncQuickDisplay();
      });
      qAgent.addEventListener('change', () => { g._combo.setValue(''); g._combo.refresh(); });
    }
    syncRoleQuickDisplay = syncQuickDisplay;
    for (const item of roleDefaultCombos) {
      item.agentSel.addEventListener('change', syncQuickDisplay);
      item.agentSel.closest('.role-default-row')?.querySelector('#c-rd-' + item.role)?.addEventListener('change', syncQuickDisplay);
    }
    syncQuickDisplay();
  }
}

function collectRoleDefaults(){
  const out = {};
  for (const item of roleDefaultCombos) out[item.role] = { agent: item.agentSel.value || '', model: item.combo.value() || '', effort: item.effortSel.value || '', skill: item.skillInput.value.trim() };
  return out;
}

const feishuSelect = (name, label, items, selected) =>
  `<div class="field"><label for="${name}">${label}</label><select id="${name}" class="sel-native" data-sel="field">${optsHtml(items, selected)}</select></div>`;

function feishuConversationFields(id, binding, defaults = false){
  const agents = [['', defaults ? '未配置' : '继承默认'], ['codex', 'Codex'], ['opencode', 'OpenCode']];
  const efforts = [['', defaults ? 'CLI 默认' : '继承默认 / CLI 默认'], ...['low', 'medium', 'high', 'max', 'xhigh'].map(v => [v, v])];
  return feishuSelect(id + '-agent', defaults ? '默认对话 Agent' : '对话 Agent', agents, binding.chat_agent || '')
    + `<div class="field"><label for="${id}-model">${defaults ? '默认模型' : '对话模型'}</label>${comboMarkup(id + '-model', defaults ? '留空使用 CLI 默认' : '留空继承默认 / 使用 CLI 默认')}</div>`
    + feishuSelect(id + '-effort', defaults ? '默认档位' : '对话档位', efforts, binding.chat_effort || '');
}

function wireFeishuConversation(id, binding, signal){
  const agent = document.getElementById(id + '-agent'), effort = document.getElementById(id + '-effort'), defaults = document.getElementById('f-default-agent');
  const combo = comboFrom(id + '-model', () => agent.value || defaults?.value, signal);
  const refreshCombo = () => { combo.close(); combo.refresh(); };
  combo.setValue(binding.chat_model); refreshCombo();
  agent.addEventListener('change', refreshCombo);
  if (defaults && agent !== defaults) defaults.addEventListener('change', refreshCombo, { signal });
  return () => ({ chat_agent: agent.value, chat_model: combo.value(), chat_effort: effort.value });
}

let defaultFeishuConversation, defaultFeishuFields, feishuStatusTimer, feishuChatFields;
let feishuChats = [], feishuPolicy = {}, feishuUsageByChat = new Map();
const feishuCompactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const feishuSessionLabels = new Map(), feishuSecurityChecks = new Set();
const feishuOpenGroupWarning = '多人开放群为防通过只读 Shell 读取本机其它文件，请使用 OpenCode，或开启「仅限主人/白名单」后再使用 Codex。';

function collectFeishuSettings(){
  return {
    enabled: $('#f-enabled').checked, app_id: $('#f-app-id').value.trim(), app_secret: $('#f-app-secret').value.trim(),
    domain: $('#f-domain').value, dm_enabled: $('#f-dm').checked, show_usage_footer: $('#f-usage-footer').checked,
    ...($('#f-owner').value === $('#f-owner').defaultValue ? {} : { owner_open_id: $('#f-owner').value.trim() }),
    ...($('#f-owner-name').value === $('#f-owner-name').defaultValue ? {} : { owner_name: $('#f-owner-name').value.trim() }),
    notify_level: $('#f-level').value, allowed_open_ids: $('#f-allowed').value.split(/[\s,，]+/).filter(Boolean),
    ...defaultFeishuConversation?.()
  };
}

function fillFeishuSettings(feishu = {}){
  feishuPolicy = feishu;
  $('#f-enabled').checked = !!feishu.enabled;
  $('#f-app-id').value = feishu.app_id || '';
  $('#f-app-secret').value = '';
  $('#f-app-secret').placeholder = feishu.app_secret_set ? '已保存，留空保留原密钥' : '输入 App Secret';
  $('#f-domain').value = feishu.domain || 'feishu';
  $('#f-dm').checked = feishu.dm_enabled !== false;
  $('#f-usage-footer').checked = feishu.show_usage_footer === true;
  $('#f-owner').defaultValue = $('#f-owner').value = feishu.owner_open_id || '';
  $('#f-owner-name').defaultValue = $('#f-owner-name').value = feishu.owner_name || '';
  $('#f-level').value = feishu.notify_level || 'action';
  $('#f-allowed').value = (feishu.allowed_open_ids || []).join(', ');
  $('#f-test-result').textContent = '';
  const defaults = $('#f-default-chat');
  defaultFeishuFields?.abort();
  defaultFeishuFields = new AbortController();
  defaults.innerHTML = feishuConversationFields('f-default', feishu, true);
  defaultFeishuConversation = wireFeishuConversation('f-default', feishu, defaultFeishuFields.signal);
  buildSels(defaults); selSync();
}

const showFeishuSession = (label, b) => { label.textContent = b?.external_session_id ? '会话已建立 · ' + b.external_session_id.slice(0, 8) + '…' : '会话尚未建立'; };
const feishuChatUsageText = row => { const t = v => feishuCompactTokens.format(v).toLowerCase(); return `今日 ${t(row.today_tokens)} · 累计 ${t(row.total_tokens)} token · 缓存 ${row.cache_hit_rate}%`; };
function showFeishuChatUsage(label){ const u = feishuUsageByChat.get(label.dataset.feishuUsage); label.hidden = !u; label.textContent = u ? feishuChatUsageText(u) : ''; }

async function updateFeishuUsage(){
  const button = $('#f-usage-refresh'), status = $('#f-usage-status');
  if (button.disabled) return;
  button.disabled = true; status.hidden = false; status.textContent = '正在读取用量…';
  try {
    const { totals, by_chat, by_model, by_sender } = await api('GET', '/api/feishu/usage');
    feishuUsageByChat = new Map(by_chat.map(row => [row.chat_id, row]));
    const usageText = row => `${row.total_tokens.toLocaleString('zh-CN')} token · ${row.turns} 次对话 · 缓存 ${row.cache_hit_rate}%`;
    $('#f-usage-totals').innerHTML = [['今日', totals.today], ['近 7 天', totals.week], ['累计', totals.all]].map(([l, r]) => `<div>${l} · ${usageText(r)}</div>`).join('');
    const roles = { project:'项目群', admin:'管理群', chat:'纯聊天', personal:'私聊' };
    for (const [type, items] of [
      ['chat', by_chat.map(r => [r.chat_name || r.chat_id, [roles[r.role], feishuChatUsageText(r)].filter(Boolean).join(' · ')])],
      ['model', by_model.map(r => [[r.agent, r.model || '默认模型'].filter(Boolean).join(' / '), usageText(r)])],
      ['sender', by_sender.map(r => [r.sender_name || '未识别发言人', usageText(r)])]
    ]) $('#f-usage-' + type).innerHTML = items.map(([n, u]) => `<li>${esc(n)} · ${u}</li>`).join('');
    $('#f-usage-details').hidden = !totals.all.turns;
    status.textContent = totals.all.turns ? '' : '暂无飞书对话用量记录';
    status.hidden = !!totals.all.turns;
    document.querySelectorAll('#f-chats [data-feishu-usage]').forEach(showFeishuChatUsage);
  } catch (e) { status.textContent = '读取用量失败：' + e.message; }
  finally { button.disabled = false; }
}

async function updateFeishuStatus({ loadBindings = false } = {}){
  try {
    const data = await api('GET', '/api/feishu/status');
    feishuPolicy = data;
    const states = { disabled:'未启用', connecting:'连接中', connected:'已连接', error:'连接失败', disconnected:'未连接' };
    $('#f-status').textContent = [states[data.state], data.bot?.name, data.error].filter(Boolean).join(' · ');
    if (loadBindings) {
      feishuChats = data.bindings.map(binding => ({ chat_id: binding.chat_id, name: binding.chat_name, chat_mode: binding.chat_mode, binding }));
      renderFeishuChats();
    } else {
      for (const check of feishuSecurityChecks) check();
      for (const binding of data.bindings) {
        const onlyPersonal = binding.role === 'personal' && data.bindings.filter(r => r.role === 'personal').length === 1;
        const label = feishuSessionLabels.get(binding.chat_id) || (onlyPersonal && feishuSessionLabels.get('__dm__'));
        if (label) showFeishuSession(label, binding);
      }
    }
    return data.bindings;
  } catch (e) { $('#f-status').textContent = '读取飞书状态失败：' + e.message; return null; }
}

function renderFeishuChats(){
  const list = $('#f-chats');
  feishuChatFields?.abort(); feishuChatFields = new AbortController();
  feishuSessionLabels.clear(); feishuSecurityChecks.clear(); list.replaceChildren();
  const cb = (name, label, checked) => chkHtml(`id="${name}"${checked ? ' checked' : ''}`, label);
  const roles = { project:'项目群', admin:'管理群', chat:'纯聊天', ignored:'忽略' };
  const selectProject = [['', '选择项目'], ...(store.projects || []).map(p => [p.id, p.name])];
  feishuChats.forEach((chat, i) => {
    const group = document.createElement('details');
    group.className = 'field';
    const id = 'f-chat-' + i, binding = chat.binding || {}, personal = chat.chat_mode === 'p2p';
    const name = personal ? (chat.chat_id === '__dm__' ? '私聊（个人）' : '私聊（个人） · ' + chat.chat_id) : chat.name || chat.chat_id;
    const summary = role => personal ? name : name + ' · ' + (roles[role] || '忽略');
    const webSearch = cb(id + '-web-search', '允许联网搜索（OpenCode websearch）', binding.allow_web_search);
    group.innerHTML = `<summary><span>${esc(summary(binding.role))}</span><span class="hint" data-feishu-usage="${esc(binding.chat_id || '')}" hidden></span></summary>`
      + (personal ? '' : feishuSelect(id + '-role', '角色', Object.entries(roles), binding.role || 'ignored')
        + feishuSelect(id + '-project', '项目', selectProject, binding.project_id || '')
        + cb(id + '-notify', '允许推送', binding.notify_enabled !== false)
        + cb(id + '-decisions', '抄送全局待决策', binding.notify_decisions !== false)
        + `<div class="row-inline" data-feishu-security>${cb(id + '-repo', '读项目代码（脱敏快照）', binding.allow_repo_read)}${cb(id + '-restrict', '仅限主人/白名单', binding.restrict_to_allowlist)}${cb(id + '-member-admin', '允许群员删卡、派工、拍板、改状态和归档', binding.allow_member_admin_actions)}${webSearch}</div>`)
      + feishuConversationFields(id, binding) + (personal ? `<div class="row-inline">${webSearch}</div>` : '')
      + `<p class="dlg-error" role="status" data-feishu-security-warning></p><p class="hint" data-feishu-session></p>`
      + `<div class="row-inline"><button type="button" class="primary" data-feishu-save>${personal ? '保存会话配置' : '保存绑定'}</button><button type="button" data-feishu-reset${chat.binding ? '' : ' hidden'}>重置会话</button><button type="button" data-feishu-remove${!personal && chat.binding ? '' : ' hidden'}>移除绑定</button><button type="button" data-feishu-agents aria-expanded="false" aria-controls="${id}-agents"${personal || chat.binding ? '' : ' hidden'}>会话规则与风格</button></div>`
      + `<p class="hint" role="status" data-feishu-result></p>`
      + `<div class="cfg-card" id="${id}-agents" hidden><p class="hint" data-feishu-agents-path></p>`
      + `<div class="field"><label for="${id}-agents-text">AGENTS.md（最多 32 KB）</label><textarea id="${id}-agents-text" rows="6" spellcheck="false" disabled></textarea></div>`
      + `<div class="row-inline"><button type="button" data-feishu-template disabled>填入默认保密模板</button><button type="button" class="primary" data-feishu-agents-save disabled>保存</button></div><p class="hint" role="status" data-feishu-agents-result></p>`
      + `<div class="field"><label for="${id}-style-text">聊天特色（STYLE.md）</label><textarea id="${id}-style-text" rows="3" spellcheck="false" aria-describedby="${id}-style-hint" disabled></textarea><p class="hint" id="${id}-style-hint">每行一条，最多 8 条，每条 150 字。</p></div>`
      + `<div class="row-inline"><button type="button" data-feishu-style-clear disabled>清空特色</button><button type="button" class="primary" data-feishu-style-save disabled>保存特色</button></div><p class="hint" role="status" data-feishu-style-result></p></div>`;
    list.append(group);
    const usageLabel = group.querySelector('[data-feishu-usage]'); showFeishuChatUsage(usageLabel);
    const collect = wireFeishuConversation(id, binding, feishuChatFields.signal);
    const input = s => group.querySelector('#' + id + '-' + s), role = input('role'), warning = group.querySelector('[data-feishu-security-warning]');
    const checkSecurity = () => {
      const blocked = ['project', 'chat'].includes(role?.value) && !input('restrict').checked && !feishuPolicy.allowed_open_ids?.length && (input('agent').value || feishuPolicy.chat_agent) === 'codex';
      warning.textContent = blocked ? feishuOpenGroupWarning : '';
      return blocked;
    };
    const syncRole = () => {
      if (!role) return;
      const project = role.value === 'project', chatRole = role.value === 'chat';
      input('project').parentElement.hidden = !project;
      input('notify').parentElement.hidden = chatRole;
      input('decisions').parentElement.hidden = role.value !== 'admin';
      group.querySelector('[data-feishu-security]').hidden = !project && role.value !== 'admin' && !chatRole;
      input('repo').parentElement.hidden = input('member-admin').parentElement.hidden = !project;
      const saved = chat.binding?.role === role.value ? chat.binding : null;
      input('repo').checked = saved?.allow_repo_read ?? project;
      input('restrict').checked = saved?.restrict_to_allowlist ?? (role.value === 'admin');
      input('member-admin').checked = saved?.allow_member_admin_actions ?? false;
      input('web-search').checked = saved?.allow_web_search ?? false;
      checkSecurity();
    };
    role?.addEventListener('change', syncRole);
    input('restrict')?.addEventListener('change', checkSecurity);
    input('agent').addEventListener('change', checkSecurity);
    feishuSecurityChecks.add(checkSecurity); syncRole();

    const route = '/api/feishu/bindings/' + enc(chat.chat_id);
    const feedback = group.querySelector('[data-feishu-result]'), sessionLabel = group.querySelector('[data-feishu-session]');
    const removeBtn = group.querySelector('[data-feishu-remove]'), resetBtn = group.querySelector('[data-feishu-reset]'), saveBtn = group.querySelector('[data-feishu-save]');
    const agentsBtn = group.querySelector('[data-feishu-agents]'), editor = input('agents'), editorText = input('agents-text');
    const editorSave = group.querySelector('[data-feishu-agents-save]'), editorTpl = group.querySelector('[data-feishu-template]'), editorRes = group.querySelector('[data-feishu-agents-result]');
    const styleText = input('style-text'), styleSave = group.querySelector('[data-feishu-style-save]'), styleClear = group.querySelector('[data-feishu-style-clear]'), styleRes = group.querySelector('[data-feishu-style-result]');

    async function editStyle(method, content){
      agentsBtn.disabled = styleText.disabled = styleSave.disabled = styleClear.disabled = true;
      styleRes.textContent = method === 'GET' ? '正在读取…' : '正在保存…';
      try {
        const style = await api(method, route + '/style', method === 'PUT' ? { content } : undefined);
        styleText.value = style.content;
        styleRes.textContent = method === 'GET' ? '' : style.rules.length ? '已保存，下轮对话生效。' : '已清空特色，下轮对话生效。';
        styleText.disabled = styleSave.disabled = styleClear.disabled = false;
      } catch (e) {
        styleRes.textContent = (method === 'GET' ? '读取失败：' : '保存失败：') + e.message;
        if (method === 'PUT') styleText.disabled = styleSave.disabled = styleClear.disabled = false;
      }
    }
    const saveStyle = async content => { try { await editStyle('PUT', content); } finally { agentsBtn.disabled = false; } };
    styleSave.addEventListener('click', () => saveStyle(styleText.value));
    styleClear.addEventListener('click', () => saveStyle(''));

    let agents;
    agentsBtn.addEventListener('click', async () => {
      editor.hidden = !editor.hidden;
      agentsBtn.setAttribute('aria-expanded', String(!editor.hidden));
      if (editor.hidden) return;
      const styleLoad = editStyle('GET');
      try {
        if (agents) return;
        editorRes.textContent = '正在读取…';
        agents = await api('GET', route + '/agents-md');
        group.querySelector('[data-feishu-agents-path]').textContent = agents.dir;
        editorText.value = agents.content;
        editorText.disabled = editorSave.disabled = editorTpl.disabled = false;
        editorRes.textContent = ''; editorText.focus();
      } catch (e) { editorRes.textContent = '读取失败：' + e.message; }
      finally { await styleLoad; agentsBtn.disabled = false; }
    });
    editorTpl.addEventListener('click', () => { editorText.value = agents.default_template; editorText.focus(); });
    editorSave.addEventListener('click', async () => {
      editorSave.disabled = true;
      try {
        if (new TextEncoder().encode(editorText.value).length > 32 * 1024) throw new Error('AGENTS.md 不能超过 32KB');
        agents = await api('PUT', route + '/agents-md', { content: editorText.value });
        editorRes.textContent = '已保存，下轮对话生效。';
      } catch (e) { editorRes.textContent = '保存失败：' + e.message; }
      finally { editorSave.disabled = false; }
    });

    feishuSessionLabels.set(chat.chat_id, sessionLabel); showFeishuSession(sessionLabel, binding);
    async function saveBinding(action){
      if (action === 'save' && checkSecurity()) return;
      saveBtn.disabled = resetBtn.disabled = removeBtn.disabled = true;
      try {
        if (action === 'remove') {
          await api('DELETE', route); chat.binding = null; role.value = 'ignored'; agents = null;
          editor.hidden = true; agentsBtn.setAttribute('aria-expanded', 'false'); syncRole(); selSync();
        } else if (action === 'reset') {
          chat.binding = (await api('POST', route + '/reset-session')).binding;
        } else {
          const values = personal ? {} : {
            chat_name: chat.name, chat_mode: chat.chat_mode, role: role.value,
            project_id: role.value === 'project' ? input('project').value : null,
            notify_enabled: input('notify').checked, notify_decisions: input('decisions').checked,
            allow_repo_read: input('repo').checked, restrict_to_allowlist: input('restrict').checked,
            allow_member_admin_actions: input('member-admin').checked
          };
          chat.binding = (await api('PUT', route, { ...values, ...collect(), allow_web_search: input('web-search').checked })).binding;
        }
        group.querySelector('summary > span').textContent = summary(chat.binding?.role);
        usageLabel.dataset.feishuUsage = chat.binding?.chat_id || ''; showFeishuChatUsage(usageLabel);
        removeBtn.hidden = personal || !chat.binding; resetBtn.hidden = !chat.binding; agentsBtn.hidden = !personal && !chat.binding;
        showFeishuSession(sessionLabel, chat.binding);
        feedback.textContent = { remove:'已移除绑定。', reset:'会话已重置，下条消息将开启新对话。', save:'已保存。' }[action];
      } catch (e) { feedback.textContent = '更新失败：' + e.message; }
      finally {
        saveBtn.disabled = resetBtn.disabled = removeBtn.disabled = false;
        if (action === 'remove' && !chat.binding) saveBtn.focus();
      }
    }
    saveBtn.addEventListener('click', () => saveBinding('save'));
    resetBtn.addEventListener('click', () => saveBinding('reset'));
    removeBtn.addEventListener('click', () => saveBinding('remove'));
  });
  buildSels(list); selSync();
}

$('#f-test').addEventListener('click', async () => {
  const button = $('#f-test'), result = $('#f-test-result');
  button.disabled = true; result.textContent = '正在测试…';
  try { const { bot } = await api('POST', '/api/feishu/test', collectFeishuSettings()); result.textContent = `连接成功 · ${bot.name} · ${bot.open_id}`; }
  catch (e) { result.textContent = '连接失败：' + e.message; }
  finally { button.disabled = false; }
});
$('#f-refresh').addEventListener('click', async () => {
  const button = $('#f-refresh'), feedback = $('#f-chats-status');
  button.disabled = true; feedback.textContent = '正在拉取群列表…';
  try {
    const { chats } = await api('GET', '/api/feishu/chats');
    feishuChats = chats; renderFeishuChats();
    feedback.textContent = chats.some(c => c.chat_mode !== 'p2p') ? '已刷新群列表。' : '机器人当前没有可绑定的群。';
  } catch (e) { feedback.textContent = '刷新失败：' + e.message; }
  finally { button.disabled = false; }
});
$('#f-usage-refresh').addEventListener('click', updateFeishuUsage);

const cfgTabs = [...document.querySelectorAll('[data-cfg-tab]')];
let settingsLoaded = false;

function showCfgTab(tab){
  for (const button of cfgTabs) {
    const selected = button === tab;
    button.classList.toggle('on', selected);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
  }
  $('#cfg .dlg-content').scrollTop = 0;
  clearInterval(feishuStatusTimer);
  if (tab.dataset.cfgTab === 'feishu') {
    void updateFeishuStatus({ loadBindings: true });
    void updateFeishuUsage();
    feishuStatusTimer = setInterval(updateFeishuStatus, 3000);
  }
}
cfgTabs.forEach((tab, index) => {
  tab.addEventListener('click', () => { if (tab.getAttribute('aria-selected') !== 'true') showCfgTab(tab); });
  tab.addEventListener('keydown', e => {
    const next = { ArrowLeft: (index + cfgTabs.length - 1) % cfgTabs.length, ArrowRight: (index + 1) % cfgTabs.length, Home: 0, End: cfgTabs.length - 1 }[e.key];
    if (next !== undefined) { e.preventDefault(); cfgTabs[next].focus(); }
  });
});
$('#cfg').addEventListener('close', () => clearInterval(feishuStatusTimer));

async function openSettings(){
  const dialog = $('#cfg');
  if (dialog.open) return;
  settingsLoaded = false; $('#cfgSave').disabled = true;
  let cfg = null, loadError = '';
  try { cfg = await api('GET', '/api/settings'); } catch (e) { loadError = '读取设置失败，请关闭后重试：' + e.message; }
  try {
    backendStatus = await api('GET', '/api/backend');
    const up = Object.entries(backendStatus).filter(([, v]) => v).map(([k]) => k);
    $('#backendHint').textContent = up.length ? '当前可用：' + up.join(' · ') : '四条通道都不可用，任务仍能收下，但不会自动判断';
  } catch { $('#backendHint').textContent = '探测失败'; }
  try {
    const m = await api('GET', '/api/models');
    loadModelCatalogue(m);
    modelItems = (m.data || []).slice().sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .map(x => ({ id: String(x.id), name: x.name || '', vision: !!x.vision }));
    $('#modelHint').textContent = modelItems.length ? `来自 ${m.from}，共 ${modelItems.length} 个 · 输入可搜索` : '没有拉到模型清单，可以直接手填';
  } catch {
    modelItems = []; modelCatalogue.magpie = []; modelCatalogue.opencode = []; modelCatalogue.codex = [];
    $('#modelHint').textContent = '没有拉到模型清单，可以直接手填';
  }
  closeModelMenu();
  $('#modelChoices')?.replaceChildren(...modelItems.map(m => new Option(m.name || m.id, m.id)));
  try { rolePrompts = (await api('GET', '/api/roles')).roles || []; renderRolePromptEditor(); } catch { $('#c-role-hint').textContent = '角色 Prompt 读取失败'; }
  try { capabilitiesInfo = (await api('GET', '/api/capabilities')).capabilities || []; renderCapabilityList(); } catch { $('#c-capabilities').textContent = '能力探测失败'; }

  await loadArchivedProjects();
  if (dialog.open) return;
  if (cfg) {
    appRoleDefaults = cfg.role_defaults || {};
    $('#c-backend').value = cfg.backend || 'auto';
    $('#c-model').value = cfg.model || '';
    $('#c-classify').checked = cfg.classify !== false;
    $('#c-rework-rounds').value = String(cfg.auto_rework_rounds ?? 2);
    if ($('#c-theme')) $('#c-theme').value = readThemePref();
    fillFeishuSettings(cfg.feishu);
  }
  renderRoleDefaults(cfg || {}); renderProjList();
  settingsLoaded = !!cfg; $('#cfgSave').disabled = !settingsLoaded;
  dialogError($('#cfgForm'), loadError);
  showCfgTab(cfgTabs[0]);
  const statsFold = $('#cfgModelStatsFold');
  if (statsFold) { statsFold.open = false; $('#cfgModelStats').textContent = '展开后加载各模型耗时、返工率与审阅发现率…'; }
  dialog.showModal();
}

$('#cfgModelStatsFold')?.addEventListener('toggle', async e => {
  if (!e.target.open) return;
  const host = $('#cfgModelStats');
  if (!host) return;
  host.textContent = '正在加载统计…';
  try {
    const rows = (await api('GET', '/api/stats/models?days=30')).by_model || [];
    if (!rows.length) { host.textContent = '近 30 天暂无模型执行或审阅记录。'; return; }
    const fmtPct = v => v == null ? '—' : Math.round(v * 100) + '%';
    const fmtMs = v => v == null ? '—' : (v < 1000 ? v + 'ms' : v < 60000 ? (v / 1000).toFixed(1) + 's' : (v / 60000).toFixed(1) + 'm');
    const fmtTok = v => v == null ? '—' : Number(v).toLocaleString('zh-CN');
    host.innerHTML = '<div class="stats-wrap"><table class="stats-tbl"><thead><tr><th>模型 · 槽位</th><th>轮次/成功</th><th>均耗时</th><th>返工率</th><th>发现率</th><th>Token / 费用</th></tr></thead><tbody>'
      + rows.map(row => `<tr><td>${esc(row.model)} <small>(${esc(row.slot)})</small></td><td>${esc(row.turn_count)} / ${fmtPct(row.success_rate)}</td><td>${fmtMs(row.avg_duration_ms)}</td><td>${fmtPct(row.rework_rate)}</td><td>${row.review_count ? `${fmtPct(row.finding_rate)} (${row.review_with_findings}/${row.review_count})` : '—'}</td><td>Token：${fmtTok(row.total_tokens)} <small>(${esc(row.total_tokens_measured_count ?? row.measured_count)}/${esc(row.turn_count)} 轮总量已知${row.token_partial_count ? `，另 ${esc(row.token_partial_count)} 轮部分采集` : ''})</small><br>费用：${row.cost == null ? '—' : esc(String(row.cost))} <small>(${esc(row.cost_measured_count)}/${esc(row.turn_count)} 轮已知)</small></td></tr>`).join('')
      + '</tbody></table></div>';
  } catch (err) { host.textContent = '加载模型统计失败：' + (err?.message || err); }
});
