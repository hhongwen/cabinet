function drViewButton(label, view, section = '', record = '', primary = false){
  return '<button type="button" class="mini-btn' + (primary ? ' primary' : '') + '" data-dr-go="' + esc(view)
    + '" data-dr-section="' + esc(section) + '" data-dr-record="' + esc(record) + '">' + esc(label) + '</button>';
}

function projectForTask(t){
  if (!t) return null;
  return (store.projects || []).find(p =>
    (t.project_id && p.id === t.project_id) || (!t.project_id && p.name === t.project)) || null;
}

/* 5 步阶段条：把「方案评审」和「开发实现」拆开，状态如实推进不跳步。 */
// 已采纳的方案仍可能需要补审。空开发会话不能挡住审阅入口。
function drAdoptedNeedsReview(t){
  const review = t.plan_review;
  const adopted = drEvidence.context?.structured?.plan_turn_id;
  return !!adopted && !!review && !t.delivery && (review.plan_turn_id !== adopted
    || review.requires_review || review.material_complete === false || review.state !== 'ready');
}

function taskStage(t){
  if (t.archived_at || t.status === 'done') return 5;
  const sessions = drSessions.sessions || [];
  const hasDev = sessions.some(s => s.role === 'dev');
  const hasDevCompleted = sessions.some(s => s.role === 'dev' && s.last_turn?.status === 'completed');
  const hasDiff = (drEvidence.artifacts || []).some(a => a.kind === 'diff');
  const hasDelivery = !!t.delivery;
  const hasPlan = sessions.some(s => s.role === 'plan') || !!t.pending_plan || !!t.plan_review || !!t.plan_synthesis;
  const hasImplReview = sessions.some(s => s.role === 'review'
    && !['design_review', 'design_review_strong'].includes(s.slot)
    && !!s.last_turn);
  const liveStage = t.live_state?.stage;
  if (['classifying', 'verifying'].includes(liveStage)) return 1;
  if (['planning', 'plan_reviewing'].includes(liveStage)) return 2;
  if (liveStage === 'developing') return 3;
  if (drAdoptedNeedsReview(t) && !hasDiff && !t.delivery) return 2;
  if (['testing', 'reviewing'].includes(liveStage)) return (hasDev || hasDiff || hasDelivery) ? 4 : 2;
  if (hasDelivery || hasDiff || sessions.some(s => s.role === 'test') || (hasDevCompleted && hasImplReview)) return 4;
  if (hasDev) return 3;
  if (hasPlan) return 2;
  return 1;
}

function drStageBar(t){
  const steps = ['需求澄清', '方案评审', '开发实现', '测试验收', '已结案'];
  const cur = taskStage(t);
  return '<div class="dr-stages" aria-label="任务阶段">'
    + steps.map((s, i) => '<span class="dr-stage' + (i + 1 === cur ? ' on' : '')
      + (i + 1 < cur && cur === 5 ? ' done' : '') + '"' + (i + 1 === cur ? ' aria-current="step"' : '')
      + '><span class="dr-stage-num">' + (i + 1) + '. </span>' + esc(s) + '</span>').join('')
    + '</div>';
}

function drFlowQuestions(t){
  const questions = new Map();
  for (const gap of t.dev_gaps || []) {
    const entry = t.gap_options?.find(q => q.gap === gap);
    questions.set(gap, {
      question: gap,
      options: entry?.options || [],
      recommended: entry?.recommended || '',
      reason: entry?.reason || '',
      impact: ''
    });
  }
  if (t.verification_current && !t.verification?.user_decision && !t.delivery) {
    for (const q of t.verification?.findings?.questions || []) {
      const question = q?.question;
      const options = q?.options || [];
      if (question && (options.length || !questions.has(question))) {
        questions.set(question, {
          question,
          options,
          recommended: q?.recommended || '',
          reason: q?.reason || '',
          impact: q?.impact || ''
        });
      }
    }
  }
  return [...questions.values()].slice(0, 20);
}

function drFlowModel(role){
  const agent = agentForTaskRole(role);
  const defaultModel = modelForTaskRole(role, agent);
  const id = 'dr-flow-model-' + role;
  const label = role === 'plan' ? '规划模型' : '开发模型';
  const choices = catalogueForAgent(agent).map(model => model.id);
  if (drFlowModels[role] && !choices.includes(drFlowModels[role])) choices.unshift(drFlowModels[role]);
  const options = choices.map(model => '<option value="' + esc(model) + '"'
    + (drFlowModels[role] === model ? ' selected' : '') + '>' + esc(model) + '</option>').join('');
  return '<div class="flow-model"><label for="' + id + '">' + label + '</label>'
    + '<select id="' + id + '" class="sel-native" data-sel="inline" data-flow-model="' + role + '">'
    + '<option value="">' + esc(defaultModel || '默认' + label) + '</option>' + options + '</select></div>';
}

function drClarifyBlock(t){
  if (t.merged_into || t.archived_at || t.status === 'done' || t.runtime_state !== 'active') return '';
  const projectReady = projectForTask(t)?.dirs?.length && !projectForTask(t).archived_at;
  const items = drFlowQuestions(t);
  const hasAnyRec = items.some(it => it.recommended && it.options.includes(it.recommended));
  const groups = items.map(({ question, options, recommended, reason, impact }, index) => {
    const draft = drFlowAnswers.get(question);
    const choices = [...new Set(options.length ? options : ['按常规默认处理'])];
    const chip = (label, custom = false) => {
      const isRec = !custom && !!recommended && recommended === label;
      return '<label class="flow-option' + (isRec ? ' is-rec' : '') + '"><input type="radio" name="flow-'
        + index + '" value="' + esc(custom ? '' : label) + '"'
        + (draft?.custom === custom && (custom || draft.value === label) ? ' checked' : '') + '>'
        + esc(label) + (isRec ? '<span class="flow-rec-tag">推荐</span>' : '') + '</label>';
    };
    const metaParts = [];
    if (reason) metaParts.push('推荐理由：' + reason);
    if (impact && impact !== reason) metaParts.push('影响：' + impact);
    return '<fieldset class="flow-questions" data-flow-question="' + esc(question) + '"'
      + (recommended ? ' data-flow-rec="' + esc(recommended) + '"' : '')
      + '><legend>' + esc(question) + '</legend>'
      + (metaParts.length ? '<div class="flow-rec-hint">' + esc(metaParts.join(' · ')) + '</div>' : '')
      + '<div class="flow-options">' + choices.map(label => chip(label)).join('')
      + chip('自定义…', true) + '</div><input class="flow-input flow-custom" aria-label="'
      + esc('自定义回答 ' + question) + '" value="' + esc(draft?.custom ? draft.value : '') + '"'
      + (draft?.custom ? '' : ' hidden') + '></fieldset>';
  }).join('');
  const thread = drMessages.filter(m => m.text).slice(-4).map(m => '<div class="dr-clarify-msg '
    + (m.role === 'user' ? 'me' : 'ai') + '"><span>' + (m.role === 'user' ? '你' : 'AI')
    + '</span>' + esc(String(m.text).slice(0, 240)) + '</div>').join('');
  const waiting = t.classify_state === 'pending' || ['pending', 'running'].includes(t.verification?.state);
  const actions = projectReady ? '<div class="flow-actions">'
    + '<button type="button" class="mini-btn primary" data-flow-dispatch="plan"'
    + (waiting || t.blocked ? ' disabled' : '') + '>先出方案</button>'
    + (waiting
      ? '<button type="button" class="mini-btn" data-flow-dispatch="fast"'
        + (t.blocked ? ' disabled' : '') + '>跳过查证直接开发</button>'
      : '<button type="button" class="mini-btn" data-flow-dispatch="dev"'
        + (t.blocked ? ' disabled' : '') + '>直接开发</button>')
    + '</div>'
    + (groups ? '<div class="hint">确认以上澄清项后，点「先出方案」或「直接开发」将一并写入需求共识。</div>' : '')
    + '<details class="flow-adv"><summary>高级派工与模型覆盖</summary><div class="flow-options">'
    + '<button type="button" class="mini-btn" data-flow-blind-plan="1"'
    + (waiting || t.blocked ? ' disabled' : '') + '>双模型盲写</button>'
    + '<label class="chk"><input type="checkbox" id="drStrongSynth">'
    + '<span class="box" aria-hidden="true"></span><span class="chk-text">强模型交叉合成</span></label></div>'
    + '<div class="flow-options">' + drFlowModel('dev') + drFlowModel('plan') + '</div></details>'
    : '<div class="rel-act">' + (t.dev_ready === false
      ? '<button type="button" class="mini-btn" data-consensus-build="1">整理需求共识</button>' : '') + '</div>';
  return '<section class="dr-clarify-wrap"><div class="dr-clarify-head"><h3>' + (groups ? '快捷澄清' : '下一步操作') + '</h3>'
    + (hasAnyRec ? '<button type="button" class="mini-btn" data-flow-apply-rec="1">填入推荐项</button>' : '')
    + '</div>'
    + '<div class="dr-clarify">' + groups + actions
    + '<details' + (drFlowAi || drFlowNote ? ' open' : '') + '><summary>补充说明 / AI 改卡</summary>'
    + '<div class="dr-clarify"><input class="flow-input" id="drFlowNote" aria-label="补充说明" value="'
    + esc(drFlowNote) + '"><button type="button" class="mini-btn" data-flow-composer aria-expanded="'
    + drFlowAi + '">' + (drFlowAi ? '收起 AI 改卡' : '打开 AI 改卡') + '</button>'
    + (thread ? '<div class="dr-clarify-thread">' + thread + '</div>' : '') + '</div></details></div></section>';
}

function formatLiveClock(startedAt, lastEventAt){
  const now = Date.now();
  const parts = [];
  const startMs = Date.parse(startedAt || '');
  if (Number.isFinite(startMs)) {
    const sec = Math.max(0, Math.floor((now - startMs) / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = n => String(n).padStart(2, '0');
    parts.push('距开始 ' + (h ? h + ':' : '') + pad(m) + ':' + pad(s));
  }
  let stale = false;
  const lastMs = Date.parse(lastEventAt || '');
  if (Number.isFinite(lastMs)) {
    const idle = Math.max(0, Math.floor((now - lastMs) / 1000));
    parts.push(idle < 60 ? idle + ' 秒前有动态' : Math.floor(idle / 60) + ' 分钟前有动态');
    stale = idle >= 120;
    if (stale) parts.push('较久无新动态');
  }
  return { text: parts.join(' · '), stale };
}

function drFlowChecklist(live){
  if (!live || !live.stage || live.stage === 'classifying') return '';
  const order = ['verifying', 'planning', 'plan_reviewing', 'developing', 'testing', 'reviewing'];
  const labels = {
    verifying: '查证仓库',
    planning: '梳理方案',
    plan_reviewing: '方案审阅',
    developing: '开发实现',
    testing: '项目测试',
    reviewing: '代码审阅'
  };
  const curIdx = order.indexOf(live.stage);
  if (curIdx < 0) return '';
  // 规划阶段只展示到方案审阅；开发及之后展示开发→测试→代码审阅，避免把无关步骤拉得过长。
  const slice = curIdx <= 2 ? order.slice(0, 3) : order.slice(3);
  const fileNote = live.files?.length ? '（已改 ' + live.files.length + ' 个文件）' : '';
  return '<ol class="flow-steps" aria-label="当前接力步骤">' + slice.map(key => {
    const idx = order.indexOf(key);
    const cls = idx === curIdx ? 'flow-step is-active' : 'flow-step';
    const mark = idx === curIdx ? '●' : '○';
    const extra = key === 'developing' && idx === curIdx && fileNote ? fileNote : '';
    return '<li class="' + cls + '"><span class="flow-step-mark" aria-hidden="true">'
      + mark + '</span><span>' + esc(labels[key] + (idx === curIdx ? ' · 执行中' : ' · 待核对') + extra) + '</span></li>';
  }).join('') + '</ol>';
}

function drFlowProgress(t, opts = {}){
  const live = t.live_state;
  if (!live) return '';
  const files = (live.files || []).map(file => '<li>' + esc(file) + '</li>').join('');
  const recentList = Array.isArray(live.recent) ? live.recent : [];
  const recent = recentList.length > 1
    ? [...recentList].reverse().map(item => '<li' + (item.tone === 'warn' ? ' class="is-warn"' : '') + '>' + esc(item.text) + '</li>').join('')
    : '';
  const session = opts.session || null;
  const extra = opts.extraActions || '';
  const blocked = live.stage === 'blocked';
  const actions = (blocked ? '' : '<button type="button" class="mini-btn" data-flow-action="stop">停止</button>')
    + (session ? drViewButton('查看会话', 'agents', '', session.id) : '')
    + extra;
  const showActivity = Boolean(live.activity && live.activity !== live.text);
  const startedAt = live.started_at || live.updated_at || '';
  const lastAt = live.last_event_at || live.updated_at || '';
  const clock = !blocked && (startedAt || lastAt) ? formatLiveClock(startedAt, lastAt) : null;
  const humanPill = blocked
    ? '<span class="dr-outcome-state is-warn">需要你介入处理</span>'
    : clock?.stale ? '<span data-live-human class="dr-outcome-state is-warn">等待状态核实</span>' : '<span data-live-human class="dr-outcome-state is-ok">当前无需人工操作</span>';
  const checklist = drFlowChecklist(live);
  const staleNote = clock ? '<p data-live-stale class="hint"'+(clock.stale?'':' hidden')+'>近期未收到新动态，暂不能判断进程是否正常；可查看会话核对，或等待下一次反馈。</p>' : '';
  return '<section class="dr-next flow-detail" aria-label="执行进度">'
    + '<div class="dr-delivery-head"><h3>' + esc(FLOW_STAGE[live.stage] || live.stage) + '</h3>' + humanPill + '</div>'
    + checklist
    + '<p role="status" class="flow-activity' + (live.activity_tone === 'warn' && !showActivity ? ' is-warn' : '') + '">' + esc(live.text) + '</p>'
    + (showActivity ? '<p class="flow-activity is-sub' + (live.activity_tone === 'warn' ? ' is-warn' : '') + '">' + esc(live.activity) + '</p>' : '')
    + (clock?.text ? '<p class="dr-next-label flow-clock' + (clock.stale ? ' is-warn' : '') + '" data-live-clock data-started="' + esc(startedAt) + '" data-last="' + esc(lastAt) + '">' + esc(clock.text) + '</p>' : '')
    + staleNote
    + (recent ? '<details data-live-panel="recent"><summary>最近动态（' + recentList.length + '）</summary><ul class="ver-list">' + recent + '</ul></details>' : '')
    + (files ? '<details data-live-panel="files"><summary>已改 ' + live.files.length + ' 个文件</summary><ul class="ver-list">' + files + '</ul></details>' : '')
    + (actions ? '<div class="flow-actions">' + actions + '</div>' : '')
    + '</section>';
}

/* 交付摘要只从已有的 delivery / test / review / decisions 取数：
   没有测试证据就写「未记录」，没有审阅就写「尚无结论」，不替 Agent 补成功。 */
function drClipText(text, max = 240){
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? s.slice(0, max).replace(/[，,、；;\s]+$/, '') + '…' : s;
}

function drDigestText(text){
  const raw = String(text || '').trim();
  if (!raw) return '';
  const sections = Object.create(null);
  let key = '';
  for (const line of raw.split(/\r?\n/)) {
    const h = line.match(/^#{1,6}\s*(.+?)\s*$/);
    if (h) { key = h[1]; sections[key] = []; continue; }
    if (key) sections[key].push(line);
  }
  const picked = Object.keys(sections).find(name => /做了什么|交付摘要|结果/.test(name));
  const body = picked ? sections[picked].join('\n').trim() : '';
  return (body || raw)
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+?)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '· ');
}

function drStat(label, value, meta = '', tone = ''){
  return '<div class="dr-stat' + (tone ? ' is-' + tone : '') + '">'
    + '<span class="dr-stat-h">' + esc(label) + '</span>'
    + '<b>' + esc(value) + '</b>'
    + (meta ? '<small>' + esc(meta) + '</small>' : '') + '</div>';
}

function drDeliverySummary(t, sheet){
  const files = Array.isArray(sheet.files) ? sheet.files : [];
  const additions = files.reduce((n, file) => n + (Number(file.additions) || 0), 0);
  const deletions = files.reduce((n, file) => n + (Number(file.deletions) || 0), 0);
  const review = sheet.review || null;
  const mustFix = review?.must_fix || [];
  const needDecision = review?.need_decision || [];
  const optional = review?.optional || [];
  const test = sheet.test || null;
  const hasExit = !!test && test.exitCode !== undefined && test.exitCode !== null;
  const testOk = hasExit && test.exitCode === 0;
  const testFailed = hasExit && !testOk;
  const verification = t.verification || null;
  const verifyLabel = verification ? ({
    done: '查证完成', partial: '查证不完整', failed: '查证失败',
    pending: '查证中', running: '查证中'
  }[verification.state] || '查证 ' + verification.state) : '';
  const verifyStale = !!verification && t.verification_current === false;

  const verifyValue = sheet.version_stale ? '版本变化，验证待更新' : sheet.recovered ? (sheet.recovered.testsOk ? '全部仓库隔离测试通过' : '仓库测试待通过') : test ? (hasExit ? (testOk ? (test.test_origin === 'cabinet' ? '项目测试通过' : '测试通过（登记记录）') : '测试未通过') : '测试结果待核对')
    : verification ? verifyLabel : '未记录验证';
  const verifyTone = sheet.version_stale ? 'warn' : sheet.recovered ? (sheet.recovered.testsOk ? 'ok' : 'warn') : test ? (hasExit ? (testOk ? (test.test_origin === 'cabinet' ? 'ok' : 'warn') : 'bad') : 'warn')
    : verification ? (verifyStale ? 'warn' : verification.state === 'done' ? 'ok'
      : verification.state === 'failed' ? 'bad'
        : ['pending', 'running', 'partial'].includes(verification.state) ? 'warn' : '') : '';
  const verifyMeta = [
    test ? [test.command, test.exitCode !== undefined && test.exitCode !== null ? 'exit ' + test.exitCode : '',
      test.test_origin === 'cabinet' ? 'Cabinet 执行' : test.test_origin ? '人工登记' : ''].filter(Boolean).join(' · ')
      : sheet.test_command || '',
    verification && (test || verifyStale) ? verifyLabel + (verifyStale ? '（已过期）' : '') : ''
  ].filter(Boolean).join(' · ');

  let reviewValue = review ? '' : (sheet.heterogeneous_warning ? '已跳过自动审阅' : '尚无审阅结论');
  let reviewTone = review ? '' : (sheet.heterogeneous_warning ? 'warn' : '');
  if (sheet.version_stale) { reviewValue = '版本变化，审阅待更新'; reviewTone = 'warn'; }
  else if (review) {
    if (review.parse_failed) { reviewValue = '审阅回执待核对'; reviewTone = 'bad'; }
    else if (review.verdict === 'pass') { reviewValue = '审阅通过'; reviewTone = 'ok'; }
    else if (mustFix.length) { reviewValue = mustFix.length + ' 项必改'; reviewTone = 'bad'; }
    else if (needDecision.length) { reviewValue = needDecision.length + ' 项待决定'; reviewTone = 'warn'; }
    else if (optional.length) { reviewValue = optional.length + ' 项建议'; reviewTone = 'warn'; }
    else { reviewValue = '要求修改'; reviewTone = 'warn'; }
  }
  const roundText = Number.isInteger(Number(sheet.rounds))
    ? '自动互搏 ' + Number(sheet.rounds) + '/' + Number(sheet.max_rounds ?? 2) + ' 轮'
      + (Number(sheet.tech_retries) > 0 ? ' · 已自动重试技术异常 ' + Number(sheet.tech_retries) + ' 次' : '')
    : '';
  const failureCategoryLabel = {
    technical: '技术性异常', verifiable: '可验证开发问题', human: '需人工决策'
  }[sheet.failure_category] || '';

  const openDecisions = (drDecisions || []).filter(d =>
    ['pending', 'needs_evidence', 'deferred'].includes(d.status));
  const unmatchedNeed = needDecision.filter(item =>
    !(drDecisions || []).some(d => d.question === item.question));
  const decisionCount = openDecisions.length + unmatchedNeed.length;
  const testPending = sheet.state === 'test_failed' || testFailed;
  const blockedPending = sheet.state === 'blocked';
  const pendingBits = [];
  if (testPending) pendingBits.push('测试未通过');
  if (mustFix.length) pendingBits.push(mustFix.length + ' 项必改');
  if (decisionCount) pendingBits.push(decisionCount + ' 项待决定');
  if (blockedPending) pendingBits.push('交付受阻待核对');
  const optionalPending = !testPending && !mustFix.length && !decisionCount && !blockedPending
    && optional.length && t.status !== 'done' ? optional.length : 0;
  if (optionalPending) pendingBits.push(optionalPending + ' 项建议待知悉');
  const pendingTotal = (testPending ? 1 : 0) + mustFix.length + decisionCount
    + (blockedPending ? 1 : 0) + optionalPending;
  const pendingValue = t.status === 'done' ? '无' : pendingTotal ? pendingTotal + ' 项' : '无';
  const pendingTone = t.status === 'done' ? 'ok' : pendingTotal
    ? (mustFix.length || testPending ? 'bad' : 'warn') : 'ok';
  const pendingMeta = t.status === 'done' ? '任务已结束' : pendingBits.join(' · ');

  const devTurn = (drSessions.sessions || []).find(s => s.id === sheet.dev_session_id)?.last_turn;
  const rawSummary = String(sheet.summary || devTurn?.summary || devTurn?.result_text || '').trim();
  const cleanedSummary = drDigestText(rawSummary);
  const digestLines = cleanedSummary
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, 6)
    .join('\n');
  const digest = digestLines.length > 420
    ? digestLines.slice(0, 420).replace(/[，,、；;\s]+$/, '') + '…'
    : digestLines;
  const fullSummary = rawSummary && (rawSummary.length > digest.length + 20 || /\n/.test(rawSummary) && rawSummary.split(/\r?\n/).filter(Boolean).length > 6)
    ? '<details class="dr-outcome-full"><summary>完整交付摘要</summary><div class="doc-md">'
      + mdToHtml(rawSummary) + '</div></details>' : '';

  const guide = sheet.guide || {};
  const urls = Array.isArray(guide.urls) ? guide.urls : [];
  const entryPoints = Array.isArray(guide.entry_points) ? guide.entry_points : [];
  const verifyNotes = Array.isArray(guide.verify_notes) ? guide.verify_notes : [];
  const risks = Array.isArray(guide.risks) ? guide.risks : [];
  const screenshots = Array.isArray(sheet.screenshots) ? sheet.screenshots : [];

  const guideHtml = (urls.length || entryPoints.length || verifyNotes.length || risks.length)
    ? '<div class="dr-guide">'
      + (entryPoints.length || urls.length
        ? '<div class="dr-guide-row"><span class="dr-outcome-k">怎么验收</span><div class="dr-guide-tags">'
          + entryPoints.map(p => '<span class="dr-guide-pill">' + esc(p) + '</span>').join('')
          + urls.map(u => '<a class="dr-guide-link" href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(u) + '</a>').join('')
          + '</div></div>' : '')
      + (verifyNotes.length
        ? '<div class="dr-guide-row"><span class="dr-outcome-k">实测记录</span><ul class="ver-list">'
          + verifyNotes.map(n => '<li>' + esc(n) + '</li>').join('') + '</ul></div>' : '')
      + (risks.length
        ? '<div class="dr-guide-row dr-guide-risk"><span class="dr-outcome-k">风险与未验项</span><ul class="ver-list">'
          + risks.map(r => '<li>' + esc(r) + '</li>').join('') + '</ul></div>' : '')
      + '</div>' : '';

  const shotsHtml = screenshots.length
    ? '<div class="dr-guide-row"><span class="dr-outcome-k">页面实测截图 · 点图放大</span>'
      + '<div class="shots dr-shots">'
      + screenshots.map(s => '<figure class="dr-shot-item"><img src="' + esc(s.url) + '" alt="'
        + esc(s.name || '实测截图') + '" loading="lazy"><figcaption>' + esc(s.name || '') + '</figcaption></figure>').join('')
      + '</div></div>' : '';

  return '<section class="dr-outcome" aria-label="成果摘要">'
    + '<h4>成果展示</h4>'
    + '<div class="dr-outcome-grid">'
    + drStat('验证情况', verifyValue, verifyMeta, verifyTone)
    + drStat('审阅把关', reviewValue, roundText, reviewTone)
    + drStat('未解决问题', pendingValue, pendingMeta, pendingTone)
    + drStat('改动规模',
      files.length ? files.length + ' 个文件' : '暂无文件',
      files.length ? '+' + additions + ' / −' + deletions : '未记录变更')
    + '</div>'
    + (digest ? '<div class="dr-outcome-summary"><span class="dr-outcome-k">做了什么</span><div class="dr-outcome-text">'
      + esc(digest).replace(/\n/g, '<br>') + '</div></div>'
      : '<p class="dr-outcome-summary"><span class="dr-outcome-k">做了什么</span> · 未记录</p>')
    + fullSummary
    + guideHtml
    + shotsHtml
    + '</section>';
}

const drAcceptanceLabels = {verified:'已绑定证据', manual:'人工确认', waived:'已豁免', pending:'待核对', stale:'已过期', failed:'验证失败'};
function drAcceptanceSummary(items){
  const count = { verified:0, manual:0, waived:0, pending:0, stale:0, failed:0 };
  for (const {status} of items) count[Object.hasOwn(count,status) ? status : 'pending']++;
  return Object.keys(count).filter(k=>count[k]).map(k=>drAcceptanceLabels[k]+' '+count[k]).join(' · ');
}

function drAcceptanceBlock(sheet, {signed=false, interactive=false}={}){
  const items = sheet.acceptance || [];
  if (!items.length) return '';
  const checks = sheet.acceptance_checks || {};
  const tone = {manual:'is-ok', verified:'is-ok', waived:'is-warn', stale:'is-warn', failed:'is-bad'};
  const confirmed = items.filter(i=>['manual','verified','waived'].includes(i.status)).length;
  const missing = items.length - confirmed;
  const rows = items.map(i=>{
    const saved = ['manual','verified','waived'].includes(i.status);
    const c = checks[i.id];
    const state = drAcceptanceLabels[i.status] || drAcceptanceLabels.pending;
    const chip = '<span class="dr-ac-state dr-outcome-state '+(tone[i.status] || '')+'">'
      + esc(state) + '</span>';
    const reason = i.status === 'pending' ? '' : i.reason || c?.note;
    const action = interactive && sheet.review_id && !sheet.version_stale;
    const proof = i.status === 'verified' && c?.artifact_id
      ? '<a class="mini-btn" href="/api/artifacts/'+encodeURIComponent(c.artifact_id)+'" target="_blank" rel="noopener">查看证据</a>' : '';
    const id = esc(i.id);
    const text = '<span class="dr-ac-text">'+esc(i.id.toUpperCase()+' · '+i.text)+'</span>';
    return '<li class="dr-ac-row"><div class="dr-ac-main">'
      + (action ? '<button type="button" role="checkbox" aria-checked="'+saved+'" class="dr-ac-toggle'+(saved?' is-checked':'')
        +'" data-acceptance-mode="'+(saved?'clear':'manual')+'" data-acceptance-item="'+id+'" data-review-id="'+esc(sheet.review_id)+'">'
        +'<span class="dr-ac-box" aria-hidden="true"></span>'+text+'</button>' : text)
      + '<small>'+chip+(i.proof_source?' · '+esc(i.proof_source):'')+(reason?' · '+esc(reason):'')+'</small></div>'
      + '<div class="dr-cta">'+proof+(action ?
        '<button type="button" class="mini-btn" data-bind-proof="'+id+'">绑定证据</button>'
        +'<button type="button" class="mini-btn" data-waive-item="'+id+'">豁免</button>'
        +'<button type="button" class="mini-btn dr-ac-reject" data-acceptance-reject="'+esc(i.text)+'">不符合</button>':'')
      + '</div></li>';
  }).join('');
  const batch = interactive && missing && confirmed ? '<button type="button" class="mini-btn" data-acceptance-reject-unchecked="1">将未勾选项（'+missing+'）带入退回说明</button>' : '';
  const heading = signed ? '验收记录' : '验收标准核对';
  return '<div class="dr-ac-block"><div class="dr-ac-head"><h5>'+heading+' · 已核对 '+confirmed+'/'+items.length
    + '</h5><div class="dr-cta">'+batch+'</div></div><div class="dr-ac-summary">'+esc(drAcceptanceSummary(items))+'</div>'
    + (interactive?'<div class="dr-ac-hint">勾选表示人工确认。可绑定证据或说明豁免原因。</div>':'')
    + '<ul class="dr-ac-list">'+rows+'</ul></div>';
}

function drGitClosureHint(sheet){
  if (sheet?.recovered) return '<div class="hint">交付范围以已核对的提交或隔离快照为准。快照不是原仓库的真实提交；提交、推送及发布需另行确认。</div>';
  const gs = sheet?.git_status;
  if (!gs) return '';
  if (gs.failed) {
    // Git 状态拿不到时不能当成干净工作区收口，必须明说并留人工核对动作。
    return '<div class="hint">Git 收口检查：Git 状态获取失败（' + esc(gs.error || '未知原因')
      + '），无法确认工作区是否干净。签字结案前请自行运行 git status 核对未提交改动。</div>';
  }
  const branch = gs.branch || 'detached HEAD';
  const mod = Array.isArray(gs.modified) ? gs.modified.length : 0;
  const unt = Array.isArray(gs.untracked) ? gs.untracked : [];
  const summary = gs.dirtyCount
    ? '当前分支 <code>' + esc(branch) + '</code> 有 ' + mod + ' 个已修改、' + unt.length + ' 个未跟踪文件尚未提交。签字结案后请记得按分支流程提交'
      + (unt.length ? '（注意核对未跟踪文件：' + unt.slice(0, 3).map(f => '<code>' + esc(f) + '</code>').join('、')
        + (unt.length > 3 ? ' 等 ' + unt.length + ' 个' : '') + '）' : '') + '。'
    : '当前分支 <code>' + esc(branch) + '</code> 工作区干净（无未提交改动）。';
  return '<div class="hint">Git 收口检查：' + summary + '</div>';
}

function drSignoffDisabledReason(sheet){
  if (sheet.version_stale) return '交付版本已变化，请先重新核对代码后再签收。';
  const items = sheet.acceptance || [];
  if (!items.length) return '未提取到验收标准，暂不能直接签收。';
  const missing = items.filter(i => !['manual', 'verified', 'waived'].includes(i.status)).length;
  if (missing) return '还有 ' + missing + ' 项验收标准未确认，逐项确认已核实的结果，或绑定证据、说明豁免原因后再签收。';
  return '';
}

function drDeliveryRealityBar(sheet, files, additions, deletions){
  const pills = [];
  pills.push(files.length
    ? { text: '改动：' + files.length + ' 个文件 (+' + additions + '/−' + deletions + ')', tone: '' }
    : { text: '改动：未记录文件变更', tone: 'warn' });
  const testOk = sheet.recovered ? !!sheet.recovered.testsOk : sheet.test?.exitCode === 0;
  const testFail = sheet.state === 'test_failed' || (sheet.recovered?.tests || []).some(t => !t.ok && (t.exit_code ?? t.exitCode) != null) || (sheet.test && sheet.test.exitCode !== undefined && sheet.test.exitCode !== null && sheet.test.exitCode !== 0);
  pills.push(sheet.version_stale ? { text: '验证：版本变化，待更新', tone: 'warn' } : testOk
    ? { text: sheet.recovered ? '验证：多仓隔离测试通过' : sheet.test?.test_origin === 'cabinet' ? '验证：本地测试通过' : '验证：已登记通过（待证据核对）', tone: sheet.recovered || sheet.test?.test_origin === 'cabinet' ? 'ok' : 'warn' }
    : testFail ? { text: '验证：测试未通过', tone: 'bad' }
    : { text: '验证：尚未核实', tone: 'warn' });
  if (sheet.recovered) {
    const repos = sheet.recovered.repos || [];
    const snapshots = repos.filter(r => r.snapshot_artifact).length;
    if (sheet.recovered.error || sheet.version_stale) pills.push({ text: 'Git：交付范围待重新核对', tone: 'warn' });
    else if (snapshots) pills.push({ text: 'Git：' + snapshots + ' 仓为隔离快照（原仓未提交）' + (repos.length > snapshots ? '，' + (repos.length - snapshots) + ' 仓已提交' : ''), tone: 'warn' });
    else pills.push({ text: 'Git：已核对实际提交（' + repos.length + ' 仓）', tone: 'ok' });
  } else if (sheet.git_status?.failed) {
    pills.push({ text: 'Git：状态待核对', tone: 'warn' });
  } else if (sheet.git_status) {
    pills.push(sheet.git_status.dirtyCount
      ? { text: 'Git：本地未 commit（' + sheet.git_status.dirtyCount + ' 项）', tone: 'warn' }
      : { text: 'Git：工作区无未提交改动', tone: 'ok' });
  }
  return '<div class="dr-reality-bar" aria-label="交付现实状态">' + pills.map(p =>
    '<span class="dr-outcome-state' + (p.tone ? ' is-' + p.tone : '') + '">' + esc(p.text) + '</span>'
  ).join('') + '</div>';
}

function drDeliveryNext(sheet, { t, signed, active, testFailed, reviewItems, findingsHtml, canResolveFindings, readyNote }){
  const reworkVersion = ' data-sheet-id="' + esc(sheet.id) + '" data-flow-diff="' + esc(sheet.diff_id || '') + '"';
  const editTests = sheet.config_issue && !sheet.config_changed
    ? '<button type="button" class="mini-btn primary" data-flow-action="edit-test-config">修改项目测试配置</button>' : '';
  const signoffReason = drSignoffDisabledReason(sheet);
  const disabled = signoffReason ? ' disabled' : '';
  const signoffHint = signoffReason ? '<p class="hint dr-signoff-hint" data-signoff-hint>' + esc(signoffReason) + '</p>' : '';
  if (signed) {
    return '<section class="dr-next dr-priority is-done" aria-label="下一步"><div class="dr-priority-label">下一步</div>'
      + '<h4>已完成验收</h4><p>交付与验收标准已确认。提交与发布进度请另行核对。</p>' + drGitClosureHint(sheet) + '</section>';
  }
  if (sheet.state === 'ready' && active && !(sheet.recovered && sheet.version_stale)) {
    const checklist = drAcceptanceBlock(sheet, { interactive: true });
    return '<section class="dr-next dr-priority" aria-label="下一步"><div class="dr-priority-label">下一步 · 待签字</div>'
      + '<h4>确认交付并签字</h4><p>' + esc(readyNote) + '</p>'
      + drGitClosureHint(sheet)
      + checklist
      + '<textarea class="dec-note" id="drReworkNote" rows="2" maxlength="3000" aria-label="验收备注或不符合说明" placeholder="验收备注（可选）；如发现不符合项，点上方「不符合」或直接写明问题再退回开发"></textarea>'
      + '<div class="dr-cta"><button type="button" class="mini-btn primary" data-flow-action="sign-off"'
      + disabled + ' data-flow-ack="' + esc(sheet.id) + '">确认验收完成</button>'
      + (sheet.dev_session_id ? '<button type="button" class="mini-btn" data-flow-action="fix-ready"' + reworkVersion + '>退回开发修复</button>' : '')
      + '</div>' + signoffHint + '</section>';
  }
  if (testFailed && active) {
    const cmd = sheet.test?.command || sheet.test_command || '';
    const exitText = sheet.test?.exitCode !== undefined && sheet.test?.exitCode !== null
      ? '退出码 ' + sheet.test.exitCode : '';
    const logSnippet = sheet.test_log
      ? sheet.test_log.split(/\r?\n/).slice(-8).join('\n').trim() : '';
    return '<section class="dr-next dr-priority alert" aria-label="下一步"><div class="dr-priority-label">下一步 · 需要处理</div>'
      + '<h4>测试未通过，需要你决定如何处理</h4>'
      + '<p>' + esc(sheet.message || '自动修复测试未通过，请核对失败原因并补充指令后退回开发。') + '</p>'
      + (cmd || exitText ? '<div class="dr-confirm-box"><div class="dr-outcome-k">失败命令'
        + (exitText ? ' · ' + esc(exitText) : '') + '</div>'
        + (cmd ? '<div><code>' + esc(cmd) + '</code></div>' : '')
        + (logSnippet ? '<pre class="flow-log">' + esc(logSnippet) + '</pre>' : '') + '</div>' : '')
      + '<textarea class="dec-note" id="drReworkNote" rows="2" maxlength="3000" aria-label="补充修复指令或原因" placeholder="补充说明或修复要求（可选，例如：不要改业务代码，补齐 mock 环境后重跑）"></textarea>'
      + '<div class="dr-cta"><button type="button" class="mini-btn primary" data-flow-action="fix-test"' + reworkVersion + '>'
      + '一键让开发修复测试</button>'
      + (sheet.dev_session_id ? drViewButton('查看开发会话', 'agents', '', sheet.dev_session_id) : '')
      + '</div></section>';
  }
  if (active && canResolveFindings && sheet.recovered) {
    const retry = sheet.recovery_retryable;
    const env = sheet.environment_pending;
    const rerun = sheet.config_changed;
    const config = sheet.config_issue;
    const suggested = Array.isArray(sheet.suggested_test_updates) ? sheet.suggested_test_updates : [];
    const fixable = reviewItems.some(i=>i.severity==='blocker' && !/^\[(环境|配置)\]/.test(i.summary));
    const title = retry ? '测试或审阅中断，可直接重试' : rerun ? '测试配置已更新' : env ? '代码已过，待环境验证' : config ? '待调整测试配置' : '按审阅意见退回原开发会话';
    const desc = retry ? (sheet.message || '上次执行意外中断，可直接重试当前版本，无需退回开发。')
      : rerun ? '可直接重跑当前补录版本，无需新提交。'
      : env ? '代码与隔离测试已通过。你可以直接冻结代码进入真实环境实测，或先补充实测证据再审阅。'
      : config ? (suggested.length
        ? '检测到本轮新增/修改的测试文件未纳入测试命令（' + suggested.map(u => u.missing_files.join('、')).join('；') + '），可一键追加并重跑。'
        : '测试命令与上次审阅相同。点击「修改项目测试配置」，修改对应仓库的命令并保存，即可启用重跑按钮。')
      : sheet.message;
    return '<section class="dr-next dr-priority alert" aria-label="交付待处理">'
      + '<div class="dr-priority-label">下一步</div><h4>'+title+'</h4>'
      + '<p>' + esc(desc) + '</p>'
      + drRecoveredEvidence(sheet)
      + (findingsHtml ? '<div class="dr-confirm-box"><div class="dr-outcome-k">具体问题清单</div>' + findingsHtml + '</div>' : '')
      + (sheet.review?.summary ? '<details class="dr-confirm-box"><summary class="dr-outcome-k">审阅官结论（展开查看）</summary><div class="doc-md">' + mdToHtml(sheet.review.summary) + '</div></details>' : '')
      + (env?'<label for="drEnvironmentEvidence">补充真实环境验收结果（可选：环境、测试版本、时间、结果、可核对日志或记录）</label><textarea id="drEnvironmentEvidence" class="dec-note" rows="4" maxlength="12000" placeholder="仅填写已经真实执行的验收及证据，不需要重新填写 Git 哈希"></textarea>':'')
      + (fixable?'<textarea class="dec-note" id="drReworkNote" rows="3" maxlength="3000" aria-label="补充处理意见或原因" placeholder="补充修复范围"></textarea>':'')
      + '<div class="dr-cta">'
      + (retry ? '<button type="button" class="mini-btn primary" data-flow-action="run-recovery"' + reworkVersion + '>重试测试与审阅</button>' : '')
      + (!retry && suggested.length && (config || !rerun) ? '<button type="button" class="mini-btn primary" data-flow-action="apply-suggested-tests"' + reworkVersion + '>一键追加缺失测试并重跑</button>' : '')
      + (!retry ? editTests : '')
      + (!retry && (rerun || config) ? '<button type="button" class="mini-btn' + (rerun ? ' primary"' : '" disabled')
        + ' data-flow-action="run-recovery"' + reworkVersion + '>原版本重跑测试并审阅</button>' : '')
      + (env ? '<button type="button" class="mini-btn primary" data-flow-action="sign-off-env" data-flow-ack="' + esc(sheet.id) + '">已知悉待环境项，冻结代码并进入实测</button>' : '')
      + (env ? '<button type="button" class="mini-btn" data-flow-action="run-environment-review"'+reworkVersion+'>提交实测证据并继续审阅</button>' : '')
      + (fixable?'<button type="button" class="mini-btn" data-flow-action="fix-review"'+reworkVersion+'>将选中项退回原开发会话</button>':'')
      + (sheet.dev_session_id ? drViewButton('查看开发会话','agents','',sheet.dev_session_id) : '')
      + '</div></section>';
  }
  if (sheet.state === 'changes_requested' && active && canResolveFindings) {
    const blockers = reviewItems.filter(item => item.severity === 'blocker').length;
    const optionals = reviewItems.length - blockers;
    const fixable = reviewItems.some(i=>!/^\[(环境|配置)\]/.test(i.summary));
    const heading = sheet.config_issue ? '待调整测试配置' : blockers && optionals
      ? '需要你裁决：' + blockers + ' 项必改、' + optionals + ' 项建议'
      : blockers ? '需要你裁决：' + blockers + ' 项必改（已达自动修复上限）'
      : optionals ? '无必改项，有 ' + optionals + ' 项可选建议待你决定'
      : '核对审阅结论';
    const detail = sheet.config_issue ? '请修改项目测试配置，展开下方「补充验证」重跑当前版本。' : blockers
      ? '已自动互搏 ' + Number(sheet.rounds || 0) + '/' + Number(sheet.max_rounds ?? 3) + ' 轮仍有以下未收敛问题。你可以勾选需要修的项并补充说明退回开发，或写明理由直接知悉验收：'
      : fixable
        ? '代码没有阻塞必改项，以下为可选优化建议。你可以勾选想改的项并补充说明退回，或直接知悉并验收：'
        : (sheet.message || '核对下方审阅结论后，可补充说明退回开发或直接知悉验收。');
    return '<section class="dr-next dr-priority alert" aria-label="下一步"><div class="dr-priority-label">下一步 · 待你裁决</div>'
      + '<h4>' + esc(heading) + '</h4><p>' + esc(detail) + '</p>'
      + (sheet.review?.summary ? '<div class="dr-confirm-box"><div class="dr-outcome-k">审阅官结论</div><div class="doc-md">'
        + mdToHtml(sheet.review.summary) + '</div></div>' : '')
      + (findingsHtml ? '<div class="dr-confirm-box"><div class="dr-outcome-k">具体问题清单（勾选要退回修复的项）</div>' + findingsHtml + '</div>' : '')
      + drAcceptanceBlock(sheet,{interactive:true})
      + '<textarea class="dec-note" id="drReworkNote" rows="2" maxlength="3000" aria-label="补充处理意见或原因" placeholder="补充你的意见、修复指令或不修改的原因（可选；不勾选条目也可直接写指令退回开发）"></textarea>'
      + '<div class="dr-cta">'
      + editTests
      + (fixable ? '<button type="button" class="mini-btn primary" data-flow-action="fix-review"' + reworkVersion + '>'
        + '将选中项退回开发修复</button>' : '<button type="button" class="mini-btn" data-flow-action="fix-review"' + reworkVersion + '>按说明退回开发</button>')
      + '<button type="button" class="mini-btn' + (fixable && blockers ? '' : ' primary') + '" data-flow-action="sign-off"'
      + disabled + ' data-flow-ack="' + esc(sheet.id) + '">知悉审阅意见并确认验收</button>'
      + '</div>' + signoffHint + '</section>';
  }
  if (active && (sheet.recovered || sheet.recovery_required || (sheet.state === 'blocked' && !sheet.diff_id))) {
    if (sheet.state !== 'ready' || sheet.version_stale) {
      const repos = sheet.recovered?.repos || sheet.recovery_required || [];
      const tests = sheet.recovered?.tests || [];
      const value = repos.map(r=>r.workspace+' | '+r.base+' | '+r.head).join('\n');
      return '<section class="dr-next dr-priority alert" aria-label="补录已有 Git 提交">'
        + '<div class="dr-priority-label">恢复交付 · 多仓库</div><h4>补录已有 Git 提交 → 核对 → 继续验收</h4>'
        + (sheet.recovery_committed_only?'<p><strong>已识别本次及此前的 '+repos.length+' 个仓库。</strong> 部分改动的归属需你确认。未提交的混合改动保留，不纳入本次验收。</p>':'<p>'+esc(sheet.recovered?.error || sheet.message || '从已完成的开发回合补录明确提交范围，不会修改原仓库。')+'</p>')
        + ((sheet.recovery_issues||[]).length?'<details><summary>查看技术原因</summary><ul class="ver-list">'+sheet.recovery_issues.map(issue=>'<li>'+esc(issue)+'</li>').join('')+'</ul></details>':'')
        + (repos.length ? '<div class="dr-recovery-list">' + repos.map(r=>{
          const test=tests.find(t=>t.workspace===r.workspace);
          return '<div class="dr-recovery-item">'
            + '<strong>'+esc(drRecoveryRepoName(r))+'</strong> · '
            + esc(test?.ok?'隔离测试通过':test?.reason?'测试待核对':'待隔离测试')
            +(r.unrelated_dirty?.length?' · '+r.unrelated_dirty.length+' 个其他本地改动（不纳入）':'')
            +(test?.test_id?' · <a target="_blank" href="/api/artifacts/'+esc(test.test_id)+'">测试日志</a>':'')
            + '</div>';
        }).join('')+'</div>' : '')
        + '<details'+(repos.length?'':' open')+'><summary>高级：'+(sheet.recovery_committed_only?'查看已识别范围':'调整候选仓库与提交范围')+'</summary><label for="drRecoveryRepos">每行：Git 根目录绝对路径 | 起始提交 | 结束提交</label>'
        + '<textarea class="dec-note" id="drRecoveryRepos" rows="4" '+(sheet.recovery_committed_only?'readonly ':'')+'placeholder="/work/project/backend | 1234567 | 7654321">'+esc(value)+'</textarea></details>'
        + '<div class="dr-cta"><button type="button" class="mini-btn" data-flow-action="preview-recovery" data-sheet-id="'+esc(sheet.id)+'" data-committed-only="'+String(!!sheet.recovery_committed_only)+'">'+(sheet.recovery_committed_only?'查看系统识别的提交范围':'核对提交范围')+'</button>'
        + (sheet.recovered && repos.length && !sheet.recovered?.error ? '<button type="button" class="mini-btn primary" data-flow-action="run-recovery" data-sheet-id="'+esc(sheet.id)+'" data-flow-diff="'+esc(sheet.diff_id)+'">逐仓库隔离测试并审阅</button>' : '')
        + (sheet.dev_session_id ? drViewButton('查看开发会话','agents','',sheet.dev_session_id) : '')
        + (!t.blocked ? '<button type="button" class="mini-btn" data-flow-dispatch="dev">继续开发（核对归属并整理交付）</button>' : '')
        + '</div><div id="drRecoveryPreview"></div></section>';
    }
  }
  if (sheet.state === 'blocked' && active) {
    const diffArt = (drEvidence.artifacts || []).find(a => a.id === sheet.diff_id);
    const unattributed = Array.isArray(sheet.unattributed_paths) && sheet.unattributed_paths.length
      ? sheet.unattributed_paths
      : (Array.isArray(diffArt?.meta?.unattributed_paths) ? diffArt.meta.unattributed_paths : []);
    const devBtn = (primary = false) => sheet.dev_session_id
      ? drViewButton('查看开发会话', 'agents', '', sheet.dev_session_id, primary)
      : drViewButton('查看证据与记录', 'materials', 'artifacts', '', primary);
    const waiveBtn = '<button type="button" class="mini-btn" data-waive-review>人工结案</button>';
    const projectReady = !!(projectForTask(t)?.dirs?.length && !projectForTask(t).archived_at);
    if (sheet.recovery === 'attribute') {
      return '<section class="dr-next dr-priority alert" aria-label="下一步"><div class="dr-priority-label">下一步 · 待核对</div>'
        + '<h4>核对未归属改动并继续验收</h4>'
        + '<p>以下文件没有记录到 Agent 写入工具事件（常见于 Agent 通过 shell 命令删改文件，或工作区存在手动修改）。确认归属无误后可直接放行测试与审阅：</p>'
        + '<ul class="ver-list">' + unattributed.slice(0, 10).map(file => '<li><code>' + esc(file) + '</code></li>').join('')
        + (unattributed.length > 10 ? '<li>等共 ' + unattributed.length + ' 个文件</li>' : '') + '</ul>'
        + '<div class="dr-cta"><button type="button" class="mini-btn primary" data-flow-action="confirm-delivery" data-sheet-id="' + esc(sheet.id) + '"'
        + ' data-flow-diff="' + esc(sheet.diff_id) + '">确认归属并继续测试 / 送审</button>'
        + devBtn(false) + waiveBtn + '</div></section>';
    }
    if (sheet.recovery === 'evidence') {
      return '<section class="dr-next dr-priority alert" aria-label="下一步"><div class="dr-priority-label">下一步 · 待核对</div>'
        + '<h4>补齐测试证据</h4><p>' + esc(sheet.message) + '</p>'
        + '<div class="dr-cta">' + reviewTestButton(true) + devBtn(false) + waiveBtn + '</div></section>';
    }
    const renew = sheet.recovery === 'budget';
    const resume = renew || sheet.recovery === 'resume';
    const retryLabel = renew ? '授权再验收一轮' + (sheet.budget_minutes ? '（' + Number(sheet.budget_minutes) + ' 分钟）' : '')
      : sheet.test_command ? '继续测试并重跑实现审阅' : '仅重跑实现审阅（不改代码）';
    return '<section class="dr-next dr-priority alert" aria-label="下一步"><div class="dr-priority-label">下一步 · 待核对</div>'
      + '<h4>交付受阻，待人工核对</h4>'
      + '<p>' + esc(sheet.message || '当前交付单无法自动推进，请核对开发输出或工作区状态。') + '</p>'
      + '<div class="dr-cta">'
      + (resume ? '<button type="button" class="mini-btn primary" data-renew="' + renew + '" data-flow-action="confirm-delivery" data-sheet-id="' + esc(sheet.id) + '" data-flow-diff="'
        + esc(sheet.diff_id) + '">' + retryLabel + '</button>' : '')
      + devBtn(!resume)
      + (projectReady && !t.blocked ? '<button type="button" class="mini-btn" data-flow-dispatch="dev">继续开发</button>' : '')
      + waiveBtn + '</div></section>';
  }
  return '';
}

function drDeliveryMilestones(sheet, signed){
  const commit = sheet.matching_commit;
  const git = sheet.version_stale ? '交付版本待重新核对' : sheet.recovered ? ('补录 ' + sheet.recovered.repos.length + ' 个仓库版本（含隔离快照时非真实提交）') : commit ? '已匹配提交 ' + commit.slice(0,10)
    : commit === '' ? '当前提交与交付版本不一致' : '提交待核对';
  const uat = sheet.uat;
  const recorded = uat ? 'UAT ' + (uat.result === 'passed' ? '通过' : '未通过')
    + '（人工登记 · ' + uat.commit.slice(0,10) + '）' : 'UAT 未登记';
  return '<div class="dr-delivery-steps"><span>已形成交付记录</span><span>' + (signed ? '已签字' : '待验收')
    + '</span><span>' + esc(git) + '</span><span>' + esc(recorded) + '</span>'
    + (signed && commit ? '<button type="button" class="mini-btn" data-uat-commit="' + esc(commit) + '">登记 UAT</button>' : '')
    + '</div>' + (uat ? '<p class="hint">' + esc(uat.note) + '</p>' : '');
}

function drSupplement(sheet){
  if (sheet.recovered) return '';
  if (sheet.version_stale) return '<p role="alert">交付版本已变化，请重新核对代码并送审。</p>';
  if (!sheet.diff_id) return '';
  return '<details class="flow-adv"><summary>补充验证（不改代码）</summary>'
    + '<p class="hint">可单独补测或登记结果，再为对应验收项绑定证据。重新审阅不会自动返工。</p>'
    + '<div class="dr-cta">' + reviewTestButton(false)
    + '<button type="button" class="mini-btn" data-flow-action="supplement" data-sheet-id="' + esc(sheet.id)
    + '" data-flow-diff="' + esc(sheet.diff_id) + '">' + (sheet.test_command ? '重新测试并审阅' : '仅重新审阅') + '</button>'
    + '</div></details>';
}

function drCheckAcceptanceNote(input){
  const host = input.closest('.dr-priority');
  const submit = host?.querySelector('[data-flow-action="sign-off"]');
  if (!submit) return;
  const gaps = notedGaps(input.value);
  const missing = (drTask?.delivery?.acceptance || []).filter(item => gaps.has(item.id) && item.status !== 'waived');
  let warning = host.querySelector('[data-gap-warning]');
  if (!warning) {
    warning = document.createElement('p');
    warning.dataset.gapWarning = '1';
    warning.setAttribute('role','alert');
    input.after(warning);
  }
  const rejected = gaps.has('*');
  warning.hidden = !rejected && !missing.length;
  warning.textContent = rejected ? '备注包含验收不符合项，请退回开发或核实后更新备注。' : missing.length ? missing.map(item=>item.id.toUpperCase()).join('、')
    + ' 仍有验证缺口，请补验并更新备注，或逐项记录豁免原因。' : '';
  submit.disabled = rejected || !!missing.length || !drTask?.delivery?.acceptance?.length || drTask.delivery.version_stale
    || drTask.delivery.acceptance.some(item => !['manual','verified','waived'].includes(item.status));
}


// The decision surface is for people, not for Git operators. Keep exact
// evidence available on demand, with the visible action framed in plain language.
function drRecoveryRepoName(repo) {
  return String(repo.workspace || '').split(/[\\/]/).filter(Boolean).pop() || repo.name || '项目仓库';
}

function drRecoveryPreviewSummary(preview, committedOnly) {
  const repos = preview.repositories || [];
  const changes = repos.reduce((n,r)=>n+(r.files||[]).length,0);
  const excluded = repos.reduce((n,r)=>n+(r.unrelated_dirty||[]).length,0);
  const configured = repos.filter(r=>!!r.test_command&&!r.test_error).length;
  return '<div class="dr-confirm-box"><strong>待验收范围：'+repos.length+' 个仓库，'+changes+' 个已提交文件</strong>'
    + '<ul class="ver-list">'+repos.map(r=>'<li><strong>'+esc(drRecoveryRepoName(r))+'</strong> · '+(r.files||[]).length+' 个文件 · '+(r.test_command&&!r.test_error?'测试已配置':'测试待配置')
      + ((r.unrelated_dirty||[]).length?' · '+r.unrelated_dirty.length+' 个本地未提交文件不纳入':'')+'</li>').join('')+'</ul>'
    + '<p>系统已核对提交版本。'+(excluded?'另有 '+excluded+' 个未提交文件将保留，不纳入本次验收。若其中有本任务必须交付的内容，请先返回开发会话整理。':'没有需排除的本地改动。')+'</p>'
    + '<p>'+(committedOnly?'确认后自动运行 '+configured+' 个已配置仓库的隔离测试，再交给审阅 Agent。':'确认后登记已提交范围，随后可启动隔离测试与审阅。')+' 不会推送、部署或直接结案。</p>'
    + (configured!==repos.length?'<p class="hint">有仓库未配置测试，验收会受阻。</p>':'')
    + '<button type="button" class="mini-btn primary" id="drRegisterRecovery">'+(committedOnly?'确认已提交范围并继续验收':'确认全部涉及仓库已列出且属于本任务，补录提交')+'</button>'
    + '<details class="dr-confirm-box"><summary>技术详情：路径、提交、文件和测试命令</summary>'
    + repos.map(r=>'<p><strong>'+esc(drRecoveryRepoName(r))+'</strong><br><code>'+esc(r.workspace)+'</code><br>'+esc(r.base+' → '+r.head)
      +'<br>'+esc((r.files||[]).join('、'))+'<br>'+esc(r.test_command || r.test_error || '未配置测试')
      +((r.unrelated_dirty||[]).length?'<br>不纳入：'+esc(r.unrelated_dirty.join('、')):'')+'</p>').join('')
    + '<details><summary>查看完整脱敏 Diff</summary><pre class="flow-log">'+esc(preview.patch)+'</pre></details></details></div>';
}

function drRecoveredEvidence(sheet) {
  if (!sheet.recovered) return '';
  return '<details class="dr-confirm-box"><summary class="dr-outcome-k">查看逐仓库提交及测试证据</summary><ul class="ver-list">'
    + sheet.recovered.repos.map(repo=>{
      const test=sheet.recovered.tests.find(t=>t.workspace===repo.workspace);
      return '<li><code>'+esc(repo.workspace)+'</code><br>'+esc(repo.base+' → '+repo.head)
        +'<br>'+esc(test?.ok?'隔离测试通过':test?.reason || '当前提交版本待核对')
        +(test?.test_id?' · <a target="_blank" rel="noopener" href="/api/artifacts/'+esc(test.test_id)+'">测试日志</a>':'')
        +(repo.unrelated_dirty?.length?' · 排除其他本地改动：'+esc(repo.unrelated_dirty.join('、')):'')+'</li>';
    }).join('')+'</ul>'+ (sheet.recovered.reviewOk?'全部仓库实现审阅通过':'当前实现审阅依据待核对')+'</details>';
}

function drFlowDelivery(t){
  const sheet = t.delivery;
  const files = Array.isArray(sheet.files) ? sheet.files : [];
  const additions = files.reduce((n, file) => n + (Number(file.additions) || 0), 0);
  const deletions = files.reduce((n, file) => n + (Number(file.deletions) || 0), 0);
  const fileButtons = files.map(({ file, additions: add, deletions: del }) => '<button type="button" class="mini-btn" data-flow-file="'
    + esc(file) + '">' + esc(file) + ' (+' + add + '/−' + del + ')</button>').join('');
  const testFailed = sheet.state === 'test_failed';
  const review = sheet.review;
  const completed = t.status === 'done';
  const signed = completed && drReviews.cases.some(r => r.id === sheet.review_id && r.status === 'closed' && r.decision === 'approved');
  const active = !completed && !t.archived_at && !t.merged_into && t.runtime_state === 'active';
  const canResolveFindings = (sheet.state === 'changes_requested' || sheet.recovered_rework_required
    || sheet.config_changed || sheet.config_issue || sheet.environment_pending || sheet.recovery_retryable) && active;
  const acceptanceBelow = (['ready','changes_requested'].includes(sheet.state) && active) ? '' : drAcceptanceBlock(sheet, { signed });
  const findings = (review?.items || []).map(item => {
    const isBlocker = item.severity === 'blocker';
    const isEnvironment = isBlocker && /^\[环境\]/.test(item.summary);
    const isConfig = isBlocker && /^\[配置\]/.test(item.summary);
    const kind = isConfig ? '测试配置' : isEnvironment ? '真实环境待验证' : isBlocker ? '代码/待核对' : '可选';
    const text = esc([item.file, item.summary].filter(Boolean).join(' · '))
      + ' <small>(' + kind + ')</small>';
    return canResolveFindings && !isEnvironment && !isConfig
      ? '<label class="flow-check"><input type="checkbox" data-flow-issue="' + esc(item.id) + '"'
        + (isBlocker ? ' checked' : '') + '><span>' + text + '</span></label>'
      : '<div class="flow-check">' + text + '</div>';
  }).join('');
  const needDecision = (review?.need_decision || []).map(item => '<div class="flow-check"><b>'
    + esc(item.question) + '</b><small>' + esc((item.options || []).join(' / ')) + '</small></div>').join('');
  const pendingDecision = (drDecisions || []).find(d => d.status === 'pending'
    && (review?.need_decision || []).some(item => item.question === d.question));
  const roundText = Number.isInteger(Number(sheet.rounds))
    ? '自动互搏 ' + Number(sheet.rounds) + '/' + Number(sheet.max_rounds ?? 2) + ' 轮'
      + (Number(sheet.tech_retries) > 0 ? ' · 已自动重试技术异常 ' + Number(sheet.tech_retries) + ' 次' : '')
    : '';
  const failureCategoryLabel = {
    technical: '技术性异常', verifiable: '可验证开发问题', human: '需人工决策'
  }[sheet.failure_category] || '';
  const testLabel = sheet.recovered ? (sheet.recovered.testsOk ? '全部仓库隔离测试通过' : '仓库测试待通过') : testFailed ? '测试未通过' : sheet.test?.exitCode === 0 ? '项目测试通过' : '';
  const test = testLabel ? '<div><h4>' + esc(testLabel) + '</h4>' + (sheet.test_log ? '<details'
    + (testFailed ? ' open' : '') + '><summary>测试日志</summary><pre class="flow-log">'
    + esc(sheet.test_log) + '</pre></details>' : '')
    + '</div>' : '';
  const showReviewBelow = review && !canResolveFindings;
  const reviewHtml = showReviewBelow ? '<div class="dr-review-brief">'
    + '<h4>' + (review.verdict === 'pass' && !review.parse_failed && !findings && !needDecision ? '只读审阅通过' : 'AI 审阅把关结论') + '</h4>'
    + (review.summary ? '<div class="doc-md">' + mdToHtml(review.summary) + '</div>' : '')
    + findings
    + (needDecision ? '<div><h4>待决定</h4>' + needDecision
      + (pendingDecision ? '<div class="flow-actions">'
        + drViewButton('处理待决定', 'action', 'decisions', pendingDecision.id, true) + '</div>' : '')
      + '</div>' : '')
    + (roundText ? '<div class="hint">' + esc(roundText) + '</div>' : '')
    + (sheet.state === 'blocked' && failureCategoryLabel ? '<div class="hint">中断类型：' + esc(failureCategoryLabel) + '</div>' : '')
    + (sheet.heterogeneous_warning ? '<div class="hint">' + esc(sheet.heterogeneous_warning) + '</div>' : '')
    + '</div>'
    : (canResolveFindings && (needDecision || roundText || sheet.heterogeneous_warning)
      ? '<div class="dr-review-brief">'
        + (needDecision ? '<div><h4>待决定</h4>' + needDecision
          + (pendingDecision ? '<div class="flow-actions">'
            + drViewButton('处理待决定', 'action', 'decisions', pendingDecision.id, true) + '</div>' : '')
          + '</div>' : '')
        + (roundText ? '<div class="hint">' + esc(roundText) + '</div>' : '')
        + (sheet.heterogeneous_warning ? '<div class="hint">' + esc(sheet.heterogeneous_warning) + '</div>' : '')
        + '</div>' : '');
  const readyBits = [];
  if (sheet.test) readyBits.push(sheet.test.exitCode === 0 ? '项目测试已通过' : '测试结果已记录');
  if (review?.verdict === 'pass' && !review.parse_failed) readyBits.push('AI 只读审阅已通过');
  const readyNote = readyBits.length ? readyBits.join('，') + '。请逐项核对后签收，发现问题可点「不符合」退回开发，无需逐行读代码。'
    : '请逐项核对后签收，发现问题可点「不符合」退回开发。';
  const stateLabel = signed ? '已签字' : completed ? '任务已完成'
    : sheet.recovery_retryable ? '可重试' : sheet.config_changed ? '可重跑' : sheet.config_issue ? '待调整配置' : sheet.environment_pending ? '待环境验证' : ({
    ready: '待签字', changes_requested: '有审阅意见', test_failed: '测试未通过', blocked: sheet.recovered_rework_required ? '审阅退回 · 待返工' : '待核对'
  }[sheet.state] || sheet.state || '');
  const stateTone = signed ? 'is-ok' : sheet.state === 'ready' ? 'is-warn'
    : ['test_failed', 'blocked'].includes(sheet.state) ? 'is-bad' : 'is-warn';
  const techLinks = [
    sheet.dev_session_id ? drViewButton('开发会话', 'agents', '', sheet.dev_session_id) : '',
    (drEvidence.artifacts || []).some(a => a.kind === 'diff' || a.kind === 'test')
      ? drViewButton('证据与记录', 'materials', 'artifacts') : '',
    (drReviews.latest || (drReviews.cases || []).length)
      ? drViewButton('审阅记录', 'materials', 'review') : ''
  ].filter(Boolean).join('');
  const gs = sheet.git_status;
  const gsFailed = !!gs?.failed;
  const roundPaths = new Set(files.map(f => f.file));
  const gsModified = !gsFailed && gs && Array.isArray(gs.modified) ? gs.modified : [];
  const gsUntracked = !gsFailed && gs && Array.isArray(gs.untracked) ? gs.untracked : [];
  // 只列本轮改动之外的文件：工作区可能混有他人/往轮的变更，不能与本轮归属混在一起。
  const wsExtraM = gsModified.filter(f => !roundPaths.has(f));
  const wsExtraU = gsUntracked.filter(f => !roundPaths.has(f));
  const wsExtra = wsExtraM.length + wsExtraU.length;
  const workspaceRow = gsFailed
    ? '<div class="dr-guide-row"><span class="dr-outcome-k">工作区状态</span><ul class="ver-list">'
      + '<li>Git 状态获取失败（' + esc(gs.error || '未知原因')
      + '），无法核对本轮之外的未提交变更，请自行运行 git status。</li></ul></div>'
    : wsExtra
      ? '<div class="dr-guide-row"><span class="dr-outcome-k">工作区另有 ' + wsExtra
        + ' 个未列入本轮差异的变更，请在提交前核对归属</span><ul class="ver-list">'
        + wsExtraM.slice(0, 20).map(f => '<li><code>M</code> ' + esc(f) + '</li>').join('')
        + wsExtraU.slice(0, 10).map(f => '<li><code>?</code> ' + esc(f) + '</li>').join('')
        + (wsExtraM.length > 20 || wsExtraU.length > 10 ? '<li>其余文件请在仓库查看 git status</li>' : '')
        + '</ul></div>'
      : '';
  const codeFoldTitle = files.length
    ? '查看代码改动（本轮 ' + files.length + ' 个文件，+' + additions + ' / −' + deletions
      + (gsFailed ? '；工作区状态未知' : wsExtra ? '；另有 ' + wsExtra + ' 个未归属本轮的变更' : '') + '）'
    : gsFailed ? 'Git 工作区状态获取失败，请人工核对'
      : wsExtra ? '工作区另有 ' + wsExtra + ' 个未归属本轮的变更'
        : '技术证据与会话入口';
  const codeFold = (fileButtons || workspaceRow || techLinks)
    ? '<details class="flow-adv dr-code-fold"><summary>' + esc(codeFoldTitle) + '</summary>'
      + (fileButtons ? '<div class="flow-actions">' + fileButtons + '</div>' : '')
      + workspaceRow
      + (techLinks ? '<div class="dr-outcome-links"><span class="dr-outcome-k">追溯入口</span>' + techLinks + '</div>' : '')
      + '</details>'
    : '';
  return '<section class="dr-consensus flow-detail" aria-label="交付批阅单">'
    + '<div class="dr-delivery-head"><h3>' + (signed ? '交付已签字' : '交付批阅单') + '</h3>'
    + (stateLabel ? '<span class="dr-outcome-state ' + stateTone + '">' + esc(stateLabel) + '</span>' : '')
    + '</div>'
    + (active && (sheet.rework_count >= 3 || sheet.repeated_findings?.length)
      ? '<p class="hint">收敛提醒 · 累计返工 ' + Number(sheet.rework_count) + ' 轮'
        + (sheet.repeated_findings?.length ? '，连续两轮出现同类问题（' + esc(sheet.repeated_findings.slice(0,3).join('、')) + '）' : '')
        + '。建议核查测试配置，评估是否冻结代码进入实测，或拆分延伸任务。</p>' : '')
    + drDeliveryRealityBar(sheet, files, additions, deletions)
    + (signed || ['ready','changes_requested'].includes(sheet.state) ? drDeliveryMilestones(sheet,signed) + drRecoveredEvidence(sheet) : '')
    + drDeliveryNext(sheet, { t, signed, active, testFailed,
      reviewItems: review?.items || [], findingsHtml: findings, canResolveFindings, readyNote })
    + (active && ['ready','changes_requested'].includes(sheet.state) ? drSupplement(sheet) : '')
    + drDeliverySummary(t, sheet)
    + reviewHtml
    + test
    + (sheet.message && sheet.state !== 'blocked' ? '<div class="hint">' + esc(sheet.message) + '</div>' : '')
    + acceptanceBelow
    + codeFold
    + '</section>';
}

function drReviewRoute(session){
  const route = drSessions.review_options?.[session.id];
  if (!route) return '';
  const { primary, strong } = route;
  const line = (label, option, role) => {
    const desc = option.ok
      ? [option.agent, option.model || '默认模型', option.model.includes('#') ? '' : option.effort,
        option.fallback ? '兜底' : ''].filter(Boolean).join(' · ')
      : option.error.includes('取消勾选') ? '未配置，仍可仅送普通审阅' : option.error;
    return '<div class="dr-consensus-body"><b>' + label + '</b>　' + esc(desc)
      + ' <button type="button" class="mini-btn" data-review-settings="' + role + '">配置' + label + '</button></div>';
  };
  const canReset = r => r.ok && r.agent === 'opencode' && r.effort && !r.model.includes('#');
  return '<div class="flow-detail" aria-label="送审配置">'
    + line('方案审阅', primary, 'design_review')
    + line('强模型复核', strong, 'design_review_strong')
    + (!session.model ? '<div class="hint">规划未记录具体模型，无法确认是否为不同模型。</div>' : '')
    + (canReset(primary) || canReset(strong)
      ? '<label class="chk"><input type="checkbox" id="drDefaultReviewEffort"><span class="box" aria-hidden="true"></span>'
        + '<span class="chk-text">本次 OpenCode 审阅用默认档位</span></label>'
        + '<div class="hint">同时适用于初审和复核，不改全局设置或模型名中固定的档位。</div>' : '')
    + '</div>';
}

function drFlowPlan(session, t, opts = {}){
  const compactForDecisions = !!opts.compactForDecisions;
  const turn = session.last_turn;
  const syn = t?.plan_synthesis || null;
  const synActive = !!syn && (String(syn.lead_turn_id) === String(turn.id)
    || String(syn.synthesis_turn_id) === String(turn.id));
  const planTurnId = synActive ? syn.synthesis_turn_id : turn.id;
  const rawPr = t?.plan_review || null;
  const pr = rawPr && String(rawPr.plan_turn_id) === String(planTurnId) ? rawPr : null;
  const savedChoices = pr?.state === 'needs_decision' && drEvidence.context?.source === 'plan-review:' + pr.id;
  const review = savedChoices ? null : pr?.review || null;
  const incomplete = !!pr && pr.material_complete === false;
  const ready = pr?.state === 'ready' && !pr.stale && !incomplete
    && Number(pr.context_version || 0) === Number(drEvidence.context?.version || 0);
  const route = drSessions.review_options?.[session.id];
  const blocked = t.open_decision_count > 0 || (rawPr && !ready);
  const stateText = pr ? (incomplete
    ? (pr.integrity_error || '原审阅未覆盖完整方案，请重新送审')
    : ({
      ready: ready ? '方案已过审，待拍板' : '需求或共识已变化，请重新送审',
      changes_requested: '方案仍有必改项，待人工裁决',
      needs_decision: '方案有业务取舍待拍板',
      parse_failed: '审阅回执无法解析，待人工核对',
      blocked: '方案审阅受阻，待人工核对'
    }[pr.state] || pr.state)) : '';
  const mustFix = (review?.must_fix || []).map(item => '<li>' + esc([item.file, item.summary]
    .filter(Boolean).join(' · ')) + '</li>').join('');
  const optional = (review?.optional || []).map(item => '<li>' + esc([item.file, item.summary]
    .filter(Boolean).join(' · ')) + '</li>').join('');
  const need = (review?.need_decision || []).map(item => '<div class="flow-check"><b>'
    + esc(item.question) + '</b><small>' + esc((item.options || []).join(' / ')) + '</small></div>').join('');
  const decision = (drDecisions || []).find(d => d.status === 'pending'
    && (review?.need_decision || []).some(item => item.question === d.question));
  const roundText = pr ? '自动修订 ' + Number(pr.rounds || 0) + '/' + Number(pr.max_rounds || 0) + ' 轮' : '';
  const reviewedThisTurn = !!pr && String(pr.plan_turn_id) === String(planTurnId);
  const hideReview = ready || (t.open_decision_count > 0 && !pr?.stale);
  const retryReview = reviewedThisTurn && !ready;

  const reviewHtml = pr ? '<div class="flow-detail" aria-label="方案审阅结果">'

    + (incomplete ? '<div class="hint">' + esc(pr.integrity_error || '原审阅未覆盖完整方案，请重新送审') + '</div>' : '')
    + (pr.state === 'blocked' && pr.message ? '<div class="hint">' + esc(pr.message) + '</div>' : '')
    + (review?.summary ? '<div class="doc-md">' + mdToHtml(review.summary) + '</div>' : '')
    + (mustFix ? '<div><h4>必改项</h4><ul class="ver-list">' + mustFix + '</ul></div>' : '')
    + (need && !compactForDecisions ? '<details class="flow-adv"><summary>审阅提出的问题 · ' + review.need_decision.length + '</summary>' + need + '</details>' : '')
    + (optional ? '<div><h4>可选建议</h4><ul class="ver-list">' + optional + '</ul></div>' : '')
    + (roundText ? '<div class="hint">' + esc(roundText)
      + (pr.heterogeneous_warning ? ' · ' + esc(pr.heterogeneous_warning) : '') + '</div>' : '')
    + '</div>' : '';
  const planText = synActive ? syn.synthesis_text : turn.result_text || turn.summary;
  const planDigest = !pr && planText ? drClipText(drDigestText(planText), 240) : '';
  const originals = synActive ? '<div class="flow-detail">'
    + '<details><summary>方案 A（主控原文）</summary><div class="doc-md">'
    + mdToHtml(String(syn.lead_text || '')) + '</div></details>'
    + '<details><summary>方案 B（异构对照原文）</summary><div class="doc-md">'
    + mdToHtml(String(syn.peer_text || '')) + '</div></details></div>' : '';
  if (compactForDecisions) {
    return '<details class="dr-consensus dr-consensus-fold"><summary><span>方案与审阅详情</span>'
      + '<span class="dr-fold-meta">' + esc(roundText || (synActive ? '双模型合成方案' : '展开查看方案全文')) + '</span></summary>'
      + reviewHtml
      + '<div class="doc-md">' + mdToHtml(planText || '') + '</div>'
      + (synActive && syn.heterogeneous_warning ? '<div class="hint">' + esc(syn.heterogeneous_warning) + '</div>' : '')
      + originals
      + '<div class="rel-act">' + drViewButton('查看规划会话', 'agents', '', session.id) + '</div></details>';
  }
  const pending = Number(t.open_decision_count || 0);
  const missing = route && !route.primary.ok;
  const title = pending ? '还有 ' + pending + ' 项决定未处理' : savedChoices ? '已保存决定，待修订方案' : incomplete ? stateText : pr?.stale ? '共识已更新，请重新送审' : stateText
    || (rawPr ? '规划已更新，请重新送审' : '方案待采纳');
  const adopt = '<button type="button" class="mini-btn' + (ready ? ' primary' : '')
    + '" data-flow-plan="' + esc(planTurnId) + '">' + (ready ? '拍板并开始开发' : '直接拍板并开发') + '</button>';
  const showInlinePlanIssues = !!pr && ['changes_requested', 'parse_failed', 'blocked'].includes(pr.state) && !pending && !incomplete;
  const submit = '<button type="button" class="mini-btn' + (pending ? '' : ' primary')
    + '" data-flow-review-plan="' + esc(planTurnId) + '"'
    + (showInlinePlanIssues ? ' data-flow-revise="1"' : '')
    + (missing ? ' disabled' : '') + '>'
    + (savedChoices ? '修订并复核' : incomplete ? '重新送审完整方案' : showInlinePlanIssues && pr.state === 'changes_requested' ? '按意见修订并复核' : retryReview || rawPr ? '重新审阅方案' : '送方案审阅') + '</button>';
  const next = pending ? '先确认业务口径，处理完再复核方案。'
    : ready ? '方案已通过 AI 审阅。核对下方方案摘要和开发模型后，由你确认开工。'
    : missing ? route.primary.error
    : incomplete ? '保留当前方案和已确认的决定。完整复审通过后，再由你发起开发。'
    : showInlinePlanIssues ? '自动修订已达上限或审阅受阻。请看清以下未解决问题，补充你的要求或驳回理由后再继续修订复核：'
    : '先检查方案和待定口径。审阅结束后仍需你确认开发。';
  const inlinePlanIssuesHtml = showInlinePlanIssues
    ? '<div class="dr-confirm-box">'
      + (pr.state === 'blocked' && pr.message ? '<div class="hint">' + esc(pr.message) + '</div>' : '')
      + (review?.summary ? '<div class="dr-outcome-k">审阅官结论</div><div class="doc-md">' + mdToHtml(review.summary) + '</div>' : '')
      + (mustFix ? '<div class="dr-outcome-k">仍未解决的必改项</div><ul class="ver-list">' + mustFix + '</ul>' : '')
      + '</div>'
      + '<textarea class="dec-note" id="drPlanReviseNote" rows="2" maxlength="3000" aria-label="补充方案修订要求或原因" placeholder="补充你的修订要求或驳回某条意见的原因（可选）"></textarea>'
    : '';
  return '<section class="dr-next flow-detail" aria-label="方案与下一步">'
    + '<div class="dr-priority"><h4>' + esc(title) + '</h4><p>' + esc(next) + '</p>'
    + inlinePlanIssuesHtml
    + (planDigest ? '<p class="dr-plan-excerpt">' + esc(planDigest) + '</p>' : '')
    + (t.verify_blocked ? '<p>查证仍有待确认项　' + drViewButton('查看查证依据', 'materials', 'verify') + '</p>' : '')
    + (ready && !blocked ? '<div class="flow-options">' + drFlowModel('dev') + '</div>' : '')
    + (hideReview ? '' : '<div class="flow-options"><label class="chk"><input type="checkbox" id="drStrongReview"'
      + (route && !route.strong.ok ? ' disabled' : '') + '>'
      + '<span class="box" aria-hidden="true"></span><span class="chk-text">复杂需求·追加强模型复核</span></label></div>')
    + '<div class="flow-actions">'
    + (pending ? drViewButton('处理待决定', 'action', 'decisions', decision?.id || '', true) : '')
    + (hideReview ? (blocked ? '' : adopt) : submit)
    + drViewButton('查看规划会话', 'agents', '', session.id) + '</div></div>'
    + (hideReview || !route ? '' : '<details class="flow-adv"' + (missing ? ' open' : '') + '><summary>审阅设置'
      + (route?.primary.ok ? ' · ' + esc([route.primary.model || route.primary.agent, route.primary.effort].filter(Boolean).join(' · ')) : '')
      + '</summary>' + drReviewRoute(session) + '</details>')
    + (showInlinePlanIssues ? '' : reviewHtml)
    + '<details class="flow-adv"><summary>' + (synActive ? '双模型盲写合成方案' : '方案全文')
    + '</summary><div class="doc-md">' + mdToHtml(planText || '') + '</div>'
    + (synActive && syn.heterogeneous_warning ? '<div class="hint">' + esc(syn.heterogeneous_warning) + '</div>' : '')
    + originals + '</details>'
    + (!blocked && !ready && !t.verify_blocked ? '<details class="flow-adv"><summary>跳过审阅，直接开发</summary>'
      + '<div class="flow-options">' + drFlowModel('dev') + adopt + '</div></details>' : '')
    + '</section>';
}

function drPlanSummaryFold(plan, t){
  if (!plan?.last_turn) return '';
  const syn = t?.plan_synthesis || null;
  const synActive = !!syn && (String(syn.lead_turn_id) === String(plan.last_turn.id)
    || String(syn.synthesis_turn_id) === String(plan.last_turn.id));
  const planText = synActive ? syn.synthesis_text : plan.last_turn.result_text || plan.last_turn.summary;
  if (!planText) return '';
  return '<details class="dr-consensus dr-consensus-fold"><summary><span>当前方案</span>'
    + '<span class="dr-fold-meta">' + esc(synActive ? '双模型合成 · 展开查看' : '展开查看') + '</span></summary>'
    + '<div class="doc-md">' + mdToHtml(planText) + '</div>'
    + '<div class="rel-act">' + drViewButton('查看规划会话', 'agents', '', plan.id) + '</div></details>';
}

async function drFlowAction(btn){
  const id = drTaskId;
  const base = '/api/tasks/' + encodeURIComponent(id);
  const dispatch = btn.dataset.flowDispatch;
  const planTurnId = btn.dataset.flowPlan;
  const reviewPlanTurnId = btn.dataset.flowReviewPlan;
  const blindPlan = btn.hasAttribute('data-flow-blind-plan');
  const action = btn.dataset.flowAction;
  if (drBusy) return;
  btn.disabled = true;
  drBusy = true;
  try {
    if (action === 'apply-suggested-tests') {
      const project = (store.projects || []).find(p =>
        drTask.project_id ? p.id === drTask.project_id : p.name === drTask.project);
      const updates = drTask?.delivery?.suggested_test_updates || [];
      if (!project || !updates.length) throw new Error('当前没有可一键追加的测试配置更新');
      const payload = Array.isArray(project.test_targets) && project.test_targets.length
        ? { test_targets: project.test_targets.map(t => {
          const hit = updates.find(u => u.workspace === t.workspace);
          return hit ? { ...t, command: hit.suggested_command } : t;
        }) }
        : { test_command: updates[0].suggested_command };
      await api('PATCH', '/api/projects/' + encodeURIComponent(project.id), payload);
      await api('POST', base + '/run-recovered-delivery', { deliveryId: btn.dataset.sheetId, diffId: btn.dataset.flowDiff || '' });
      if (id === drTaskId) await drLoad();
      await refresh();
      return;
    }
    if (action === 'edit-test-config') {
      const project = (store.projects || []).find(p =>
        drTask.project_id ? p.id === drTask.project_id : p.name === drTask.project);
      if (!project) throw new Error('找不到当前任务所属项目，请刷新后重试');
      openProjectEditor(project.id);
      const field = $('#p-test-rows .test-target-cmd') || $('#p-test-command');
      field.focus();
      field.scrollIntoView({block:'center'});
      $('#projDlg').addEventListener('close', () => {
        if (id === drTaskId) void drLoad();
      }, {once:true});
      return;
    }
    if (btn.hasAttribute('data-flow-file')) {
      const file = btn.dataset.flowFile;
      const { delivery } = await api('GET', base + '/delivery?file=' + encodeURIComponent(file));
      if (id !== drTaskId) return;
      drDocDiff = delivery?.files.find(entry => entry.file === file && entry.diff) || null;
      if (!drDocDiff) throw new Error('该文件的 Diff 已不可用');
      drDocOpen('diff');
      return;
    }
    if (btn.id === 'drAutopilotToggle') {
      await api('PATCH', base, { autopilot: drTask.autopilot === false });
      $('#drMore').open = false;
    } else if (reviewPlanTurnId) {
      const box = btn.closest('section');
      const strongReview = !!box?.querySelector('#drStrongReview')?.checked;
      const defaultReviewEffort = !!box?.querySelector('#drDefaultReviewEffort')?.checked;
      const note = String(box?.querySelector('#drPlanReviseNote')?.value || '').trim();
      const revise = btn.dataset.flowRevise === '1';
      await api('POST', base + '/review-plan', {
        planTurnId: reviewPlanTurnId, strongReview, defaultReviewEffort,
        ...(revise ? { revise: true } : {}), ...(note ? { note } : {})
      });
    } else if (blindPlan || dispatch || planTurnId) {
      const fastTrack = dispatch === 'fast';
      const role = dispatch === 'plan' ? 'plan' : 'dev';
      const answers = [];
      for (const group of $('#drOverview').querySelectorAll('[data-flow-question]')) {
        const selected = group.querySelector('input:checked');
        const answer = (selected?.value || (selected && group.querySelector('.flow-custom').value) || '').trim();
        if (!answer && !fastTrack) {
          group.querySelector(selected ? '.flow-custom' : 'input')?.focus();
          throw new Error('请回答「' + group.dataset.flowQuestion + '」');
        }
        if (answer) answers.push({ question: group.dataset.flowQuestion, answer });
      }
      if (blindPlan) {
        const strongSynthesizer = !!btn.closest('.flow-adv')?.querySelector('#drStrongSynth')?.checked;
        await api('POST', base + '/blind-plan', {
          answers, note: drFlowNote, strongSynthesizer,
          ...(drFlowModels.plan ? { model: drFlowModels.plan } : {})
        });
        drFlowNote = '';
        drFlowNotes.delete(id);
      } else {
        await api('POST', base + '/dispatch', {
          role, fastTrack, answers, ...(planTurnId ? { planTurnId } : { note: drFlowNote }),
          ...(drFlowModels[role] ? { model: drFlowModels[role] } : {})
        });
        drFlowNote = '';
        drFlowNotes.delete(id);
      }
    } else if (action === 'preview-recovery') {
      const previewedRange = $('#drRecoveryRepos').value;
      const repositories = previewedRange.split(/\r?\n/).filter(line=>line.trim()).map(line=>{
        const parts=line.split('|').map(v=>v.trim());
        if (parts.length!==3 || parts.some(v=>!v)) throw new Error('每行格式：Git 根目录绝对路径 | 起始提交 | 结束提交');
        return {workspace:parts[0],base:parts[1],head:parts[2]};
      });
      if(!repositories.length)throw Error('当前没有可核对的已提交范围。请查看开发会话，先整理未归属改动；不需要手动查找仓库。');
      const preview=await api('POST',base+'/preview-recovered-commits',{deliveryId:btn.dataset.sheetId,repositories});
      const committedOnly=btn.dataset.committedOnly==='true';
      const host=$('#drRecoveryPreview');
      if (!host || drTaskId!==id) return;
      if ($('#drRecoveryRepos')?.value !== previewedRange) { toast('范围已修改，请重新核对后继续'); return; }
      host.innerHTML=drRecoveryPreviewSummary(preview,committedOnly);
      $('#drRegisterRecovery').addEventListener('click',async e=>{
        if ($('#drRecoveryRepos')?.value !== previewedRange) { toast('范围已修改，请重新核对后继续'); host.innerHTML = ''; return; }
        e.currentTarget.disabled=true;
        try {
          const registered=await api('POST',base+'/register-recovered-commits',{deliveryId:btn.dataset.sheetId,repositories,token:preview.token,acknowledged:true,allRepositoriesConfirmed:true});
          if(committedOnly){
            const {delivery}=await api('GET',base+'/delivery');
            if(delivery?.diff_id!==registered.diff_id)throw Error('提交已登记，但新交付版本已变化，请刷新核对');
            await api('POST',base+'/run-recovered-delivery',{deliveryId:delivery.id,diffId:registered.diff_id});
          }
          await refresh();
          if (drTaskId===id) await drLoad();
        } catch(err) { toast(err.message); if ($('#drRegisterRecovery')) $('#drRegisterRecovery').disabled=false; }
      });
      return;
    } else if (action === 'run-recovery' || action === 'run-environment-review') {
      const environmentEvidence=action==='run-environment-review'?String($('#drEnvironmentEvidence')?.value||'').trim():null;
      if(action==='run-environment-review'&&environmentEvidence.length<30)throw new Error('请补充完整的真实环境验收结果与证据');
      await api('POST',base+'/run-recovered-delivery',{deliveryId:btn.dataset.sheetId,diffId:btn.dataset.flowDiff,...(environmentEvidence?{environmentEvidence}:{})});
    } else if (action === 'supplement') {
      await api('POST', base + '/confirm-delivery', {supplement:true, deliveryId:btn.dataset.sheetId,diffId:btn.dataset.flowDiff});
    } else if (action === 'confirm-delivery') {
      await api('POST', base + '/confirm-delivery', { diffId: btn.dataset.flowDiff, deliveryId: btn.dataset.sheetId, renewBudget: btn.dataset.renew === 'true' });
    } else if (action === 'fix-test' || action === 'fix-review' || action === 'fix-ready') {
      const reviewItems = [...$('#drOverview').querySelectorAll('[data-flow-issue]:checked')].map(item => item.dataset.flowIssue);
      const noteEl = $('#drOverview').querySelector('#drReworkNote');
      const note = String(noteEl?.value || '').trim();
      if (action === 'fix-review' && !reviewItems.length && !note) throw new Error('请先勾选要退回的审阅意见，或填写补充说明');
      if (action === 'fix-ready' && !note) {
        noteEl?.focus();
        throw new Error('请先点某条验收标准的「不符合」，或在上方输入框写明需要修改的问题');
      }
      await api('POST', base + '/rework', { deliveryId: btn.dataset.sheetId, diffId: btn.dataset.flowDiff || null, includeTestFailure: action === 'fix-test', reviewItems, ...(note ? { note } : {}) });
    } else if (action === 'sign-off-env') {
      const note = String($('#drOverview').querySelector('#drEnvironmentEvidence')?.value || '').trim();
      await api('POST', base + '/sign-off', {
        acknowledgedDeliveryId: btn.dataset.flowAck || '',
        acceptEnvironmentPending: true,
        ...(note ? { note } : {})
      });
    } else {
      const note = action === 'sign-off' ? String($('#drOverview').querySelector('#drReworkNote')?.value || '').trim() : '';
      if (action === 'sign-off' && !await confirmCompletion(id)) return;
      const body = action === 'sign-off'
        ? { acknowledgedDeliveryId: btn.dataset.flowAck || '', ...(note ? { note } : {}) }
        : (btn.dataset.flowAck ? { acknowledgedDeliveryId: btn.dataset.flowAck } : undefined);
      await api('POST', base + '/' + action, body);
    }
    if (id === drTaskId) await drLoad();
    if (action === 'sign-off' || action === 'sign-off-env') await syncAfterDecision();
    else await refresh();
  } catch (err) {
    toast(err.message);
    if (id === drTaskId && /受保护分支/.test(err.message)) {
      const host = $('#drOverview');
      host.querySelector('[data-branch-warning]')?.remove();
      const warning = document.createElement('p');
      warning.dataset.branchWarning = '1';
      warning.setAttribute('role', 'alert');
      warning.className = 'dr-priority alert';
      warning.textContent = err.message;
      btn.parentElement.before(warning);
    }
    if (planTurnId && id === drTaskId && /重新送审/.test(err.message)) await drLoad();
  } finally {
    btn.disabled = false;
    drBusy = false;
  }
}

/* 需求与共识：优先展示需求共识，未整理时直接兜底展示原始需求正文，避免新卡空白。 */
function drRawText(t){
  const parts = [];
  if (t?.payload?.text) parts.push(String(t.payload.text).trim());
  if (t?.payload?.urls?.length) parts.push('链接：\n' + t.payload.urls.join('\n'));
  return parts.filter(Boolean).join('\n\n');
}

function drConsensusBlock(t, { collapsed = false } = {}){
  const ctx = drEvidence.context;
  const ctxBody = String(ctx?.body || '').trim();
  const briefBody = String(t.brief || '').trim();
  const rawBody = drRawText(t);
  const text = ctxBody || briefBody || rawBody;
  const sourceKind = ctxBody ? 'context' : briefBody ? 'brief' : rawBody ? 'raw' : 'empty';
  const heading = sourceKind === 'context' ? '需求共识 · v' + ctx.version
    : sourceKind === 'brief' ? '需求说明'
    : sourceKind === 'raw' ? '原始需求'
    : '需求共识';
  const limit = collapsed ? 320 : 520;
  const excerpt = text
    ? esc(text.length > limit ? text.slice(0, limit) + '…' : text)
    : '';
  const accept = extractAcceptanceItems(text);
  const rules = ctx?.structured?.plan_rules || [];
  const imgCount = t.payload?.images?.length || 0;
  const fileCount = t.payload?.files?.length || 0;
  const attachTags = [
    imgCount ? drViewButton('含 ' + imgCount + ' 张图片', 'materials', 'imgs') : '',
    fileCount ? drViewButton('含 ' + fileCount + ' 个附件', 'materials', 'files') : ''
  ].filter(Boolean).join('');
  const docMode = sourceKind === 'raw' ? 'raw' : '1';
  const inner = (text
      ? '<div class="dr-consensus-body">' + excerpt.replace(/\n/g, '<br>') + '</div>'
      : '<div class="hint">暂无补充正文，可直接「先出方案」，或先补充需求说明。</div>')
    + (attachTags ? '<div class="dr-req-meta">' + attachTags + '</div>' : '')
    + (accept.length ? '<div class="dr-accept-h">验收标准</div><ul class="ver-list">'
      + accept.slice(0, 6).map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '')
    + (rules.length ? '<details><summary>已确认口径 · ' + rules.length + ' 项</summary><ul class="ver-list">'
      + rules.map(r => '<li>' + esc(r.question) + '<br><strong>' + esc(r.answer) + '</strong></li>').join('') + '</ul></details>' : '')
    + '<div class="rel-act">'
    + (text ? '<button type="button" class="mini-btn" data-doc-open="' + docMode + '">展开全文</button>'
      : drViewButton('补充原文', 'materials', 'raw'))
    + drViewButton('编辑共识', 'materials', 'context')
    + ((t.merged_into || t.archived_at || t.status === 'done') ? ''
      : '<button type="button" class="mini-btn" data-consensus-build="1">' + (ctxBody || briefBody ? 'AI 重新整理' : 'AI 整理需求') + '</button>')
    + '</div>';
  if (collapsed) {
    const meta = rules.length ? '已确认 ' + rules.length + ' 项口径'
      : text ? drClipText(text, 34)
      : '暂无正文';
    return '<details class="dr-consensus dr-consensus-fold"><summary><span>' + esc(heading)
      + '</span><span class="dr-fold-meta">' + esc(meta) + '</span></summary>' + inner + '</details>';
  }
  return '<section class="dr-consensus dr-req-card"><h3>' + esc(heading) + '</h3>' + inner + '</section>';
}

function drOverviewHasInlineDecisions(t){
  if (!t || drTab !== 'req' || t.status === 'done' || t.archived_at || t.merged_into || t.runtime_state !== 'active') {
    return false;
  }
  return drDecisions.some(d => ['pending', 'needs_evidence', 'deferred'].includes(d.status)
    || ['failed', 'unknown'].includes(d.handoff?.status));
}

function drInlineDecisionsBlock(t){
  if (!drOverviewHasInlineDecisions(t)) return '';
  const sec = decisionsSection(t, { onlyOpen: true, namePrefix: 'ov-' });
  if (!sec) return '';
  return '<section class="dr-next attention dr-inline-decisions" aria-label="待决定事项">'
    + '<div class="dr-next-label">需要你拍板</div><h3>' + esc(sec.title) + '</h3>'
    + sec.body + '</section>';
}

/* 从需求说明里抽「## 验收标准」段落，用来预填审理授权。 */
function extractAcceptanceItems(text){
  const raw = String(text || '');
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  const out = [];
  let inSection = false;
  for (const line of lines) {
    const h = line.match(/^#{1,6}\s*(.+?)\s*$/);
    if (h) {
      inSection = /验收|acceptance/i.test(h[1]);
      continue;
    }
    if (!inSection) continue;
    const m = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/);
    if (m && m[1]) out.push(m[1].replace(/^\[[ xX]\]\s*/, ''));
  }
  return out.slice(0, 20);
}

function drSetOverview(html){
  // 下拉套壳会改写 DOM，比较原始 HTML 避免刷新时重建控件。
  if (drOverviewHtml === html) return;
  drOverviewHtml = html;
  const host = $('#drOverview');
  const focused = host.contains(document.activeElement) ? document.activeElement : null;
  const buttonLabel = btn => btn.getAttribute('aria-label') || btn.textContent;
  const label = focused?.tagName === 'BUTTON' ? buttonLabel(focused) : '';
  const expanded = [...host.querySelectorAll('details[open] > summary')].map(node => node.textContent);
  const openPanels = [...host.querySelectorAll('details[open][data-live-panel]')].map(node => node.dataset.livePanel);
  const options = [...host.querySelectorAll('#drStrongSynth, #drStrongReview, #drDefaultReviewEffort')];
  const textNotes = [...host.querySelectorAll('#drReworkNote, #drPlanReviseNote')].map(el => ({
    id: el.id, value: el.value, selStart: el.selectionStart, selEnd: el.selectionEnd, focused: focused === el
  }));
  const issueChecks = new Map([...host.querySelectorAll('[data-flow-issue]')].map(el => [el.dataset.flowIssue, el.checked]));
  for (let i = selList.length - 1; i >= 0; i--) {
    if (host.contains(selList[i].wrap)) selList.splice(i, 1);
  }
  host.innerHTML = html;
  host.querySelectorAll('details > summary').forEach(node => {
    const panel = node.parentElement.dataset.livePanel;
    if (expanded.includes(node.textContent) || (panel && openPanels.includes(panel))) node.parentElement.open = true;
    if (focused?.tagName === 'SUMMARY' && focused.textContent === node.textContent) {
      node.focus({ preventScroll:true });
    }
  });
  for (const input of options) {
    const replacement = host.querySelector('#' + input.id);
    if (!replacement) continue;
    replacement.checked = !replacement.disabled && input.checked;
    if (focused === input) replacement.focus({ preventScroll:true });
  }
  for (const note of textNotes) {
    const replacement = host.querySelector('#' + note.id);
    if (!replacement) continue;
    replacement.value = note.value;
    if (note.id === 'drReworkNote') drCheckAcceptanceNote(replacement);
    if (note.focused) {
      replacement.focus({ preventScroll: true });
      try { replacement.setSelectionRange(note.selStart, note.selEnd); } catch {}
    }
  }
  for (const [issueId, checked] of issueChecks) {
    const cb = host.querySelector('[data-flow-issue="' + CSS.escape(issueId) + '"]');
    if (cb) cb.checked = checked;
  }
  if (host.querySelector('.sel-native')) {
    buildSels(host);
    selSync();
  }
  if (typeof bindDecisionHandlers === 'function' && host.querySelector('.dec-row')) {
    bindDecisionHandlers(host);
  }
  if (label) [...host.querySelectorAll('button')].find(btn => buttonLabel(btn) === label)?.focus({ preventScroll:true });
  if (typeof drSyncLiveClock === 'function') drSyncLiveClock();
}

function drRenderOverview(t){
  const sessions = drSessions.sessions || [];
  const busy = sessions.find(agentSessionBusy);
  const plan = sessions.filter(s => s.role === 'plan' && s.slot !== 'plan_peer'
    && s.last_turn?.status === 'completed')
    .sort((a, b) => String(b.last_turn.ended_at).localeCompare(String(a.last_turn.ended_at)))[0];
  const adopted = drEvidence.context?.structured?.plan_turn_id;
  const effectivePlanTurn = plan && t.plan_synthesis
    && [String(t.plan_synthesis.lead_turn_id), String(t.plan_synthesis.synthesis_turn_id)]
      .includes(String(plan.last_turn.id))
    ? t.plan_synthesis.synthesis_turn_id : plan?.last_turn?.id;
  const canAdopt = t.status !== 'done' && t.runtime_state === 'active' && !t.archived_at && !t.merged_into
    && plan && (String(effectivePlanTurn) !== String(adopted) || drAdoptedNeedsReview(t))
    && !busy && !t.delivery;
  const drCollabMs = v => {
    if (v == null || v === '') return '未上报';
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return '未知';
    return n < 1000 ? `${n} 毫秒`
      : n < 60000 ? `${(n / 1000).toFixed(1)} 秒`
      : `${(n / 60000).toFixed(1)} 分钟`;
  };
  const drCollabNum = v => {
    if (v == null || v === '') return '未上报';
    const n = Number(v);
    return Number.isFinite(n) && n >= 0
      ? n.toLocaleString('zh-CN', { maximumFractionDigits: 8 })
      : '未知';
  };
  const drCollabSafe = v => esc(String(v)).replace(/([\/\\_.:+-])/g, '$1<wbr>');
  const drCollabTime = v => {
    if (v == null || v === '') return '未上报';
    const d = new Date(v);
    return Number.isNaN(d.getTime())
      ? drCollabSafe(v)
      : drCollabSafe(d.toLocaleString('zh-CN', { hour12: false, timeZoneName: 'short' }));
  };
  const drCollabUsage = u => {
    if (u == null) return '未上报';
    const n = drCollabNum;
    const costText = u.cost == null || u.cost === ''
      ? '费用未知'
      : Number.isFinite(Number(u.cost)) && Number(u.cost) >= 0
        ? `费用 ${esc(String(u.cost))}（币种未上报）`
        : '费用未知';
    return `输入 ${n(u.input_tokens)} · 输出 ${n(u.output_tokens)} · 推理 ${n(u.reasoning_tokens)} · 缓存读 ${n(u.cache_read_tokens)} · 缓存写 ${n(u.cache_write_tokens)} · 合计 ${n(u.total_tokens)} · ${costText}`;
  };
  const drCollaborationReport = collab => {
    if (collab?.unavailable) return '<div class="hint">AI 协作报告暂时无法读取，请重新打开任务</div>';
    const turns = collab && Array.isArray(collab.turns) ? collab.turns : [];
    if (!turns.length) return '';
    const total = collab.turn_count == null ? turns.length : collab.turn_count;
    const coverage = n => n == null || !total ? '未上报' : `${n}/${total}（${Math.round(n / total * 100)}%）`;
    const statusName = {
      completed: '已完成', failed: '失败', interrupted: '已中断',
      unknown: '未知', queued: '排队中', running: '运行中'
    };
    const roleName = { dev: '开发', plan: '规划', review: '评审', test: '测试' };
    const effortName = { none: '默认', minimal: '极低', low: '低', medium: '中', high: '高' };
    const label = (map, v, fallback) => v == null || v === '' ? fallback : drCollabSafe(map[v] || v);
    const rows = turns.map((turn, i) => {
      const no = turns.length - i;
      const status = label(statusName, turn.status, '未知');
      const agent = turn.agent == null || turn.agent === '' ? '未上报' : drCollabSafe(turn.agent);
      const model = turn.model == null || turn.model === '' ? '默认模型未上报' : drCollabSafe(turn.model);
      return `<details class="dr-consensus dr-consensus-body">
        <summary>第 ${no} 轮 · ${status}</summary>
        <div>实际运行：${drCollabMs(turn.duration_ms)}</div>
        <div>起止：${drCollabTime(turn.started_at)} → ${drCollabTime(turn.ended_at)}</div>
        <div>智能体：${agent} · 模型（会话配置）：${model}</div>
        <div>角色（配置）：${label(roleName, turn.role, '未上报')} · 档位（配置）：${label(effortName, turn.effort, '默认')}</div>
        <div>返工：${turn.rework_reason == null || turn.rework_reason === '' ? '未标记' : drCollabSafe(turn.rework_reason)}</div>
        <div>用量：${drCollabUsage(turn.usage)}</div>
      </details>`;
    }).join('');
    const foldMeta = `共 ${drCollabNum(total)} 轮 · 实际运行 ${drCollabMs(collab.elapsed_ms)}`;
    return `<details class="dr-consensus dr-collab-fold">
      <summary><span>AI 协作报告</span><span class="dr-fold-meta">${foldMeta}</span></summary>
      <div class="hint">共 ${drCollabNum(total)} 轮 · Token 采集 ${coverage(collab.measured_count)} 轮 · 计时 ${coverage(collab.timed_count)} 轮 · 已标记返工 ${drCollabNum(collab.rework_count)} 轮</div>
      <div class="hint">实际运行 ${drCollabMs(collab.elapsed_ms)} · 累计用时 ${drCollabMs(collab.cumulative_ms)} · 同时运行 ${drCollabMs(collab.parallel_ms)}</div>
      <div class="hint">汇总用量（仅已采集轮次）：${drCollabUsage(collab.totals)}</div>
      ${rows}
      <div class="hint">说明：输入 Token 含缓存；费用由适配器上报，不等于账单，币种未上报，不做换算；仅全部轮次均上报费用时才汇总。</div>
    </details>`;
  };
  const drOverviewSnapshot = task => {
    const arts = drEvidence.artifacts || [];
    const diffArt = arts.find(a => a.kind === 'diff');
    const testArt = arts.find(a => a.kind === 'test' || a.kind === 'test_log');
    const chips = [];
    if (diffArt) {
      const n = Number(diffArt.meta?.file_count || diffArt.meta?.files?.length || 0);
      chips.push(n > 0 ? `变更文件 ${n}` : '已有代码改动');
    }
    if (testArt) {
      const ok = testArt.check_state === 'passed' || testArt.meta?.exit_code === 0;
      chips.push(ok ? '测试已通过' : '测试待核对');
    }
    if (!chips.length) return '';
    return '<section class="dr-snapshot" aria-label="交付成果摘要">'
      + '<div class="dr-snapshot-meta">'
      + chips.map(c => '<span class="dr-guide-pill">' + esc(c) + '</span>').join('')
      + '</div><div class="dr-cta">'
      + (diffArt ? '<button type="button" class="mini-btn" data-doc-open="diff">查看改动</button>' : '')
      + drViewButton('资料与验收', 'materials', 'artifacts')
      + '</div></section>';
  };
  const drRecentBlock = prog => prog
    ? '<section class="dr-recent"><h4>最近进展</h4>' + prog.body + '</section>'
    : '';
  const overview = content => drSetOverview(drStageBar(t) + content + drCollaborationReport(drSessions.collaboration));
  if (drSessions.unavailable) {
    overview('<section class="dr-next attention" role="alert">'
      + '<div class="dr-next-label">状态未同步</div><h3>会话状态加载失败</h3>'
      + '<p>' + esc(drSessions.error || '暂时无法读取该任务的会话列表，请重试后再派工。') + '</p>'
      + '<div class="dr-cta"><button type="button" class="mini-btn primary" data-agent-reload="1">重试加载会话</button></div></section>'
      + drConsensusBlock(t, { collapsed: false }));
    return;
  }
  const hasDev = sessions.some(s => s.role === 'dev');
  const hasDiff = (drEvidence.artifacts || []).some(a => a.kind === 'diff');
  const flowBusy = busy && ['dev', 'plan', 'review'].includes(busy.role);
  const inlineDecs = drInlineDecisionsBlock(t);

  // 1. 执行中（查证/规划/方案审阅/开发/测试/代码审阅）：首屏给实时进度，下方保留折叠的方案与需求，不再清空。
  if ((t.live_state && t.live_state.stage !== 'blocked') || flowBusy) {
    const busyStage = busy?.role === 'dev' ? 'developing'
      : busy?.role === 'plan' ? 'planning'
      : (['design_review', 'design_review_strong'].includes(busy?.slot) || (!hasDev && !hasDiff && !t.delivery))
        ? 'plan_reviewing' : 'reviewing';
    const progress = t.live_state || { stage: busyStage, text: '执行中', files: [] };
    overview(drFlowProgress({ live_state: progress }, { session: busy })
      + drPlanSummaryFold(plan, t)
      + drConsensusBlock(t, { collapsed: true }));
    return;
  }

  // 2. 交付验收态（含受阻待核对）：首屏直接展示成果摘要、受阻/审阅结论与签字/核对放行入口，绝不回退到阶段 1 按钮。
  if ((t.status === 'done' || t.runtime_state === 'active') && !t.archived_at && !t.merged_into && ['ready', 'changes_requested', 'test_failed', 'blocked'].includes(t.delivery?.state)) {
    overview(drFlowDelivery(t) + drFlowProgress(t) + inlineDecs
      + drConsensusBlock(t, { collapsed: true }));
    return;
  }

  // 3. 方案评审态：若有待决定口径，直接把待办项推到首屏拍板；否则展示方案操作卡（送审 / 修订复核 / 拍板开发）。
  if (canAdopt) {
    const blockedProgress = t.live_state?.stage === 'blocked' ? drFlowProgress(t) : '';
    if (inlineDecs) {
      overview(blockedProgress + inlineDecs
        + drFlowPlan(plan, t, { compactForDecisions: true })
        + drConsensusBlock(t, { collapsed: true }));
    } else {
      overview(blockedProgress + drFlowPlan(plan, t) + drConsensusBlock(t, { collapsed: true }));
    }
    return;
  }

  // 4. 仓库查证进行中：首屏展示查证进度与「跳过查证直接开发」，同时保留展开的需求正文。
  if (t.runtime_state === 'active' && ['pending', 'running'].includes(t.verification?.state)) {
    const skipBtn = projectForTask(t)?.dirs?.length && !t.blocked
      ? '<button type="button" class="mini-btn" data-flow-dispatch="fast">跳过查证直接开发</button>' : '';
    overview(drFlowProgress({ live_state: { stage: 'verifying', text: '正在读取仓库快照', files: [] } }, { extraActions: skipBtn })
      + drConsensusBlock(t, { collapsed: false }));
    return;
  }

  const review = t.status === 'done' ? null : drReviews.cases?.find(r => ['waiting_decision', 'blocked', 'paused'].includes(r.status));
  const stalled = sessions.find(s => ['unknown', 'unavailable'].includes(s.status) || s.last_turn?.status === 'failed');
  const project = projectForTask(t);
  const projectReady = !!(project?.dirs?.length && !project.archived_at);
  const progress = timelineSection(3);

  // 5. 特殊态 / 终态 / 中断态：优先显示状态与恢复入口，下方保留折叠需求与动态。
  if (t.merged_into || t.archived_at || t.status === 'done' || ['paused', 'taken_over'].includes(t.runtime_state)) {
    let status = STATUS_LABEL[t.status] || '未开始';
    let detail = t.runtime_note || '';
    let action = '';
    let attention = false;
    if (t.merged_into) {
      status = '已合并 · 只读';
    } else if (t.archived_at) {
      status = '已归档';
      action = '<button type="button" class="mini-btn" id="drUnarchive">取回</button>';
    } else if (t.status === 'done') {
      status = drReviews.latest?.status === 'closed' ? '审理已结案' : '已完成';
      detail = '可在「资料与验收」查看完整交付与验证记录。';
      action = drViewButton('查看资料与记录', 'materials', 'artifacts');
    } else {
      status = t.runtime_state === 'paused' ? '任务已暂停' : '人工接管中';
      detail = detail || (busy ? sessionLabel(busy) + '仍在执行' : '恢复后可以继续派工。');
      action = '<button type="button" class="mini-btn primary" id="drResume">恢复运行</button>';
      attention = true;
    }
    overview('<section class="dr-next' + (attention ? ' attention' : '') + '">'
      + '<div class="dr-next-label">' + (attention ? '需要处理' : '当前状态') + '</div><h3>' + esc(status) + '</h3>'
      + (detail ? '<p>' + esc(detail) + '</p>' : '')
      + (action ? '<div class="dr-cta">' + action + '</div>' : '') + '</section>'
      + drFlowProgress(t) + (t.delivery ? drFlowDelivery(t) : drOverviewSnapshot(t))
      + drConsensusBlock(t, { collapsed: true })
      + drRecentBlock(progress));
    return;
  }

  // 6. 活跃任务存在独立待决定事项（非 canAdopt 场景，如查证或开发中提起的决策）：首屏直接处理待办。
  if (inlineDecs) {
    overview(inlineDecs
      + drFlowProgress(t)
      + drOverviewSnapshot(t)
      + drConsensusBlock(t, { collapsed: true })
      + drRecentBlock(progress));
    return;
  }

  // 7. 审理中 / 会话异常 / 已有代码改动待测 / 已完成规划待开发：首屏聚焦当前进度卡。
  if (review || stalled || busy) {
    let status = '', detail = '', action = '', attention = false;
    if (review) {
      const next = reviewStep(review);
      status = next.status;
      detail = next.reason || review.acceptance;
      action = next.action === 'test' ? reviewTestButton(true)
        : drViewButton(next.action === 'approve' ? '查看并确认' : '查看审理', 'action', 'review', review.id, true);
      attention = true;
    } else {
      const session = stalled || busy;
      status = sessionLabel(session) + ' · ' + agentStatusText(session);
      detail = session.last_turn?.error || '';
      action = drViewButton(stalled ? '核对会话' : '查看会话', 'agents', '', session.id, !!stalled)
        + (stalled ? drViewButton('运行与接管', 'materials', 'runtime') : '');
      attention = !!stalled;
    }
    overview('<section class="dr-next' + (attention ? ' attention' : '') + '">'
      + '<div class="dr-next-label">' + (attention ? '需要处理' : '当前状态') + '</div><h3>' + esc(status) + '</h3>'
      + (detail ? '<p>' + esc(detail) + '</p>' : '')
      + (action ? '<div class="dr-cta">' + action + '</div>' : '') + '</section>'
      + drFlowProgress(t) + (t.delivery ? drFlowDelivery(t) : drOverviewSnapshot(t))
      + drConsensusBlock(t, { collapsed: true })
      + drRecentBlock(progress));
    return;
  }

  const checkedDiff = (drEvidence.artifacts || []).find(a => a.kind === 'diff' && a.check_state === 'checked');
  const anyDiff = checkedDiff || (drEvidence.artifacts || []).find(a => a.kind === 'diff');
  const planDone = sessions.some(s => s.role === 'plan' && s.last_turn?.status === 'completed');
  const devSession = sessions.filter(s => s.role === 'dev')
    .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))[0];
  if (checkedDiff || anyDiff || hasDev || (planDone && !hasDev)) {
    let status = '', detail = '', action = '', attention = false;
    const resumeDevBtn = (label, primary = true) => '<button type="button" class="mini-btn' + (primary ? ' primary' : '') + '" '
      + (effectivePlanTurn ? 'data-flow-plan="' + esc(effectivePlanTurn) + '"' : 'data-flow-dispatch="dev"')
      + '>' + esc(label) + '</button>';
    if (checkedDiff) {
      status = '有新的代码改动，待测试 / 审阅';
      detail = '先运行项目测试，再发起或查看代码审阅。';
      action = reviewTestButton(true) + drViewButton('查看审阅', 'materials', 'review');
    } else if (anyDiff) {
      status = '已有改动记录，待核对与测试';
      detail = anyDiff.check_note || '请先在资料与验收核对改动，再运行测试或送审。';
      action = drViewButton('查看证据与记录', 'materials', 'artifacts', '', true)
        + (devSession ? drViewButton('查看开发会话', 'agents', '', devSession.id) : '');
      attention = true;
    } else if (hasDev) {
      const turnStatus = devSession?.last_turn?.status || '';
      if (!turnStatus) {
        status = '开发会话已创建，尚未执行回合';
        const blockedText = t.live_state?.stage === 'blocked' ? String(t.live_state.text || '').trim() : '';
        detail = blockedText
          ? '上次开发启动失败：' + blockedText
          : '已挂接 ' + sessionLabel(devSession) + '，但还没有执行记录（可能上次启动受阻或服务重启中断）。';
        action = (projectReady ? resumeDevBtn('重新发起开发', true) : '')
          + drViewButton('查看开发会话', 'agents', '', devSession.id, !projectReady);
        attention = true;
      } else if (turnStatus === 'interrupted') {
        status = '开发回合已中断，待继续';
        detail = '上次开发执行被中断，尚未产出可验收改动。';
        action = (projectReady ? resumeDevBtn('继续开发', true) : '')
          + drViewButton('查看开发会话', 'agents', '', devSession.id, !projectReady);
        attention = true;
      } else {
        status = '开发回合已结束，尚未记录代码改动';
        detail = '可先在开发会话查看输出，或继续让开发补充改动并生成交付。';
        action = drViewButton('查看开发会话', 'agents', '', devSession.id, true)
          + (projectReady ? resumeDevBtn('继续开发', false) : '');
      }
    } else {
      status = '方案已就绪，待开始开发';
      detail = '规划会话已给出方案，可确认后启动开发。';
      action = '<button type="button" class="mini-btn primary" id="drStartDev">开始开发</button>'
        + drViewButton('查看规划会话', 'agents');
    }
    overview('<section class="dr-next' + (attention ? ' attention' : '') + '">'
      + '<div class="dr-next-label">' + (attention ? '需要处理' : '当前进度') + '</div><h3>' + esc(status) + '</h3>'
      + '<p>' + esc(detail) + '</p><div class="dr-cta">' + action + '</div></section>'
      + drFlowProgress(t) + (t.delivery ? drFlowDelivery(t) : '')
      + drPlanSummaryFold(plan, t)
      + drConsensusBlock(t, { collapsed: true })
      + (progress ? '<h3>最近进展</h3>' + progress.body : ''));
    return;
  }

  // 8. 阶段 1（需求澄清 / 待启动）：首屏先看需求正文，紧接着给出清晰的澄清与下一步入口（先出方案为主）。
  let notice = '';
  if (t.status === 'todo' && !hasDev && projectReady && !project.verify_enabled) {
    notice = '<section class="dr-next"><div class="dr-next-label">可选加速</div><h3>可以开启项目只读查证</h3>'
      + '<p>项目已配源目录，开启只读查证后会先查仓库事实再出方案。</p>'
      + '<div class="dr-cta"><button type="button" class="mini-btn" id="drVerifyEnable">开启本项目只读查证并查库</button></div></section>';
  } else if (t.verify_blocked && !drFlowQuestions(t).length) {
    notice = '<section class="dr-next attention"><div class="dr-next-label">需要处理</div><h3>待确认查证结果</h3>'
      + '<div class="dr-cta">' + drViewButton('查看待确认项', 'materials', 'verify', '', true) + '</div></section>';
  } else if (!projectReady) {
    const noDirStatus = t.dev_ready === false ? '待澄清' : t.status === 'doing' ? '继续推进' : '准备就绪';
    const noDirDetail = t.dev_ready === false
      ? (t.dev_gaps?.[0] || '先补齐需求细节，再决定是否启动会话。')
      : t.status === 'doing'
        ? '按当前共识继续推进；需要外部 Agent 时可启动会话。'
        : '建议先由规划角色梳理方案，简单任务也可以直接开发。';
    const noDirAction = t.dev_ready === false
      ? '<button type="button" class="mini-btn primary" id="drReady">确认需求清晰</button>'
      : '<button type="button" class="mini-btn primary" id="drStartPlan">先出方案</button>'
        + '<button type="button" class="mini-btn" id="drStartDev">直接开发</button>'
        + (t.status === 'doing' ? drViewButton('查看会话', 'agents') : '');
    notice = '<section class="dr-next' + (t.dev_ready === false ? ' attention' : '') + '">'
      + '<div class="dr-next-label">' + (t.dev_ready === false ? '需要处理' : '下一步') + '</div><h3>' + esc(noDirStatus) + '</h3>'
      + '<p>' + esc(noDirDetail) + '</p><div class="dr-cta">' + noDirAction + '</div></section>';
  }

  overview(drConsensusBlock(t, { collapsed: false })
    + drFlowProgress(t)
    + notice
    + drClarifyBlock(t)
    + (progress ? '<h3>最近进展</h3>' + progress.body : ''));
}

/* 确认后等外部回执，拿到 delivered/failed/unknown 再刷新决策区。 */
async function watchDecisionHandoff(id){
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const r = await api('GET', '/api/decisions/' + encodeURIComponent(id));
      const h = r.decision && r.decision.handoff;
      if (!h) return;
      if (['delivered', 'failed', 'unknown'].includes(h.status)) {
        await drLoad();
        await syncAfterDecision();
        return;
      }
    } catch { return; }
  }
}

/* 确认按钮要说清去向：已绑会话直接点名，没绑时跟随「决定去向」下拉。 */
function decisionResolveLabel(d, destValue){
  const target = (drSessions.sessions || []).find(s => s.id === d.target_session_id);
  if (d.target_session_id) {
    return target ? '确认并投递给 ' + sessionLabel(target) : '确认并投递给原会话';
  }
  const value = String(destValue || 'context');
  if (value.startsWith('session:')) {
    const s = (drSessions.sessions || []).find(x => x.id === value.slice('session:'.length));
    return s ? '确认并投递给 ' + sessionLabel(s) : '确认并投递给所选会话';
  }
  if (value === 'new:plan') return '确认并投递给新建规划会话';
  if (value === 'new:dev') return '确认并投递给新建开发会话';
  return '确认并写入需求共识';
}

/* 1C-2：待决策卡。确认后由服务端生成固定 Handoff 回原 Session。 */
function decisionsSection(t, opts = {}){
  const onlyOpen = !!opts.onlyOpen;
  const namePrefix = opts.namePrefix || '';
  const selectedId = !onlyOpen && drTarget?.section === 'decisions' && drTarget.record;
  const review = t.plan_review;
  const pending = drDecisions.filter(d => ['pending','needs_evidence','deferred'].includes(d.status));
  const activeOpen = drDecisions.filter(d => ['pending', 'needs_evidence', 'deferred'].includes(d.status)
    || ['failed', 'unknown'].includes(d.handoff?.status));
  const batch = review?.state === 'needs_decision' && !review.stale && t.runtime_state === 'active'
    && !t.archived_at && !t.merged_into && t.status !== 'done'
    && pending.length > 0 && pending.length === t.open_decision_count
    && pending.every(d => d.status === 'pending' && d.evidence?.plan_review_artifact_id === review.id)
    && (!selectedId || pending.some(d => d.id === selectedId));
  const decisions = batch ? pending
    : onlyOpen ? activeOpen.slice(0, 20)
    : selectedId ? drDecisions.filter(d => d.id === selectedId) : drDecisions.slice(0, 20);
  if (!decisions.length) return null;
  const known = new Set(drDecisions.map(d => d.id));
  for (const id of decisionOptionDrafts.keys()) if (!known.has(id)) decisionOptionDrafts.delete(id);
  for (const id of decisionNoteDrafts.keys()) if (!known.has(id)) decisionNoteDrafts.delete(id);
  for (const id of decisionDestDrafts.keys()) if (!known.has(id)) decisionDestDrafts.delete(id);
  const done = t.status === 'done';
  const baseEditable = !t.merged_into && !t.archived_at;
  const handoffLabel = (h) => ({
    created: '已确认，待发送',
    sending: '已确认，发送中',
    delivered: '已确认，已送达',
    failed: h && h.turn_id ? '已确认，发送失败（可能已送达，待人工核对）' : '已确认，发送失败，可重试',
    unknown: '已确认，投递状态未知，待人工核对'
  }[h.status] || ('已确认，' + h.status));
  const rows = decisions.map(d => {
    const open = ['pending', 'needs_evidence', 'deferred'].includes(d.status);
    const options = d.options || [];
    const selectedCustom = d.selected_option_id === CUSTOM_DECISION_ID;
    const selected = selectedCustom ? { id: CUSTOM_DECISION_ID, label: '其他（自行说明）' }
      : options.find(o => o.id === d.selected_option_id);
    const draftId = decisionOptionDrafts.get(d.id);
    const chosenId = selected ? selected.id
      : open && (draftId === CUSTOM_DECISION_ID || options.some(o => o.id === draftId)) ? draftId : '';
    const noteDraft = open ? (decisionNoteDrafts.has(d.id) ? decisionNoteDrafts.get(d.id) : '') : '';
    const canConfirm = !!chosenId && (chosenId !== CUSTOM_DECISION_ID || !!noteDraft.trim());
    const impacts = options.filter(o => o.impact)
      .map(o => '<li>' + esc(o.label) + ' · ' + esc(o.impact) + '</li>').join('');
    const h = d.handoff || null;
    const target = drSessions.sessions.find(s => s.id === d.target_session_id);
    // 没绑目标时，让人当场选去向：只写共识 / 投给已有 plan·dev / 新建一个再投。
    const targets = (drSessions.sessions || []).filter(s => ['plan', 'dev'].includes(s.role));
    const destChoices = [{ value: 'context', label: '仅写入需求共识（不投递）' }]
      .concat(targets.map(s => ({ value: 'session:' + s.id, label: '投递给 · ' + sessionLabel(s) })))
      .concat([
        { value: 'new:plan', label: '新建规划会话并投递' },
        { value: 'new:dev', label: '新建开发会话并投递' }
      ]);
    const savedDest = decisionDestDrafts.get(d.id);
    const destValue = savedDest && destChoices.some(x => x.value === savedDest) ? savedDest : 'context';
    const destOpts = destChoices.map(x => '<option value="' + esc(x.value) + '"'
      + (x.value === destValue ? ' selected' : '') + '>' + esc(x.label) + '</option>').join('');
    const dest = !d.target_session_id && baseEditable && open
      ? '<select class="dec-dest sel-native" data-sel="field" aria-label="决定去向"'
        + (done ? ' disabled' : '') + '>' + destOpts + '</select>'
      : '';
    const showChoices = open && baseEditable && !done;
    const allChoices = options.concat([{
      id: CUSTOM_DECISION_ID,
      label: '其他（自行说明）',
      impact: '以上选项都不符合时，在下方写明你的决定'
    }]);
    const choices = showChoices
      ? '<div class="dec-choices" role="radiogroup" aria-label="' + esc('选择决定：' + d.question) + '">'
        + allChoices.map(o => '<label class="chk dec-choice">'
          + '<input type="radio" name="' + esc(namePrefix) + 'dec-' + esc(d.id) + '" value="' + esc(o.id) + '"'
          + (o.id === chosenId ? ' checked' : '') + (done ? ' disabled' : '') + '>'
          + '<span class="box" aria-hidden="true"></span>'
          + '<span class="dec-choice-main"><span class="dec-choice-label">' + esc(o.label) + '</span>'
          + (o.impact ? '<span class="dec-choice-impact">'
            + (o.id === CUSTOM_DECISION_ID ? esc(o.impact) : '影响 · ' + esc(o.impact)) + '</span>' : '')
          + '</span></label>').join('')
        + '</div>'
        + '<textarea class="dec-note" rows="2" maxlength="4000" data-decision-note="' + esc(d.id)
        + '" aria-label="' + esc('补充说明：' + d.question) + '" placeholder="'
        + esc(chosenId === CUSTOM_DECISION_ID ? '请填写你的决定或口径说明（必填）' : '补充说明（可选，例如例外条件或后续要求）')
        + '">' + esc(noteDraft) + '</textarea>'
      : '';
    const turn = [target?.running, target?.last_turn].find(turn => turn && turn.id === h?.turn_id);
    let turnStatus = turn?.status;
    if (!turnStatus && h?.receipt) {
      try { turnStatus = JSON.parse(h.receipt)?.status; } catch { /* 早期回执可能是文本 */ }
    }
    const retryable = baseEditable && !done && d.status === 'resolved' && h
      && ['created', 'failed'].includes(h.status) && !h.turn_id;
    const retryBlocked = done && d.status === 'resolved' && h
      && ['created', 'failed'].includes(h.status) && !h.turn_id;
    return '<div class="dec-row" data-decision-id="' + esc(d.id) + '"'
      + (done ? ' data-decision-done="1"' : '') + '>'
      + '<div class="dec-q">' + esc(d.question) + '</div>'
      + (batch ? '' : '<div class="dec-meta">' + esc(DECISION_LABEL[d.status] || d.status) + ' · 共识 v' + d.context_version
      + (selected ? ' · 已选 ' + esc(selected.label) : '') + '</div>')
      + ((d.status === 'cancelled' || d.status === 'resolved') && d.decision_note
        ? '<p class="dec-note-saved">' + (d.status === 'resolved' ? '说明：' : '') + esc(d.decision_note) + '</p>' : '')
      + (d.recommendation ? '<p>' + esc(d.recommendation) + '</p>' : '')
      + (!showChoices && impacts ? '<ul class="ver-list">' + impacts + '</ul>' : '')
      + (batch ? '' : target ? '<div class="dec-meta">续办对象 · ' + esc(sessionLabel(target)) + '</div>'
        : d.target_session_id ? '<div class="dec-meta">原会话不可用 · ' + esc(d.target_session_id) + '</div>' : '')
      + evidenceLinks(d.evidence?.artifact_ids)
      + (d.evidence?.verification_id
        ? (t.verification?.id === d.evidence.verification_id
          ? drViewButton('查看查证依据', 'materials', 'verify')
          : '<div class="dec-meta">关联查证 · ' + esc(d.evidence.verification_id) + '（历史版本）</div>') : '')
      + (h ? '<div class="dec-handoff">续办：' + esc(handoffLabel(h))
        + (turnStatus ? ' · 原会话' + esc(TURN_STATUS_LABEL[turnStatus] || turnStatus) : '')
        + (h.error ? ' · ' + esc(h.error) : '') + '</div>' : '')
      + (done && open ? '<div class="dec-meta">任务已完成，无法续办</div>' : '')
      + choices
      + (batch ? '' : showChoices ? '<div class="dec-act">' + dest
        + '<button class="mini-btn' + (canConfirm && !done ? ' primary' : '') + '" data-decision-resolve="'
        + esc(d.id) + '"' + (!canConfirm || done ? ' disabled' : '') + '>'
        + esc(decisionResolveLabel(d, destValue)) + '</button>'
        + (d.status === 'pending'
          ? '<button class="mini-btn" data-decision-action="needs_evidence" data-id="' + esc(d.id) + '">需要补证</button>'
          : '<button class="mini-btn" data-decision-action="reopen" data-id="' + esc(d.id) + '">重新打开</button>')
        + (d.status !== 'deferred' ? '<button class="mini-btn" data-decision-action="defer" data-id="' + esc(d.id) + '">暂缓</button>' : '')
        + '<button class="mini-btn" data-decision-action="cancel" data-id="' + esc(d.id) + '">取消</button></div>'
        : retryable ? '<div class="dec-act"><button class="mini-btn" data-decision-retry="' + esc(d.id) + '">重试续办</button></div>'
          : retryBlocked ? '<div class="dec-meta">任务已完成，不能重试续办</div>' : '')
      + '</div>';
  }).join('');
  if (batch) return {key:'decisions', title:'确认方案口径 · ' + pending.length + ' 项',
    body:'<p class="dr-consensus-body">选定后写入共识。' + (t.autopilot === false ? '此任务已关闭自动接力。' : '可自动修订并复核，开发前仍需你确认。') + '</p>'
      + '<div class="dec-list dec-batch">' + rows + '</div><div class="flow-actions"><button class="mini-btn primary" data-plan-choices="'
      + esc(review.id) + '">确认并写入共识</button>'
      + (t.autopilot === false ? '' : '<button class="mini-btn" data-plan-save-only>只保存，稍后复核</button>') + '</div>'};
  return { key: 'decisions', title: onlyOpen ? '待决定事项 · ' + decisions.length + ' 项' : selectedId ? '决定与续办' : '决策记录 ' + drDecisions.length,
    body: '<div class="dec-list">' + rows + '</div>' };
}

/* 决策卡交互绑定：概览首屏与资料/待处理页签共用，保证草稿与校验一致。 */
function bindDecisionHandlers(host){
  const decisionRowAnswer = (row) => {
    const chosen = row?.querySelector('.dec-choice input[type=radio]:checked');
    const noteEl = row?.querySelector('[data-decision-note]');
    const optionId = chosen?.value || '';
    const note = String(noteEl?.value || '').trim();
    const ready = !!optionId && (optionId !== CUSTOM_DECISION_ID || !!note);
    return { optionId, note, ready, noteEl };
  };
  const syncDecisionRow = (row) => {
    if (!row) return;
    const { optionId, ready, noteEl } = decisionRowAnswer(row);
    if (noteEl) {
      noteEl.placeholder = optionId === CUSTOM_DECISION_ID
        ? '请填写你的决定或口径说明（必填）'
        : '补充说明（可选，例如例外条件或后续要求）';
    }
    const btn = row.querySelector('[data-decision-resolve]');
    if (btn && row.dataset.decisionDone !== '1') {
      btn.disabled = !ready;
      btn.classList.toggle('primary', ready);
    }
  };
  host.querySelectorAll('.dec-choice input[type=radio]').forEach(input => {
    input.addEventListener('change', () => {
      const row = input.closest('.dec-row');
      const id = row?.dataset.decisionId;
      if (!id || !input.checked) return;
      decisionOptionDrafts.set(id, input.value);
      syncDecisionRow(row);
      if (input.value === CUSTOM_DECISION_ID) row.querySelector('[data-decision-note]')?.focus();
    });
  });
  host.querySelectorAll('[data-decision-note]').forEach(noteEl => {
    noteEl.addEventListener('input', () => {
      const row = noteEl.closest('.dec-row');
      const id = row?.dataset.decisionId;
      if (!id) return;
      if (noteEl.value) decisionNoteDrafts.set(id, noteEl.value);
      else decisionNoteDrafts.delete(id);
      syncDecisionRow(row);
    });
  });

  const saveChoices = host.querySelector('[data-plan-choices]');
  if (saveChoices) {
    const id = drTaskId;
    const saveOnly = host.querySelector('[data-plan-save-only]');
    const rows = [...host.querySelectorAll('.dec-batch .dec-row[data-decision-id]')];
    const update = () => {
      const n = rows.filter(row => decisionRowAnswer(row).ready).length;
      saveChoices.disabled = n !== rows.length || !n;
      if (saveOnly) saveOnly.disabled = saveChoices.disabled;
      saveChoices.textContent = (saveOnly ? '确认并自动修订复核 · ' : '确认并写入共识 · ') + n + '/' + rows.length;
    };
    rows.forEach(row => {
      row.addEventListener('change', update);
      row.addEventListener('input', update);
    });
    update();
    const submitChoices = async resume => {
      if (drBusy || id !== drTaskId) return;
      const answers = rows.map(row => {
        const { optionId, note } = decisionRowAnswer(row);
        return { id: row.dataset.decisionId, optionId, ...(note ? { note } : {}) };
      });
      drBusy = saveChoices.disabled = true;
      try {
        if (saveOnly) saveOnly.disabled = true;
        const result = await api('POST', '/api/tasks/' + encodeURIComponent(id) + '/plan-choices',
          {reviewId:saveChoices.dataset.planChoices, answers, resume});
        answers.forEach(answer => {
          decisionOptionDrafts.delete(answer.id);
          decisionNoteDrafts.delete(answer.id);
        });
        if (id === drTaskId) {
          if (drTab !== 'req') drShow('req');
          await drLoad();
        }
        await syncAfterDecision();
        toast(result.queued ? '决定已保存，正在修订方案并复核' : '决定已保存，' + (result.reason || '可稍后复核'));
      } catch (err) { update(); toast(err.message); }
      finally { drBusy = false; }
    };
    saveChoices.addEventListener('click', () => submitChoices(!!saveOnly));
    saveOnly?.addEventListener('click', () => submitChoices(false));
  }

  // 去向改变时，确认按钮同步写清会投到哪里。
  host.querySelectorAll('.dec-dest').forEach(sel => {
    sel.addEventListener('change', () => {
      const row = sel.closest('.dec-row');
      const id = row?.dataset.decisionId;
      if (!id) return;
      decisionDestDrafts.set(id, sel.value);
      const d = drDecisions.find(x => x.id === id);
      const btn = row.querySelector('[data-decision-resolve]');
      if (d && btn) btn.textContent = decisionResolveLabel(d, sel.value);
    });
  });

  // 决策确认 / 生命周期
  host.querySelectorAll('[data-decision-resolve]').forEach(decResolve => {
    decResolve.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = decResolve.dataset.decisionResolve;
      const d = drDecisions.find(x => x.id === id);
      const row = decResolve.closest('.dec-row');
      const { optionId, note, ready } = decisionRowAnswer(row);
      const destSel = row?.querySelector('.dec-dest');
      if (!d || !optionId) { toast('先选择一个选项'); return; }
      if (!ready) { toast('选择「其他」时请先填写补充说明'); row?.querySelector('[data-decision-note]')?.focus(); return; }
      if (drTask?.status === 'done') { toast('任务已完成，无法续办'); return; }
      decResolve.disabled = true;
      try {
        let targetSessionId = d.target_session_id || null;
        if (!targetSessionId && destSel) {
          const v = String(destSel.value || 'context');
          if (v.startsWith('session:')) targetSessionId = v.slice('session:'.length);
          else if (v.startsWith('new:')) {
            const role = v.slice('new:'.length);
            const project = projectForTask(drTask);
            const primary = ((project && project.dirs) || []).find(x => x.primary)
              || ((project && project.dirs) || [])[0];
            if (!primary) throw new Error('先给项目配一个工作目录，才能新建会话');
            const created = await api('POST', '/api/tasks/' + encodeURIComponent(drTaskId) + '/sessions', {
              role, working_directory: primary.path
            });
            targetSessionId = created.session.id;
          }
        }
        const r = await api('POST', '/api/decisions/' + encodeURIComponent(id) + '/resolve', {
          optionId, ...(note ? { note } : {}), ...(targetSessionId ? { targetSessionId } : {})
        });
        decisionOptionDrafts.delete(id);
        decisionNoteDrafts.delete(id);
        decisionDestDrafts.delete(id);
        toast(r.queued ? '已确认，正在投递'
          : targetSessionId ? '决策已确认并记录' : '决策已确认，写入需求共识');
        await drLoad();
        await syncAfterDecision();
        if (r.queued) watchDecisionHandoff(id);
      } catch (err) {
        toast('确认失败：' + err.message);
        decResolve.disabled = false;
      }
    });
  });

  host.querySelectorAll('[data-decision-retry]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.decisionRetry;
      const d = drDecisions.find(x => x.id === id);
      if (!d || !d.selected_option_id) { toast('这笔决定还没有选择选项'); return; }
      if (!d.target_session_id) { toast('这张决策卡没有绑定原目标 Session'); return; }
      if (drTask?.status === 'done') { toast('任务已完成，无法续办'); return; }
      btn.disabled = true;
      btn.textContent = '重试中…';
      try {
        const r = await api('POST', '/api/decisions/' + encodeURIComponent(id) + '/resolve', {
          optionId: d.selected_option_id, ...(d.decision_note ? { note: d.decision_note } : {}), targetSessionId: d.target_session_id
        });
        toast(r.queued ? '已重新发送到原 Session' : (r.handoff ? '续办状态：' + r.handoff.status : '决策已确认'));
        await drLoad();
        await syncAfterDecision();
        if (r.queued) watchDecisionHandoff(id);
      } catch (err) {
        toast('重试失败：' + err.message);
        btn.disabled = false;
        btn.textContent = '重试续办';
      }
    });
  });

  host.querySelectorAll('[data-decision-action]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = btn.dataset.decisionAction;
      const id = btn.dataset.id;
      try {
        await api('POST', '/api/decisions/' + encodeURIComponent(id) + '/transition',
          { action });
        decisionDestDrafts.delete(id);
        if (['cancel', 'supersede'].includes(action)) {
          decisionOptionDrafts.delete(id);
          decisionNoteDrafts.delete(id);
        }
        await drLoad();
        await syncAfterDecision();
        toast('决策状态已更新');
      } catch (err) { toast('更新失败：' + err.message); }
    });
  });
}

function evidenceLinks(ids){
  if (!Array.isArray(ids) || !ids.length) return '';
  return '<div class="dr-evidence"><span>关联证据</span>' + ids.map(id => {
    const item = drEvidence.artifacts.find(a => a.id === id);
    return '<a href="/api/artifacts/' + encodeURIComponent(id) + '" target="_blank" rel="noopener">'
      + esc(item ? (item.meta?.command || item.kind + ' · ' + item.path.split('/').pop()) : id) + '</a>';
  }).join('') + '</div>';
}

/* 固定自动送审：有效 dev Turn（completed + Diff）送到同一个 review Session。 */
function autoReviewBlock(t){
  if (t.merged_into) return '<div class="ver-status">此事务已合并，自动送审设置为只读。</div>';
  const targets = (drSessions.sessions || []).filter(s => s.role === 'review' && (s.agent === 'codex' || s.read_only));
  const current = t.auto_review_session_id || '';
  if (!targets.length) {
    return '<div class="auto-review"><div class="ver-status">使用项目或角色默认审阅设置。'
      + '也可以在有只读审阅会话后指定此卡的送审对象。</div></div>';
  }
  return '<div class="auto-review"><div class="mat-role-row"><span>自动送审</span>'
    + '<select class="auto-review-target sel-native" data-sel="field">'
    + '<option value=""' + (!current ? ' selected' : '') + '>按角色默认</option>'
    + targets.map(s => '<option value="' + esc(s.id) + '"' + (s.id === current ? ' selected' : '') + '>'
      + esc((s.agent === 'codex' ? 'Codex' : 'OpenCode') + ' · ' + (s.model || '默认模型'))
      + '</option>').join('')
    + '</select><button type="button" class="mini-btn" data-auto-review-save="1">保存</button></div>'
    + '<div class="ver-status">开发轮完成后，写入事件覆盖的工作区变更会自动送到这个审阅会话；'
    + '退回、驳回和结案仍由人处理。</div></div>';
}

function reviewTestButton(primary = false){
  const project = (store.projects || []).find(p =>
    drTask?.project_id ? p.id === drTask.project_id : p.name === drTask?.project);
  const diff = drEvidence.artifacts.find(a => a.kind === 'diff' && a.check_state === 'checked');
  const targets = project?.test_targets || [];
  const command = targets.length ? targets.find(t => t.workspace === diff?.meta?.workspace)?.command : project?.test_command;
  const canRun = command && diff?.meta?.after_worktree;
  const primaryClass = primary ? ' primary' : '';
  return (canRun ? '<button type="button" class="mini-btn' + primaryClass
    + '" data-run-tests="' + esc(diff.id) + '" title="' + esc(command) + '">运行项目测试</button>' : (targets.length && diff?.meta?.after_worktree ? '<span class="ver-status">未配置该仓库测试命令</span>' : ''))
    + '<button type="button" class="mini-btn' + (canRun ? '' : primaryClass)
    + '" data-test-evidence>登记测试结果</button>';
}

function reviewStep(r){
  const status = REVIEW_LABEL[r.status] || r.status;
  if (r.usage?.autopilot) return { status, reason: r.reason || '', action: 'delivery' };
  const current = drReviews.readiness?.[r.id];
  if (!current) return { status, reason: r.reason || '' };
  if (current.conflict) return { status: '审理依据已变化', reason: current.conflict };
  const checks = current.checks;
  const blocked = Object.values(checks).find(c => !c.ok && !['evidence:diff', 'evidence:test'].includes(c.name));
  if (blocked) return { status: '暂不能结案', reason: blocked.reason };
  if (r.status === 'paused') return { status, reason: r.reason, action: 'resume' };
  if (!checks['evidence:diff'].ok || (!checks['evidence:test'].ok && !current.hasCurrentDiff)) {
    return { status: '待补证', reason: '缺少当前版本的已核验 Diff。请先检查开发会话。', action: 'diff' };
  }
  if (!checks['evidence:test'].ok) return { status: '待补证', reason: checks['evidence:test'].reason, action: 'test' };
  if (current.ok) return { status, reason: '验收检查已通过，等待人工确认。', action: 'approve' };
  return { status, reason: r.reason || '' };
}

function acceptanceChecklist(review, policy, editable){
  const items = policy?.acceptance_items || [];
  if (!items.length) return '';
  const evidence = drEvidence.artifacts.filter(a => a.check_state === 'checked');
  return '<ul class="ver-list">' + items.map(item => {
    const saved = review.acceptance_checks?.[item.id];
    const button = (mode, label) => '<button type="button" class="mini-btn" data-acceptance-mode="'
      + mode + '" data-acceptance-item="' + esc(item.id) + '" data-review-id="' + esc(review.id) + '">'
      + label + '</button>';
    const selector = evidence.length ? '<select class="sel-native" data-sel="field" data-acceptance-evidence aria-label="验收证据">'
      + '<option value="">选择证据</option>' + evidence.map(a => '<option value="' + esc(a.id) + '"'
        + (saved?.artifact_id === a.id ? ' selected' : '') + '>' + esc(a.kind + ' · ' + a.path) + '</option>').join('')
      + '</select>' + button('evidence', '绑定证据') : '';
    const label = !saved ? '待验收' : saved.mode === 'manual' ? '已人工确认' : '已绑定证据';
    return '<li>' + esc(item.text) + ' · ' + label
      + (saved?.artifact_id ? evidenceLinks([saved.artifact_id]) : '')
      + (editable ? '<div class="dec-act">' + button('manual', '人工确认') + selector
        + (saved ? button('clear', '清除') : '') + '</div>' : '') + '</li>';
  }).join('') + '</ul>';
}

/* 2A：受控审理。进行中的记录显示当前检查，结案记录显示归档的依据。 */
function reviewSection(t){
  if (drReviews.loading) {
    return { key: 'review', title: '受控审理', body: '<div class="ver-status">正在加载审阅记录…</div>' };
  }
  if (drReviews.unavailable) {
    return {
      key: 'review', title: '受控审理',
      body: '<div class="ver-err" role="alert">审阅记录加载失败：' + esc(drReviews.error || '服务暂不可用') + '</div>'
        + '<div class="dec-act"><button type="button" class="mini-btn primary" data-review-reload="1">重试加载审阅</button></div>'
    };
  }
  const selectedId = drTarget?.section === 'review' && drTarget.record;
  const r = selectedId ? drReviews.cases.find(item => item.id === selectedId) : drReviews.latest;
  if (selectedId && !r) return { key:'review', title:'审理记录', body:'这条审理记录目前不可用。' };
  const policies = drReviews.policies || [];
  const open = r && ['waiting_decision', 'blocked', 'paused'].includes(r.status);
  const editable = !t.merged_into && !t.archived_at && t.status !== 'done';
  const policyBtn = !editable ? '' : '<button class="mini-btn" data-review-policy="1">'
    + (policies.length ? '更新审理授权' : '创建审理授权') + '</button>';
  const waive = editable && (policies.some(p => !p.revoked_at) || open)
    ? '<button type="button" class="mini-btn" data-waive-review>人工结案</button>' : '';
  if (!r) {
    return {
      key: 'review', title: '受控审理',
      body: '<div class="review-box"><div class="ver-status">还没有审理案例。需要先创建一份授权（验收标准、轮数、是否自动结案），'
        + 'Cabinet 会先跑确定性规则，不通过只呈交人工，不自动推进。</div>'
        + (editable ? '<div class="dec-act">' + policyBtn + reviewTestButton()
          + '<button class="mini-btn" data-review-start="1">开始审理</button>' + waive + '</div>' : '')
        + '</div>'
    };
  }
  const next = open ? reviewStep(r) : {
    status: r.decision === 'waived' ? '已人工豁免' : REVIEW_LABEL[r.status] || r.status, reason: r.reason
  };
  const decisionButton = (action, label, primary = false) =>
    '<button type="button" class="mini-btn' + (primary ? ' primary' : '') + '" data-review-action="'
    + action + '" data-review-id="' + esc(r.id) + '">' + label + '</button>';
  const available = editable && open && (!t.runtime_state || t.runtime_state === 'active');
  let primary = '';
  if (available && next.action === 'test') primary = reviewTestButton(true);
  if (available && next.action === 'approve') primary = decisionButton('approve', '人工通过', true);
  if (available && next.action === 'resume') primary = decisionButton('resume', '恢复审理', true);
  if (available && next.action === 'diff') primary = drViewButton('查看开发会话', 'agents', '', '', true);
  if (available && next.action === 'delivery') primary = drViewButton('打开交付批阅单', 'req', '', '', true);
  const secondary = available ? policyBtn + (next.action === 'resume' ? '' : decisionButton('pause', '暂停'))
    + decisionButton('needs_evidence', '退回补证') + decisionButton('reject', '驳回')
    + (next.action === 'approve' && drReviews.readiness[r.id].hasCurrentDiff ? reviewTestButton() : '') : '';
  const restart = editable && ((!open && !selectedId) || drReviews.readiness?.[r.id]?.conflict)
    ? '<button type="button" class="mini-btn" data-review-start>重新审理</button>' : '';
  const current = drReviews.readiness?.[r.id];
  const policy = policies.find(item => item.id === r.policy_id);
  const labels = { task:'任务状态', runtime:'运行状态', authorization:'审理授权', version:'共识版本',
    acceptance:'验收标准', 'evidence:diff':'变更记录（Diff）', 'evidence:test':'测试证据',
    'evidence:workspace':'工作区版本', 'completion:dependencies':'前置任务', 'completion:children':'子项',
    'evidence:record':'原审理证据', requirement:'需求版本', 'budget:rounds':'审理轮数', 'budget:time':'审理时间' };
  const checks = Object.values(current?.checks || r.checks || {}).map(c =>
    '<li>' + (c.ok ? '✓ ' : '✗ ') + esc(labels[c.name] || c.name) + (c.reason ? '：' + esc(c.reason) : '') + '</li>').join('');
  return {
    key: 'review', title: '受控审理 · ' + esc(next.status),
    body: '<div class="review-box"><div class="ver-status"><b>' + esc(next.status) + '</b>'
      + (next.reason ? ' · ' + esc(next.reason) : '') + '</div>'
      + (primary || restart ? '<div class="dec-act">' + primary + restart + '</div>' : '')
      + '<ul class="ver-list">' + (checks || '<li>没有检查记录</li>') + '</ul>'
      + (policy?.acceptance_items?.length ? acceptanceChecklist(r, policy, available && r.status !== 'paused' && !policy.revoked_at)
        : (r.acceptance ? '<div class="ver-foot">验收：' + esc(r.acceptance) + '</div>' : ''))
      + (r.closed_at ? '<div class="ver-foot">结案：' + esc(ago(r.closed_at)) + '</div>' : '')
      + evidenceLinks(current?.evidenceIds || r.evidence_ids)
      + (secondary || waive ? '<div class="dec-act">' + secondary + waive + '</div>' : '')
      + '</div>'
  };
}

/* 2B：任务运行状态。暂停/人工接管时 Agent 不再接受新消息。 */
function runtimeSection(t){
  const st = t.runtime_state || 'active';
  const label = st === 'paused' ? '已暂停' : st === 'taken_over' ? '人工接管' : '运行中';
  const action = t.merged_into ? '' : st === 'active'
    ? '<button class="mini-btn" data-runtime="paused">暂停</button>'
      + '<button class="mini-btn" data-runtime="taken_over">人工接管</button>'
    : '<button class="mini-btn" data-runtime="active">恢复运行</button>';
  const busy = (drSessions.sessions || []).filter(agentSessionBusy);
  const inFlight = busy.length
    ? '有 ' + busy.length + ' 个会话仍在执行（' + busy.map(s => esc(s.role || s.id) + ':' + esc(s.running?.status || 'running')).join('、') + '）；暂停/接管只拦新消息，不会自动杀掉在途 Turn。'
    : '当前没有在途 Turn。';
  return {
    key: 'runtime', title: '任务运行 · ' + label,
    action,
    body: '<div class="ver-status">状态：<b>' + esc(label) + '</b>'
      + (t.runtime_note ? ' · ' + esc(t.runtime_note) : '')
      + (t.runtime_updated_at ? ' · ' + esc(ago(t.runtime_updated_at)) : '')
      + '<br>' + inFlight
      + '<br>暂停或人工接管后，Agent 不会接受新消息；恢复后才继续。</div>'
  };
}

