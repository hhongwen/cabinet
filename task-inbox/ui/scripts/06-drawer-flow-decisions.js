function drViewButton(label, view, section = '', record = '', primary = false){
  return '<button type="button" class="mini-btn' + (primary ? ' primary' : '') + '" data-dr-go="' + esc(view)
    + '" data-dr-section="' + esc(section) + '" data-dr-record="' + esc(record) + '">' + esc(label) + '</button>';
}

function projectForTask(t){
  if (!t) return null;
  return (store.projects || []).find(p =>
    (t.project_id && p.id === t.project_id) || (!t.project_id && p.name === t.project)) || null;
}

/* 5 步阶段条：让人一眼看到自己在主流程的哪一步。 */
function taskStage(t){
  if (t.archived_at) return 5;
  if (t.status === 'done' || drReviews.latest?.status === 'closed') return 5;
  if (t.live_state?.stage === 'verifying') return 2;
  if (['planning', 'developing'].includes(t.live_state?.stage)) return 3;
  if (['testing', 'reviewing'].includes(t.live_state?.stage)) return 4;
  if (t.delivery?.state === 'ready') return 5;
  if ((drEvidence.artifacts || []).some(a => a.kind === 'diff')
    || (drSessions.sessions || []).some(s => ['review', 'test'].includes(s.role))) return 4;
  if ((drSessions.sessions || []).some(s => ['plan', 'dev'].includes(s.role))) return 3;
  if (t.verification || t.verify_blocked || t.dev_ready === false) return 2;
  return 1;
}

function drStageBar(t){
  const steps = ['录入', '查证澄清', '规划开发', '测试审阅', '验收结案'];
  const cur = t.pending_plan && !t.delivery && !t.live_state && t.status !== 'done' ? 3 : taskStage(t);
  return '<div class="dr-stages" aria-label="任务阶段">'
    + steps.map((s, i) => '<span class="dr-stage' + (i + 1 === cur ? ' on' : '')
      + (i + 1 < cur ? ' done' : '') + '"' + (i + 1 === cur ? ' aria-current="step"' : '')
      + '><span class="dr-stage-num">' + (i + 1) + '. </span>' + esc(s) + '</span>').join('')
    + '</div>';
}

function drFlowQuestions(t){
  const questions = new Map();
  for (const gap of t.dev_gaps || []) {
    questions.set(gap, t.gap_options?.find(q => q.gap === gap)?.options || []);
  }
  if (t.verification_current && !t.verification?.user_decision && !t.delivery) {
    for (const { question, options } of t.verification?.findings?.questions || []) {
      if (question && (options?.length || !questions.has(question))) questions.set(question, options || []);
    }
  }
  return [...questions].slice(0, 20);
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
  const groups = drFlowQuestions(t).map(([question, options], index) => {
    const draft = drFlowAnswers.get(question);
    const choices = [...new Set(options.length ? options : ['按常规默认处理'])];
    const chip = (label, custom = false) => '<label class="flow-option"><input type="radio" name="flow-'
      + index + '" value="' + esc(custom ? '' : label) + '"'
      + (draft?.custom === custom && (custom || draft.value === label) ? ' checked' : '') + '>'
      + esc(label) + '</label>';
    return '<fieldset class="flow-questions" data-flow-question="' + esc(question) + '"><legend>'
      + esc(question) + '</legend><div class="flow-options">' + choices.map(label => chip(label)).join('')
      + chip('自定义…', true) + '</div><input class="flow-input flow-custom" aria-label="'
      + esc('自定义回答 ' + question) + '" value="' + esc(draft?.custom ? draft.value : '') + '"'
      + (draft?.custom ? '' : ' hidden') + '></fieldset>';
  }).join('');
  const thread = drMessages.filter(m => m.text).slice(-4).map(m => '<div class="dr-clarify-msg '
    + (m.role === 'user' ? 'me' : 'ai') + '"><span>' + (m.role === 'user' ? '你' : 'AI')
    + '</span>' + esc(String(m.text).slice(0, 240)) + '</div>').join('');
  const waiting = t.classify_state === 'pending' || ['pending', 'running'].includes(t.verification?.state);
  const actions = projectReady ? '<div class="flow-actions">'
    + '<button type="button" class="mini-btn primary" data-flow-dispatch="dev"'
    + (waiting || t.blocked ? ' disabled' : '') + '>确认并交办开发</button>'
    + '<button type="button" class="mini-btn" data-flow-dispatch="plan"'
    + (waiting || t.blocked ? ' disabled' : '') + '>先出方案</button>'
    + '<button type="button" class="mini-btn" data-flow-dispatch="fast"'
    + (t.blocked ? ' disabled' : '') + '>直通开发</button></div>'
    + '<details class="flow-adv"><summary>高级派工与模型覆盖</summary><div class="flow-options">'
    + '<button type="button" class="mini-btn" data-flow-blind-plan="1"'
    + (waiting || t.blocked ? ' disabled' : '') + '>双模型盲写</button>'
    + '<label class="chk"><input type="checkbox" id="drStrongSynth">'
    + '<span class="box" aria-hidden="true"></span><span class="chk-text">强模型交叉合成</span></label></div>'
    + '<div class="flow-options">' + drFlowModel('dev') + drFlowModel('plan') + '</div></details>'
    : '<div class="rel-act">' + (t.dev_ready === false
      ? '<button type="button" class="mini-btn" data-consensus-build="1">整理需求共识</button>' : '') + '</div>';
  return '<section class="dr-clarify-wrap"><h3>' + (groups ? '快捷澄清' : '交办') + '</h3>'
    + '<div class="dr-clarify">' + groups + actions
    + '<details' + (drFlowAi || drFlowNote ? ' open' : '') + '><summary>补充说明 / AI 改卡</summary>'
    + '<div class="dr-clarify"><input class="flow-input" id="drFlowNote" aria-label="补充说明" value="'
    + esc(drFlowNote) + '"><button type="button" class="mini-btn" data-flow-composer aria-expanded="'
    + drFlowAi + '">' + (drFlowAi ? '收起 AI 改卡' : '打开 AI 改卡') + '</button>'
    + (thread ? '<div class="dr-clarify-thread">' + thread + '</div>' : '') + '</div></details></div></section>';
}

function drFlowProgress(t){
  const live = t.live_state;
  if (!live) return '';
  const files = (live.files || []).map(file => '<li>' + esc(file) + '</li>').join('');
  return '<section class="dr-next flow-detail" aria-label="执行进度"><h3>' + esc(FLOW_STAGE[live.stage] || live.stage)
    + '</h3><p role="status">' + esc(live.text) + '</p>'
    + (files ? '<details><summary>已改 ' + live.files.length + ' 个文件</summary><ul class="ver-list">' + files + '</ul></details>' : '')
    + (live.stage === 'blocked' ? '' : '<div><button type="button" class="mini-btn" data-flow-action="stop">停止</button></div>')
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

  const verifyValue = test ? (hasExit ? (testOk ? '项目测试通过' : '测试未通过') : '测试结果待核对')
    : verification ? verifyLabel : '未记录验证';
  const verifyTone = test ? (hasExit ? (testOk ? 'ok' : 'bad') : 'warn')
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
  if (review) {
    if (review.parse_failed) { reviewValue = '审阅回执待核对'; reviewTone = 'bad'; }
    else if (review.verdict === 'pass') { reviewValue = '审阅通过'; reviewTone = 'ok'; }
    else if (mustFix.length) { reviewValue = mustFix.length + ' 项必改'; reviewTone = 'bad'; }
    else if (needDecision.length) { reviewValue = needDecision.length + ' 项待决定'; reviewTone = 'warn'; }
    else if (optional.length) { reviewValue = optional.length + ' 项建议'; reviewTone = 'warn'; }
    else { reviewValue = '要求修改'; reviewTone = 'warn'; }
  }
  const roundText = Number.isInteger(Number(sheet.rounds))
    ? '自动互搏 ' + Number(sheet.rounds) + '/' + Number(sheet.max_rounds ?? 2) + ' 轮' : '';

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

  const digest = drClipText(drDigestText(sheet.summary), 240);
  const rawSummary = String(sheet.summary || '').trim();
  const fullSummary = rawSummary && (rawSummary !== digest)
    ? '<details class="dr-outcome-full"><summary>完整交付摘要</summary><div class="doc-md">'
      + mdToHtml(rawSummary) + '</div></details>' : '';

  const entrances = [];
  if (files.length && files[0].file) {
    entrances.push('<button type="button" class="mini-btn" data-flow-file="'
      + esc(files[0].file) + '" title="打开第一个变更文件；全部文件见下方明细">查看首个变更</button>');
  }
  if ((drEvidence.artifacts || []).some(a => a.kind === 'diff' || a.kind === 'test')) {
    entrances.push(drViewButton('证据与记录', 'materials', 'artifacts'));
  }
  if (drReviews.latest || (drReviews.cases || []).length) {
    entrances.push(drViewButton('审阅记录', 'materials', 'review'));
  }
  return '<section class="dr-outcome" aria-label="成果摘要">'
    + '<h4>成果摘要</h4>'
    + (digest ? '<p class="dr-outcome-summary"><span class="dr-outcome-k">交付摘要</span> · '
      + esc(digest) + '</p>'
      : '<p class="dr-outcome-summary"><span class="dr-outcome-k">交付摘要</span> · 未记录</p>')
    + fullSummary
    + '<div class="dr-outcome-grid">'
    + drStat('改动数量',
      files.length ? files.length + ' 个文件' : '暂无文件',
      files.length ? '+' + additions + ' / −' + deletions : '未记录变更')
    + drStat('验证情况', verifyValue, verifyMeta, verifyTone)
    + drStat('审阅结论', reviewValue, roundText, reviewTone)
    + drStat('未解决问题', pendingValue, pendingMeta, pendingTone)
    + '</div>'
    + (entrances.length ? '<div class="dr-outcome-links"><span class="dr-outcome-k">成果入口</span>'
      + entrances.join('') + '</div>' : '')
    + '</section>';
}

function drDeliveryNext(sheet, { signed, active, testFailed, reviewItems, canResolveFindings, readyNote }){
  if (signed) {
    return '<section class="dr-next dr-priority is-done" aria-label="下一步"><div class="dr-priority-label">下一步</div>'
      + '<h4>已完成验收</h4><p>交付与验收标准已确认，无需继续处理。</p></section>';
  }
  if (sheet.state === 'ready' && active) {
    return '<section class="dr-next dr-priority" aria-label="下一步"><div class="dr-priority-label">下一步</div>'
      + '<h4>确认交付并签字</h4><p>' + esc(readyNote) + '</p>'
      + '<div class="dr-cta"><button type="button" class="mini-btn primary" data-flow-action="sign-off">'
      + '确认验收完成</button></div></section>';
  }
  if (testFailed && active) {
    return '<section class="dr-next dr-priority alert" aria-label="下一步"><div class="dr-priority-label">下一步 · 优先</div>'
      + '<h4>先修复未通过的测试</h4><p>测试没有通过，交付还不能签字；修复后会重新记录测试与审阅。</p>'
      + '<div class="dr-cta"><button type="button" class="mini-btn primary" data-flow-action="fix-test">'
      + '一键让开发修复测试</button></div></section>';
  }
  if (sheet.state === 'changes_requested' && active && canResolveFindings) {
    const fixable = reviewItems.length > 0;
    const detail = fixable
      ? '可勾选下方审阅意见退回开发，也可以知悉意见后直接验收。'
      : '核对下方交付信息后，决定退回修复或知悉验收。';
    return '<section class="dr-next dr-priority alert" aria-label="下一步"><div class="dr-priority-label">下一步 · 优先</div>'
      + '<h4>' + (fixable ? '处理审阅意见' : '核对验收事项') + '</h4><p>' + esc(detail) + '</p><div class="dr-cta">'
      + (fixable ? '<button type="button" class="mini-btn primary" data-flow-action="fix-review">'
        + '将选中项退回开发修复</button>' : '')
      + '<button type="button" class="mini-btn' + (fixable ? '' : ' primary') + '" data-flow-action="sign-off"'
      + ' data-flow-ack="' + esc(sheet.id) + '">知悉审阅意见并确认验收</button>'
      + '</div></section>';
  }
  return '';
}

function drFlowDelivery(t){
  const sheet = t.delivery;
  const files = Array.isArray(sheet.files) ? sheet.files : [];
  const fileButtons = files.map(({ file, additions, deletions }) => '<button type="button" class="mini-btn" data-flow-file="'
    + esc(file) + '">' + esc(file) + ' (+' + additions + '/−' + deletions + ')</button>').join('');
  const testFailed = sheet.state === 'test_failed';
  const review = sheet.review;
  const acceptance = (sheet.acceptance || []).map(item => '<li>' + esc(item.text) + '</li>').join('');
  const completed = t.status === 'done';
  const signed = completed && drReviews.cases.some(r => r.id === sheet.review_id && r.status === 'closed' && r.decision === 'approved');
  const active = !completed && !t.archived_at && !t.merged_into && t.runtime_state === 'active';
  const canResolveFindings = sheet.state === 'changes_requested' && active;
  const findings = (review?.items || []).map(item => {
    const kind = item.severity === 'blocker' ? '必改' : '可选';
    const text = esc([item.file, item.summary].filter(Boolean).join(' · '))
      + ' <small>(' + kind + ')</small>';
    return canResolveFindings
      ? '<label class="flow-check"><input type="checkbox" data-flow-issue="' + esc(item.id) + '"><span>' + text + '</span></label>'
      : '<div class="flow-check">' + text + '</div>';
  }).join('');
  const needDecision = (review?.need_decision || []).map(item => '<div class="flow-check"><b>'
    + esc(item.question) + '</b><small>' + esc((item.options || []).join(' / ')) + '</small></div>').join('');
  const pendingDecision = (drDecisions || []).find(d => d.status === 'pending'
    && (review?.need_decision || []).some(item => item.question === d.question));
  const roundText = Number.isInteger(Number(sheet.rounds))
    ? '自动互搏 ' + Number(sheet.rounds) + '/' + Number(sheet.max_rounds ?? 2) + ' 轮' : '';
  const testLabel = testFailed ? '测试未通过' : sheet.test?.exitCode === 0 ? '项目测试通过' : '';
  const test = testLabel ? '<div><h4>' + esc(testLabel) + '</h4>' + (sheet.test_log ? '<details'
    + (testFailed ? ' open' : '') + '><summary>测试日志</summary><pre class="flow-log">'
    + esc(sheet.test_log) + '</pre></details>' : '')
    + '</div>' : '';
  const reviewHtml = review ? '<div>'
    + (review.summary ? '<div class="doc-md">' + mdToHtml(review.summary) + '</div>' : '')
    + '<h4>' + (review.verdict === 'pass' && !review.parse_failed && !findings && !needDecision ? '只读审阅通过' : '审阅结论') + '</h4>' + findings
    + (needDecision ? '<div><h4>待决定</h4>' + needDecision
      + (pendingDecision ? '<div class="flow-actions">'
        + drViewButton('处理待决定', 'action', 'decisions', pendingDecision.id, true) + '</div>' : '')
      + '</div>' : '')
    + (roundText ? '<div class="hint">' + esc(roundText) + '</div>' : '')
    + (sheet.heterogeneous_warning ? '<div class="hint">' + esc(sheet.heterogeneous_warning) + '</div>' : '')
    + '</div>' : '';
  const readyBits = [];
  if (sheet.test) readyBits.push(sheet.test.exitCode === 0 ? '项目测试已通过' : '测试结果已记录');
  if (review?.verdict === 'pass' && !review.parse_failed) readyBits.push('审阅结论已就绪');
  const readyNote = readyBits.length ? readyBits.join('，') + '。核对验收标准后完成签收。'
    : '核对交付摘要和验收标准后完成签收。';
  const stateLabel = signed ? '已签字' : completed ? '任务已完成' : ({
    ready: '待签字', changes_requested: '有审阅意见', test_failed: '测试未通过', blocked: '待核对'
  }[sheet.state] || sheet.state || '');
  const stateTone = signed ? 'is-ok' : sheet.state === 'ready' ? 'is-warn'
    : ['test_failed', 'blocked'].includes(sheet.state) ? 'is-bad' : 'is-warn';
  return '<section class="dr-consensus flow-detail" aria-label="交付批阅单">'
    + '<div class="dr-delivery-head"><h3>' + (signed ? '交付已签字' : '交付批阅单') + '</h3>'
    + (stateLabel ? '<span class="dr-outcome-state ' + stateTone + '">' + esc(stateLabel) + '</span>' : '')
    + '</div>'
    + drDeliveryNext(sheet, { signed, active, testFailed,
      reviewItems: review?.items || [], canResolveFindings, readyNote })
    + drDeliverySummary(t, sheet)
    + (fileButtons ? '<div><h4>变更文件</h4><div class="flow-actions">' + fileButtons + '</div></div>' : '')
    + test + reviewHtml + (sheet.message ? '<div class="hint">' + esc(sheet.message) + '</div>' : '')
    + (acceptance ? '<div><h4>验收标准</h4><ul class="ver-list">' + acceptance + '</ul></div>' : '')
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

function drFlowPlan(session, t){
  const turn = session.last_turn;
  const syn = t?.plan_synthesis || null;
  const synActive = !!syn && (String(syn.lead_turn_id) === String(turn.id)
    || String(syn.synthesis_turn_id) === String(turn.id));
  const planTurnId = synActive ? syn.synthesis_turn_id : turn.id;
  const rawPr = t?.plan_review || null;
  const pr = rawPr && String(rawPr.plan_turn_id) === String(planTurnId) ? rawPr : null;
  const savedChoices = pr?.state === 'needs_decision' && drEvidence.context?.source === 'plan-review:' + pr.id;
  const review = savedChoices ? null : pr?.review || null;
  const ready = pr?.state === 'ready' && !pr.stale && Number(pr.context_version || 0) === Number(drEvidence.context?.version || 0);
  const route = drSessions.review_options?.[session.id];
  const blocked = t.open_decision_count > 0 || (rawPr && !ready);
  const stateText = pr ? ({
    ready: ready ? '方案已过审，待拍板' : '需求或共识已变化，请重新送审',
    changes_requested: '方案仍有必改项，待人工裁决',
    needs_decision: '方案有业务取舍待拍板',
    parse_failed: '审阅回执无法解析，待人工核对',
    blocked: '方案审阅受阻，待人工核对'
  }[pr.state] || pr.state) : '';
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

    + (pr.state === 'blocked' && pr.message ? '<div class="hint">' + esc(pr.message) + '</div>' : '')
    + (review?.summary ? '<div class="doc-md">' + mdToHtml(review.summary) + '</div>' : '')
    + (mustFix ? '<div><h4>必改项</h4><ul class="ver-list">' + mustFix + '</ul></div>' : '')
    + (need ? '<details class="flow-adv"><summary>审阅提出的问题 · ' + review.need_decision.length + '</summary>' + need + '</details>' : '')
    + (optional ? '<div><h4>可选建议</h4><ul class="ver-list">' + optional + '</ul></div>' : '')
    + (roundText ? '<div class="hint">' + esc(roundText)
      + (pr.heterogeneous_warning ? ' · ' + esc(pr.heterogeneous_warning) : '') + '</div>' : '')
    + '</div>' : '';
  const planText = synActive ? syn.synthesis_text : turn.result_text || turn.summary;
  const originals = synActive ? '<div class="flow-detail">'
    + '<details><summary>方案 A（主控原文）</summary><div class="doc-md">'
    + mdToHtml(String(syn.lead_text || '')) + '</div></details>'
    + '<details><summary>方案 B（异构对照原文）</summary><div class="doc-md">'
    + mdToHtml(String(syn.peer_text || '')) + '</div></details></div>' : '';
  const pending = Number(t.open_decision_count || 0);
  const missing = route && !route.primary.ok;
  const title = pending ? '还有 ' + pending + ' 项决定未处理' : savedChoices ? '已保存决定，待修订方案' : pr?.stale ? '共识已更新，请重新送审' : stateText
    || (rawPr ? '规划已更新，请重新送审' : '方案待采纳');
  const adopt = '<button type="button" class="mini-btn' + (ready ? ' primary' : '')
    + '" data-flow-plan="' + esc(planTurnId) + '">' + (ready ? '拍板并开始开发' : '直接拍板并开发') + '</button>';
  const submit = '<button type="button" class="mini-btn' + (pending ? '' : ' primary')
    + '" data-flow-review-plan="' + esc(planTurnId) + '"' + (missing ? ' disabled' : '') + '>'
    + (savedChoices ? '修订并复核' : retryReview || rawPr ? '重新送审' : '送方案审阅') + '</button>';
  const next = pending ? '先确认业务口径，处理完再复核方案。'
    : ready ? '核对方案和开发模型后，由你确认开工。'
    : missing ? route.primary.error
    : '先检查方案和待定口径。审阅结束后仍需你确认开发。';
  return '<section class="dr-next flow-detail" aria-label="方案与下一步">'
    + '<div class="dr-priority"><h4>' + esc(title) + '</h4><p>' + esc(next) + '</p>'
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
    + reviewHtml
    + '<details class="flow-adv"><summary>' + (synActive ? '双模型盲写合成方案' : '方案全文')
    + '</summary><div class="doc-md">' + mdToHtml(planText || '') + '</div>'
    + (synActive && syn.heterogeneous_warning ? '<div class="hint">' + esc(syn.heterogeneous_warning) + '</div>' : '')
    + originals + '</details>'
    + (!blocked && !ready && !t.verify_blocked ? '<details class="flow-adv"><summary>跳过审阅，直接开发</summary>'
      + '<div class="flow-options">' + drFlowModel('dev') + adopt + '</div></details>' : '')
    + '</section>';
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
      const strongReview = !!btn.closest('section')?.querySelector('#drStrongReview')?.checked;
      const defaultReviewEffort = !!btn.closest('section')?.querySelector('#drDefaultReviewEffort')?.checked;
      await api('POST', base + '/review-plan', { planTurnId: reviewPlanTurnId, strongReview, defaultReviewEffort });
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
      } else {
        await api('POST', base + '/dispatch', {
          role, fastTrack, answers, ...(planTurnId ? { planTurnId } : { note: drFlowNote }),
          ...(drFlowModels[role] ? { model: drFlowModels[role] } : {})
        });
      }
    } else if (action === 'fix-test' || action === 'fix-review') {
      const reviewItems = [...$('#drOverview').querySelectorAll('[data-flow-issue]:checked')].map(item => item.dataset.flowIssue);
      if (action === 'fix-review' && !reviewItems.length) throw new Error('请先勾选要退回的审阅意见');
      await api('POST', base + '/rework', { includeTestFailure: action === 'fix-test', reviewItems });
    } else {
      if (action === 'sign-off' && !await confirmCompletion(id)) return;
      await api('POST', base + '/' + action, btn.dataset.flowAck ? { acknowledgedDeliveryId: btn.dataset.flowAck } : undefined);
    }
    if (id === drTaskId) await drLoad();
    if (action === 'sign-off') await syncAfterDecision();
    else await refresh();
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    drBusy = false;
  }
}

/* 需求共识：把「整理后的需求」和「当前共识」在概览里合成一块看。 */
function drConsensusBlock(t){
  const ctx = drEvidence.context;
  const text = String(ctx?.body || t.brief || '').trim();
  const excerpt = text
    ? esc(text.length > 320 ? text.slice(0, 320) + '…' : text)
    : '';
  const accept = extractAcceptanceItems(text);
  const rules = ctx?.structured?.plan_rules || [];
  return '<section class="dr-consensus"><h3>需求共识'
    + (ctx ? ' · v' + ctx.version : '') + '</h3>'
    + (text ? '<div class="dr-consensus-body">' + excerpt.replace(/\n/g, '<br>') + '</div>'
      : '<div class="hint">交办时会保存需求共识。</div>')
    + (accept.length ? '<div class="dr-accept-h">验收标准</div><ul class="ver-list">'
      + accept.slice(0, 6).map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '')
    + (rules.length ? '<details><summary>已确认口径 · ' + rules.length + ' 项</summary><ul class="ver-list">'
      + rules.map(r => '<li>' + esc(r.question) + '<br><strong>' + esc(r.answer) + '</strong></li>').join('') + '</ul></details>' : '')
    + '<div class="rel-act">' + drViewButton('查看完整需求', 'materials', 'brief')
    + drViewButton('编辑共识', 'materials', 'context')
    + ((t.merged_into || t.archived_at || t.status === 'done') ? ''
      : '<button type="button" class="mini-btn" data-consensus-build="1">AI 重新整理</button>')
    + '</div></section>';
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
  const options = [...host.querySelectorAll('#drStrongSynth, #drStrongReview, #drDefaultReviewEffort')];
  for (let i = selList.length - 1; i >= 0; i--) {
    if (host.contains(selList[i].wrap)) selList.splice(i, 1);
  }
  host.innerHTML = html;
  host.querySelectorAll('details > summary').forEach(node => {
    if (expanded.includes(node.textContent)) node.parentElement.open = true;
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
  if (host.querySelector('.sel-native')) {
    buildSels(host);
    selSync();
  }
  if (label) [...host.querySelectorAll('button')].find(btn => buttonLabel(btn) === label)?.focus({ preventScroll:true });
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
    && plan && String(effectivePlanTurn) !== String(adopted) && !busy && !t.delivery;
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
    return `<details class="dr-consensus">
      <summary>AI 协作报告</summary>
      <div class="hint">共 ${drCollabNum(total)} 轮 · Token 采集 ${coverage(collab.measured_count)} 轮 · 计时 ${coverage(collab.timed_count)} 轮 · 已标记返工 ${drCollabNum(collab.rework_count)} 轮</div>
      <div class="hint">实际运行 ${drCollabMs(collab.elapsed_ms)} · 累计用时 ${drCollabMs(collab.cumulative_ms)} · 同时运行 ${drCollabMs(collab.parallel_ms)}</div>
      <div class="hint">汇总用量（仅已采集轮次）：${drCollabUsage(collab.totals)}</div>
      ${rows}
      <div class="hint">说明：输入 Token 含缓存；费用由适配器上报，不等于账单，币种未上报，不做换算；仅全部轮次均上报费用时才汇总。</div>
    </details>`;
  };
  const overview = content => drSetOverview(drStageBar(t) + content + drCollaborationReport(drSessions.collaboration));
  const flowBusy = busy && ['dev', 'plan', 'review'].includes(busy.role);
  if ((t.live_state && t.live_state.stage !== 'blocked') || flowBusy) {
    const progress = t.live_state || { stage: busy.role === 'dev' ? 'developing' : busy.role === 'plan' ? 'planning' : 'reviewing',
      text: '执行中', files: [] };
    overview(drFlowProgress({ live_state: progress }));
    return;
  }
  if ((t.status === 'done' || t.runtime_state === 'active') && !t.archived_at && !t.merged_into && ['ready', 'changes_requested', 'test_failed'].includes(t.delivery?.state)) {
    overview(drFlowDelivery(t) + drFlowProgress(t));
    return;
  }
  if (canAdopt) { overview(drFlowPlan(plan, t) + drConsensusBlock(t)); return; }
  if (t.runtime_state === 'active' && ['pending', 'running'].includes(t.verification?.state)) {
    overview(drFlowProgress({ live_state: { stage: 'verifying', text: '正在读取仓库快照', files: [] } })
      + (projectForTask(t)?.dirs?.length && !t.blocked
        ? '<div><button type="button" class="mini-btn" data-flow-dispatch="fast">直通开发</button></div>' : ''));
    return;
  }
  const dec = t.status === 'done' ? null : drDecisions.find(d => d.status === 'pending')
    || drDecisions.find(d => ['needs_evidence', 'deferred'].includes(d.status)
      || ['failed', 'unknown'].includes(d.handoff?.status));
  const review = t.status === 'done' ? null : drReviews.cases?.find(r => ['waiting_decision', 'blocked', 'paused'].includes(r.status));
  const stalled = sessions.find(s => ['unknown', 'unavailable'].includes(s.status) || s.last_turn?.status === 'failed');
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
    detail = '可在资料与验收中查看处理记录。';
  } else if (['paused', 'taken_over'].includes(t.runtime_state)) {
    status = t.runtime_state === 'paused' ? '任务已暂停' : '人工接管中';
    detail = detail || (busy ? sessionLabel(busy) + '仍在执行' : '恢复后可以继续派工。');
    action = '<button type="button" class="mini-btn primary" id="drResume">恢复运行</button>';
    attention = true;
  } else if (dec) {
    status = dec.status === 'resolved' ? '续办待核对' : DECISION_LABEL[dec.status];
    detail = dec.question;
    action = drViewButton('查看决定', 'action', 'decisions', dec.id, true);
    attention = true;
  } else if (review) {
    const next = reviewStep(review);
    status = next.status;
    detail = next.reason || review.acceptance;
    action = next.action === 'test' ? reviewTestButton(true)
      : drViewButton(next.action === 'approve' ? '查看并确认' : '查看审理', 'action', 'review', review.id, true);
    attention = true;
  } else if (!t.merged_into && !t.archived_at && t.status === 'todo'
    && !sessions.some(s => s.role === 'dev')
    && projectForTask(t) && (projectForTask(t).dirs || []).length
    && !projectForTask(t).verify_enabled) {
    // 老项目默认没开查证。这里给一键入口，而不是把人赶去项目设置。
    status = '可以开启只读查证';
    detail = '项目已配源目录，但还没授权只读查证。开启后会先查仓库再定方案。';
    action = '<button type="button" class="mini-btn primary" id="drVerifyEnable">开启本项目只读查证并查库</button>';
  } else if (t.verify_blocked) {
    status = '待确认查证结果';
    action = drViewButton('查看待确认项', 'materials', 'verify', '', true);
    attention = true;
  } else if (t.dev_ready === false) {
    status = '待澄清';
    detail = t.dev_gaps?.[0] || '核对需求后再开工。';
    action = '<button type="button" class="mini-btn primary" id="drReady">确认可以开工</button>';
    attention = true;
  } else if (['pending', 'running'].includes(t.verification?.state)) {
    status = '需求查证中';
    action = drViewButton('查看查证', 'materials', 'verify');
  } else if (stalled || busy) {
    const session = stalled || busy;
    status = sessionLabel(session) + ' · ' + agentStatusText(session);
    detail = session.last_turn?.error || '';
    action = drViewButton(stalled ? '核对会话' : '查看会话', 'agents', '', session.id, !!stalled)
      + (stalled ? drViewButton('运行与接管', 'more', 'runtime') : '');
    attention = !!stalled;
  } else if (drReviews.latest?.status === 'closed') {
    status = '审理已结案';
  } else if (!t.merged_into && !t.archived_at && t.status !== 'done') {
    // 正常推进态不能留白：任何时刻打开卡片都要有一个「下一步」。
    const diff = (drEvidence.artifacts || []).find(a => a.kind === 'diff' && a.check_state === 'checked');
    const hasDev = sessions.some(s => s.role === 'dev');
    const planDone = sessions.some(s => s.role === 'plan' && s.last_turn?.status === 'completed');
    if (diff) {
      status = '有新的变更，待测试 / 送审';
      detail = '先跑项目测试，再发起验收或查看审阅。';
      action = reviewTestButton(true) + drViewButton('查看审阅', 'materials', 'review');
    } else if (planDone && !hasDev) {
      status = '规划完成，开始开发';
      detail = '规划会话已给出方案，可以按角色默认模型开始实现。';
      action = '<button type="button" class="mini-btn primary" id="drStartDev">开始开发</button>'
        + drViewButton('查看规划会话', 'agents');
    } else if (!projectForTask(t)?.dirs?.length) {
      status = t.status === 'doing' ? '继续推进' : '可以开工';
      detail = t.status === 'doing'
        ? '按当前共识继续；需要外部 Agent 就启动一个会话。'
        : '需求已就绪。可以直接启动开发，或先让规划角色出方案。';
      action = '<button type="button" class="mini-btn primary" id="drStartDev">开始开发</button>'
        + '<button type="button" class="mini-btn" id="drStartPlan">先做规划</button>'
        + (t.status === 'doing' ? drViewButton('查看会话', 'agents') : '');
    }
  }
  const progress = timelineSection(3);
  // 先把「现在要做什么」放在最上面，执行进度、交付单和共识都排在它后面。
  overview('<section class="dr-next' + (attention ? ' attention' : '') + '">'
    + '<div class="dr-next-label">' + (attention ? '需要处理' : '当前状态') + '</div><h3>' + esc(status) + '</h3>'
    + (detail ? '<p>' + esc(detail) + '</p>' : '')
    + (action ? '<div class="dr-cta">' + action + '</div>' : '') + '</section>'
    + drFlowProgress(t) + (t.delivery ? drFlowDelivery(t) : '')
    + drClarifyBlock(t)
    + drConsensusBlock(t)
    + (progress ? '<h3>最近进展</h3>' + progress.body : '')
    + '<div class="dr-cta">' + drViewButton('查看需求', 'materials', 'raw') + '</div>');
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
function decisionsSection(t){
  const selectedId = drTarget?.section === 'decisions' && drTarget.record;
  const review = t.plan_review;
  const pending = drDecisions.filter(d => ['pending','needs_evidence','deferred'].includes(d.status));
  const batch = review?.state === 'needs_decision' && !review.stale && t.runtime_state === 'active'
    && !t.archived_at && !t.merged_into && t.status !== 'done'
    && pending.length > 0 && pending.length === t.open_decision_count
    && pending.every(d => d.status === 'pending' && d.evidence?.plan_review_artifact_id === review.id)
    && (!selectedId || pending.some(d => d.id === selectedId));
  const decisions = batch ? pending : selectedId ? drDecisions.filter(d => d.id === selectedId) : drDecisions.slice(0, 20);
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
          + '<input type="radio" name="dec-' + esc(d.id) + '" value="' + esc(o.id) + '"'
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
      + '<div class="dec-list dec-batch">' + rows + '</div><button class="mini-btn primary" data-plan-choices="'
      + esc(review.id) + '">确认并写入共识</button>'
      + (t.autopilot === false ? '' : '<button class="mini-btn" data-plan-save-only>只保存，稍后复核</button>')};
  return { key: 'decisions', title: selectedId ? '决定与续办' : '决策记录 ' + drDecisions.length,
    body: '<div class="dec-list">' + rows + '</div>' };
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
  const canRun = project?.test_command && diff?.meta?.after_worktree;
  const primaryClass = primary ? ' primary' : '';
  return (canRun ? '<button type="button" class="mini-btn' + primaryClass
    + '" data-run-tests="' + esc(diff.id) + '" title="' + esc(project.test_command) + '">运行项目测试</button>' : '')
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

