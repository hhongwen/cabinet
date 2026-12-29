/* ---------------- 关系弹窗：合并 / 拆分 / 依赖 / 层级 ---------------- */
function relDialog({ title, hint, submitLabel, bodyHTML, onSubmit, wide }){
  closeRel(); closePicker();
  const opener = document.activeElement, wrap = document.createElement('dialog');
  wrap.className = 'rel-dlg' + (wide ? ' rel-dlg--wide' : '');
  wrap.setAttribute('aria-label', title);
  wrap.innerHTML = `<form class="dlg"><h2>${esc(title)}</h2><div class="dlg-content">${hint ? `<div class="hint">${esc(hint)}</div>` : ''}${bodyHTML}</div><div class="dlg-foot rel-act"><button type="button" data-cancel="1" autofocus>取消</button><button type="submit" class="primary" data-ok="1">${esc(submitLabel)}</button></div></form>`;
  document.body.appendChild(wrap);
  relEl = wrap;
  const ok = wrap.querySelector('[data-ok]'), cancel = wrap.querySelector('[data-cancel]'), form = wrap.querySelector('form');
  cancel.addEventListener('click', () => closeRel());
  wrap.addEventListener('close', () => {
    if (relEl === wrap) closeRel();
    (opener?.isConnected ? opener : $('#drawer.on #drClose'))?.focus({ preventScroll: true });
  });
  wrap.addEventListener('cancel', e => { if (ok.disabled) e.preventDefault(); });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (ok.disabled) return;
    dialogError(form); cancel.disabled = ok.disabled = true;
    const old = ok.textContent; ok.textContent = '提交中…';
    try { await onSubmit(); if (relEl === wrap) closeRel(); }
    catch (err) { dialogError(form, '提交失败：' + err.message); cancel.disabled = ok.disabled = false; ok.textContent = old; }
  });
  wrap.showModal();
  return wrap;
}

function relPickDialog({ pool, single = false, ...options }){
  const inputAttrs = single ? 'type="radio" name="parentpick"' : 'type="checkbox"';
  const rows = pool.map(t => `<label class="rel-pick"><input ${inputAttrs} value="${esc(t.id)}"><span class="box" aria-hidden="true"></span><span class="pick-name">${esc(t.title)}</span><span class="sub">${esc(t.project || '')}</span></label>`).join('');
  const dlg = relDialog({
    ...options,
    bodyHTML: `<div class="field"><label for="rel-filter">按标题或项目名筛选</label><input type="text" id="rel-filter" autocomplete="off"></div><div class="rel-picks">${rows}</div><div class="rel-empty" role="status" hidden>没有匹配的任务</div>`
  });
  const filter = dlg.querySelector('#rel-filter'), list = dlg.querySelector('.rel-picks'), empty = dlg.querySelector('[role=status]');
  filter.addEventListener('input', () => {
    const q = filter.value.trim().toLowerCase();
    let hasMatch = false;
    pool.forEach((task, i) => {
      const m = task.title.toLowerCase().includes(q) || (task.project || '').toLowerCase().includes(q);
      list.children[i].hidden = !m; hasMatch ||= m;
    });
    list.scrollTop = 0; empty.hidden = hasMatch;
  });
  filter.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) e.preventDefault(); });
}

async function drStartMerge(t){
  if (!t) return;
  const pool = (store.tasks || []).filter(x => x.id !== t.id && !x.merged_into && !x.archived_at);
  if (!pool.length) { toast('没有可以合并的卡'); return; }
  relPickDialog({
    pool, title: '合并成一张新卡', hint: `勾选要和「${t.title}」合并的卡（至少 1 张）。会新建一张卡，原卡全部保留并标为只读。`, submitLabel: '合并',
    onSubmit: async () => {
      const picked = [...relEl.querySelectorAll('input[type=checkbox]:checked')].map(el => el.value);
      if (!picked.length) throw new Error('至少要选一张');
      const r = await api('POST', '/api/tasks/merge', { targetIds: [t.id, ...picked] });
      await refresh(); drClose(); toast(`已合并成「${r.task?.title || '新卡'}」`);
    }
  });
}

async function drStartSplit(t){
  if (!t) return;
  relDialog({
    title: '拆成几条', hint: '一行一条。原卡会标成「已完成」，备注里记下拆出了哪几条。', submitLabel: '拆分',
    bodyHTML: '<textarea class="rel-split" rows="6" placeholder="第一件事&#10;第二件事&#10;第三件事"></textarea>',
    onSubmit: async () => {
      const parts = relEl.querySelector('.rel-split').value.split('\n').map(s => s.trim()).filter(Boolean);
      if (parts.length < 2) throw new Error('至少写两条（一行一条）');
      const r = await api('POST', '/api/tasks/' + enc(t.id) + '/split', { parts: parts.map(title => ({ title })) });
      await refresh(); drClose(); toast(`已拆成 ${r.children?.length || parts.length} 条`);
    }
  });
}

async function drUnmerge(t){
  if (!t || !await askConfirm('撤销这次合并？', '原始卡片恢复可编辑，合并产生的卡片会归档留存。', '撤销合并')) return;
  try {
    const r = await api('POST', '/api/tasks/' + enc(t.id) + '/unmerge');
    await refresh(); drClose(); toast(`已撤销合并，${r.restored?.length || 0} 张原始卡恢复可编辑`);
  } catch (e) { toast('撤销失败：' + e.message); }
}

async function blockedText(t){
  try {
    const waiting = (await api('GET', '/api/tasks/' + enc(t.id) + '/blocked')).waiting || [];
    const names = waiting.map(x => `「${x.title}」`).slice(0, 3).join('、');
    return `还等${waiting.length > 3 ? ` 等 ${waiting.length} 条` : ''}：${names || '前置任务'}`;
  } catch { return `还等 ${t.waiting_count || 0} 条前置没做完`; }
}

const blockedPicker = (taskId, anchor) => openFloatList(anchor, '/api/tasks/' + enc(taskId) + '/blocked', data => {
  const w = data.waiting || [];
  return w.length ? `<div class="link-cap">还等 ${w.length} 条</div>` + w.map(x =>
    `<div class="sel-opt" role="option" tabindex="0" data-goto="${esc(x.id)}"><span>${esc(x.title)}</span><span class="sub">${esc(STATUS_LABEL[x.status] || x.status || '')}</span></div>`).join('')
    : '<div class="sel-empty">前置都做完了，可以开工</div>';
});

async function drAddDep(t){
  if (!t) return;
  const already = new Set((drLinks.asFrom || []).filter(l => l.kind === 'depends_on').map(l => l.to_id));
  const pool = (store.tasks || []).filter(x => x.id !== t.id && !x.merged_into && !x.archived_at && x.status !== 'done' && !already.has(x.id));
  if (!pool.length) { toast('没有可以当前置的卡'); return; }
  relPickDialog({
    pool, title: '加前置', hint: '勾选「必须先把它们做完」的卡。它们没完成时，这张拖不进「进行中」。', submitLabel: '加上',
    onSubmit: async () => {
      const picked = [...relEl.querySelectorAll('input[type=checkbox]:checked')].map(el => el.value);
      if (!picked.length) throw new Error('至少要选一张');
      for (const onTaskId of picked) await api('POST', '/api/tasks/' + enc(t.id) + '/depends', { onTaskId });
      await drLoad(); await refresh(); toast(`加了 ${picked.length} 条前置`);
    }
  });
}

async function drSetParent(t){
  if (!t) return;
  const ban = new Set([t.id]), stack = [t.id];
  while (stack.length) {
    const cur = stack.pop();
    for (const x of (store.tasks || [])) if (x.parent_id === cur && !ban.has(x.id)) { ban.add(x.id); stack.push(x.id); }
  }
  const pool = (store.tasks || []).filter(x => !ban.has(x.id) && !x.merged_into && !x.archived_at && !x.parent_id);
  if (!pool.length) { toast('没有可以当父卡的卡'); return; }
  relPickDialog({
    pool, single: true, title: '挂到父卡下', hint: '选一张卡当上级。层级最多 5 层，超过就该拆项目。挂上之后这张的状态由兄弟项一起决定。', submitLabel: '挂上',
    onSubmit: async () => {
      const picked = relEl.querySelector('input[name=parentpick]:checked');
      if (!picked) throw new Error('选一张父卡');
      await api('POST', '/api/tasks/' + enc(t.id) + '/parent', { parentId: picked.value });
      await drLoad(); await refresh(); toast('已挂到父卡下');
    }
  });
}

async function drRegisterTestEvidence(button){
  const id = drTaskId, fromOverview = !!button.closest('#drOverview');
  const diff = drEvidence.artifacts.find(a => a.kind === 'diff' && a.check_state === 'checked');
  if (!diff) { toast('请先保留已核验的 Diff'); return; }
  const form = await askFields({
    title: '登记真实测试结果', hint: '填写实际执行结果。测试证据将绑定 Diff ' + diff.sha256.slice(0, 10) + '。',
    fields: [
      { name: 'command', label: '测试命令', placeholder: 'npm test / pytest tests/xxx.py', required: true },
      { name: 'exitCode', label: '真实退出码（0 表示通过）', type: 'number', min: 0, max: 255, required: true },
      { name: 'log', label: '测试日志（可粘贴，可留空）', type: 'textarea', rows: 5 }
    ]
  });
  if (!form) return;
  const command = form.command.trim();
  if (!command) { toast('测试命令不能为空'); return; }
  button.disabled = true;
  try {
    const r = await api('POST', '/api/tasks/' + enc(id) + '/test-evidence', { command, exitCode: form.exitCode, log: form.log, diffArtifactId: diff.id });
    toast('已登记测试结果：exit ' + r.artifact.meta.exitCode);
    if (drTaskId === id) {
      await drLoad();
      (fromOverview ? $('#drOverview .dr-next .primary') : $('#drSections .sect[data-k="review"] .primary'))?.focus({ preventScroll: true });
    }
    await refresh();
  } catch (err) { toast('登记失败：' + err.message); }
  finally { button.disabled = false; }
}

async function drRunProjectTest(button){
  const id = drTaskId, label = button.textContent;
  button.disabled = true; button.textContent = '测试运行中…';
  try {
    const { artifact } = await api('POST', '/api/tasks/' + enc(id) + '/run-tests', { diffArtifactId: button.dataset.runTests });
    toast(artifact.check_note || (artifact.meta.exitCode === 0 ? '项目测试通过' : '项目测试失败，退出码 ' + artifact.meta.exitCode));
    if (drTaskId === id) await drLoad();
  } catch (err) { toast('测试未完成：' + err.message); }
  finally { button.disabled = false; button.textContent = label; }
}

/* ---------------- 抽屉事件委托 ---------------- */
$('#drClose')?.addEventListener('click', drClose);
$('#drUnmerge')?.addEventListener('click', () => drUnmerge(drTask));
$('#drOverview').addEventListener('change', e => {
  const input = e.target;
  if (input.dataset.flowModel) drFlowModels[input.dataset.flowModel] = input.value;
  if (input.type !== 'radio') return;
  const group = input.closest('[data-flow-question]');
  if (!group) return;
  const custom = group.querySelector('.flow-custom');
  custom.hidden = !!input.value;
  drFlowAnswers.set(group.dataset.flowQuestion, { value: input.value || custom.value, custom: !input.value });
  if (!custom.hidden) custom.focus();
});
$('#drOverview').addEventListener('input', e => {
  const input = e.target;
  if (input.id === 'drRecoveryRepos') { if ($('#drRecoveryPreview')) $('#drRecoveryPreview').innerHTML = ''; }
  if (input.id === 'drReworkNote') drCheckAcceptanceNote(input);
  if (input.id === 'drFlowNote') { drFlowNote = input.value; if (drTaskId) drFlowNote ? drFlowNotes.set(drTaskId, drFlowNote) : drFlowNotes.delete(drTaskId); }
  if (input.classList.contains('flow-custom')) drFlowAnswers.set(input.closest('[data-flow-question]').dataset.flowQuestion, { value: input.value, custom: true });
});

$('#drawer').addEventListener('click', async e => {
  const btn = e.target.closest('button');
  if (!btn || !drTask) return;
  if (btn.dataset.uatCommit) {
    const id = drTaskId, sheet = drTask.delivery;
    const form = await askFields({ title: '登记 UAT 结果', hint: '手动记录验收环境验证结果，关联提交 ' + btn.dataset.uatCommit.slice(0, 10),
      fields: [{ name: 'result', type: 'select', label: '验证结论', required: true, options: [{ id: 'passed', label: '通过' }, { id: 'failed', label: '未通过' }] }, { name: 'note', type: 'textarea', label: '环境及验证记录', required: true }] });
    if (!form || id !== drTaskId) return;
    try { await api('POST', '/api/tasks/' + enc(id) + '/uat', { ...form, commit: btn.dataset.uatCommit, deliveryId: sheet.id }); await drLoad(); }
    catch (err) { toast(err.message); }
  } else if (btn.dataset.reviewSettings) {
    await openSettings();
    if (!$('#cfg').open) return;
    showCfgTab($('#cfg-tab-roles'));
    const extraToggle = $('#cfgRoleShowExtra');
    if (extraToggle && !extraToggle.checked) { extraToggle.checked = true; if (typeof syncRoleExtraVisibility === 'function') syncRoleExtraVisibility(); }
    const role = btn.dataset.reviewSettings;
    if (role === 'design_review_strong') $('#roleDefaults .cfg-role-more').open = true;
    const row = $('#roleDefaults [data-role="' + role + '"]');
    row?.scrollIntoView({ block: 'center' }); row?.querySelector('button, input')?.focus({ preventScroll: true });
  } else if (btn.hasAttribute('data-agent-reload')) await drReloadSessions();
  else if (btn.hasAttribute('data-review-reload')) await drReloadReviews();
  else if (btn.dataset.docOpen) drDocOpen(btn.dataset.docOpen === 'raw' ? 'raw' : 'brief');
  else if (btn.dataset.drGo) drShow(btn.dataset.drGo, btn.dataset.drSection, btn.dataset.drRecord);
  else if (btn.hasAttribute('data-flow-apply-rec')) {
    let filled = 0;
    for (const g of $('#drOverview').querySelectorAll('[data-flow-question][data-flow-rec]')) {
      if (g.dataset.flowQuestion && g.dataset.flowRec) { drFlowAnswers.set(g.dataset.flowQuestion, { custom: false, value: g.dataset.flowRec }); filled++; }
    }
    if (filled && drTask) drRenderOverview(drTask);
    if (filled) toast(`已填入 ${filled} 项推荐选项，请核对后继续`);
  } else if (btn.hasAttribute('data-flow-composer')) {
    drFlowAi = !drFlowAi; btn.setAttribute('aria-expanded', String(drFlowAi)); btn.textContent = drFlowAi ? '收起 AI 改卡' : '打开 AI 改卡';
    drSyncTabs(); if (drFlowAi) $('#drInput').focus();
  } else if (btn.dataset.flowDispatch || btn.hasAttribute('data-flow-file') || btn.dataset.flowPlan || btn.dataset.flowReviewPlan || btn.hasAttribute('data-flow-blind-plan') || btn.dataset.flowAction || btn.id === 'drAutopilotToggle') {
    await drFlowAction(btn);
  } else if (btn.hasAttribute('data-test-evidence')) await drRegisterTestEvidence(btn);
  else if (btn.dataset.runTests) await drRunProjectTest(btn);
  else if (btn.dataset.acceptanceRejectUnchecked || btn.dataset.acceptanceReject) {
    const noteEl = $('#drOverview').querySelector('#drReworkNote');
    if (!noteEl) return;
    const items = btn.dataset.acceptanceReject ? [btn.dataset.acceptanceReject]
      : [...$('#drOverview').querySelectorAll('.dr-ac-row')].filter(r => r.querySelector('[data-acceptance-mode]')?.getAttribute('aria-checked') !== 'true')
        .map(r => r.querySelector('[data-acceptance-reject]')?.dataset.acceptanceReject).filter(Boolean);
    if (!items.length) return;
    const cur = noteEl.value.trim(), suffix = btn.dataset.acceptanceReject ? ' — ' : ' — 请补齐实现或验证证据';
    const lines = items.filter(t => !cur.includes('验收不符合：' + t)).map(t => '验收不符合：' + t + suffix);
    if (lines.length) noteEl.value = cur ? cur + '\n' + lines.join('\n') : lines.join('\n');
    drCheckAcceptanceNote(noteEl); noteEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); noteEl.focus();
    if (btn.dataset.acceptanceReject) try { noteEl.setSelectionRange(noteEl.value.length, noteEl.value.length); } catch {}
    toast(btn.dataset.acceptanceReject ? '已带入不符合项，补充具体现象后点「退回开发修复」' : `已带入 ${items.length} 条未勾选验收项，确认说明后点「退回开发修复」`);
  } else if (btn.dataset.bindProof || btn.dataset.waiveItem) {
    const sheet = drTask.delivery, itemId = btn.dataset.bindProof || btn.dataset.waiveItem, waive = !!btn.dataset.waiveItem;
    const item = sheet?.acceptance?.find(i => i.id === itemId);
    if (!item || !sheet.review_id) return;
    if (!waive && !sheet.proof_options?.length) { toast('没有可绑定的本版证据，请先运行项目测试或登记测试结果'); return; }
    const form = await askFields({
      title: waive ? '记录验收豁免' : '绑定本版证据', hint: item.text + (waive ? '。豁免将保留原因，不计入已验证。' : '。请确认所选证据确实覆盖这一项。'),
      fields: [...(waive ? [] : [{ name: 'artifactId', type: 'select', label: '测试记录或截图', options: sheet.proof_options, required: true }]), { name: 'note', type: 'textarea', label: waive ? '豁免原因' : '验证说明（可选）', required: waive }],
      okText: waive ? '确认豁免' : '绑定证据'
    });
    if (!form || drTask?.delivery?.id !== sheet.id) return;
    try { await api('POST', '/api/reviews/' + enc(sheet.review_id) + '/acceptance', { ...form, itemId, deliveryId: sheet.id, mode: waive ? 'waived' : 'evidence' }); await drLoad(); await syncAfterDecision(); }
    catch (err) { toast(err.message); }
  } else if (btn.dataset.acceptanceMode) {
    const artifactId = btn.closest('li')?.querySelector('[data-acceptance-evidence]')?.value;
    if (btn.dataset.acceptanceMode === 'evidence' && !artifactId) { toast('请先选择证据'); return; }
    btn.disabled = true;
    try { await api('POST', '/api/reviews/' + enc(btn.dataset.reviewId) + '/acceptance', { deliveryId: drTask.delivery?.id, itemId: btn.dataset.acceptanceItem, mode: btn.dataset.acceptanceMode, artifactId }); await drLoad(); await syncAfterDecision(); }
    catch (err) { toast('验收项未更新：' + err.message); btn.disabled = false; }
  } else if (btn.hasAttribute('data-waive-review')) await drQuick({ status: 'done' });
  else if (btn.id === 'drReady' || btn.hasAttribute('data-direct-ready')) drConfirmReady(drTask);
  else if (btn.id === 'drVerifyEnable') {
    await withBtn(btn, '开启中…', async () => {
      const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/verify', { enableProject: true, force: true });
      if (r.verification) watchVerify(drTaskId);
      await drLoad(); await refresh();
      toast(r.queued ? '已开启项目只读查证并开始查库' : (r.reason || '查证已提交'));
    }, '开启失败：');
  } else if (btn.id === 'drStartDev') drStartAgent(drTask, 'dev');
  else if (btn.id === 'drStartPlan') drStartAgent(drTask, 'plan');
  else if (btn.hasAttribute('data-consensus-build')) {
    const old = btn.textContent;
    await withBtn(btn, '整理中…', async () => {
      const r = await api('POST', '/api/tasks/' + enc(drTaskId) + '/consensus', {});
      if (drTaskId) { drEvidence.context = r.context; drEvidence.versions = [r.context, ...(drEvidence.versions || [])]; }
      await drLoad(); await refresh(); toast('需求共识已整理，可以开工');
      btn.textContent = old; btn.disabled = false;
    }, '整理失败：');
  } else if (btn.id === 'drUnarchive') drUnarchive(drTask);
  else if (btn.dataset.runtime || btn.id === 'drResume') {
    const id = drTaskId, state = btn.dataset.runtime || 'active';
    btn.disabled = true;
    try { await api('POST', '/api/tasks/' + enc(id) + '/runtime', { state }); if (drTaskId === id) await drLoad(); toast(state === 'active' ? '任务已恢复运行' : '任务状态已更新'); }
    catch (err) { toast('更新失败：' + err.message); btn.disabled = false; }
  }
});

document.addEventListener('click', e => { const more = $('#drMore'); if (more.open && !more.contains(e.target)) more.open = false; });
$('#drDelete')?.addEventListener('click', drDeleteCurrentTask);
async function drDeleteCurrentTask(){
  const taskId = drTaskId;
  if (!taskId) return;
  $('#drMore').open = false;
  if (!await askConfirm(`删除${drTask ? `「${drTask.title}」` : '这条任务'}？`, '对话和附件会一起删除，操作无法撤销。', '删除任务')) return;
  try {
    const n = (await api('DELETE', '/api/tasks/' + enc(taskId))).attachments_removed || 0;
    drClose(); await refresh(); toast(n ? `已删除，同时清掉 ${n} 个附件` : '已删除');
  } catch (e) { toast('删不掉：' + e.message); }
}
$('#drSend')?.addEventListener('click', drFootSend);
$('#drTabs')?.addEventListener('click', e => { const btn = e.target.closest('[data-dr-tab]'); if (btn) drShow(btn.dataset.drTab); });
$('#drClear')?.addEventListener('click', async () => {
  const taskId = drTaskId;
  if (!taskId || !await askConfirm('清空这条任务的对话？', '对话历史将被删除。', '清空对话')) return;
  await api('POST', '/api/chat/clear', { taskId }); drLoad();
});
$('#drInput')?.addEventListener('keydown', e => {
  if (drTab === 'agents') { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); drFootSend(); } return; }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); drFootSend(); }
});
$('#drInput')?.addEventListener('input', e => {
  const map = drFootMode === 'agent' && drComposerSession ? drAgentDrafts : drChatDrafts;
  const key = drFootMode === 'agent' && drComposerSession ? drComposerSession : drTaskId;
  if (key) e.target.value ? map.set(key, e.target.value) : map.delete(key);
  autoGrow();
});
$('#drAttachBtn')?.addEventListener('click', () => $('#drFileInput')?.click());
$('#drFileInput')?.addEventListener('change', async e => { for (const f of [...e.target.files]) await drUpload(f); e.target.value = ''; });
$('#drInput')?.addEventListener('paste', async e => {
  const imgs = [...(e.clipboardData?.items || [])].filter(i => i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean);
  const other = [...(e.clipboardData?.files || [])].filter(f => !f.type.startsWith('image/'));
  if (!imgs.length && !other.length) return;
  e.preventDefault();
  if (drTab === 'agents') { toast('Agent 会话暂不支持图片 / 文件附件'); return; }
  for (const f of [...imgs, ...other]) await drUpload(f);
});
$('#drInput')?.addEventListener('dragover', e => {
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault(); e.stopPropagation();
  if (drTab !== 'agents') $('#drInput').classList.add('drop-hot');
});
$('#drInput')?.addEventListener('dragleave', () => $('#drInput').classList.remove('drop-hot'));
$('#drInput')?.addEventListener('drop', async e => {
  const dropped = [...(e.dataTransfer?.files || [])];
  if (!dropped.length) return;
  e.preventDefault(); e.stopPropagation(); $('#drInput').classList.remove('drop-hot');
  if (drTab === 'agents') { toast('Agent 会话暂不支持图片 / 文件附件'); return; }
  for (const f of dropped) await drUpload(f);
});

/* ---------------- 目录浏览 ---------------- */
let pickState = { path: null, parent: null, onPick: null };

async function openPicker(startPath, onPick){
  pickState.onPick = onPick; $('#pickDlg').showModal();
  let start = String(startPath || '').trim();
  if (start) {
    if (await loadDir(start)) return;
    const cut = start.replace(/[\\/]+$/, '').split(/[\\/]/); cut.pop();
    start = cut.length ? cut.join(start.includes('\\') ? '\\' : '/') : '';
  }
  if (!start) start = (store.projects || []).find(p => (p.dirs || []).length)?.dirs[0].path || '';
  if (start && await loadDir(start)) return;
  const r = await api('GET', '/api/browse');
  await loadDir(r.home || r.roots?.[0]?.path);
}

async function loadDir(target){
  const list = $('#pickList');
  list.innerHTML = '<div class="pick-empty">读取中…</div>';
  try {
    const r = await api('GET', '/api/browse?path=' + enc(target || ''));
    pickState.path = r.path || null; pickState.parent = r.parent || null;
    $('#pickPath').value = r.path || r.home || ''; $('#pickUp').disabled = !r.parent;
    if (r.roots) {
      list.innerHTML = r.roots.map(x => `<div class="pick-item" data-go="${esc(x.path)}"><span class="ico">💽</span><span>${esc(x.name)}</span></div>`).join('') || '<div class="pick-empty">没有可读的盘符</div>';
    } else {
      const tag = r.isProject ? `<span class="tag2">${r.isGitRepo ? 'git 仓库' : '像项目目录'}</span>` : '';
      const head = `<div class="pick-item" data-go="${esc(r.path)}" style="cursor:default"><span class="ico">📂</span><span style="color:var(--text-3)">当前：${esc(r.path)}</span>${tag}</div>`;
      const rows = (r.dirs || []).map(d => `<div class="pick-item" data-go="${esc(d.path)}"><span class="ico">📁</span><span>${esc(d.name)}</span></div>`).join('');
      list.innerHTML = head + (rows || '<div class="pick-empty">这个目录下没有子目录</div>');
    }
    list.querySelectorAll('.pick-item[data-go]').forEach(el => el.addEventListener('click', () => loadDir(el.dataset.go)));
    return true;
  } catch (e) { list.innerHTML = `<div class="pick-empty">打不开：${esc(e.message)}</div>`; return false; }
}

$('#pickUp')?.addEventListener('click', () => { if (pickState.parent) loadDir(pickState.parent); });
$('#pickCancel')?.addEventListener('click', () => $('#pickDlg').close());
$('#pickOk')?.addEventListener('click', () => { const c = pickState.path || $('#pickPath').value; if (c && pickState.onPick) pickState.onPick(c); $('#pickDlg').close(); });

/* ---------------- 项目管理 ---------------- */
let projectEditor = null, projModelCombo = null, projVerifyModelCombo = null;

function renderProjList(){
  const host = $('#projList');
  if (!host) return;
  const active = store.projects || [], list = showArchivedProjects ? active.concat(archivedProjects) : active;
  const rows = list.map((p, i) => {
    const dirs = (p.dirs || []).map(d => (String(d.path || '').split(/[\\/]/).filter(Boolean).pop() || d.path) + (d.note ? `（${d.note}）` : '')).join('、');
    if (p.archived_at) {
      return `<div class="proj-row archived" data-pid="${p.id}" data-arch="1"><div><div class="pn">${esc(p.name)}</div><div class="dirs">已归档${dirs ? ' · ' + esc(dirs) : ''}</div></div><span class="pc">${p.taskCount || 0}</span><button type="button" class="mini-btn" data-restore="${p.id}">恢复</button></div>`;
    }
    const fixed = isInbox(p.name);
    return `<div class="proj-row" data-pid="${p.id}" data-idx="${i}"><div><div class="pn">${esc(p.name)}</div>${dirs ? `<div class="dirs">${esc(dirs)}</div>` : ''}</div><span class="pc">${p.taskCount || 0}</span>${fixed ? '' : `<button type="button" class="mini-btn proj-step" data-step="-1" data-pid="${p.id}" title="上移一位"${i > 1 ? '' : ' disabled'}>↑</button><button type="button" class="mini-btn proj-step" data-step="1" data-pid="${p.id}" title="下移一位"${i < active.length - 1 ? '' : ' disabled'}>↓</button>`}</div>`;
  }).join('') || '<div class="proj-row"><div class="pn" style="color:var(--text-3)">还没有项目</div></div>';
  host.innerHTML = rows + `<label class="proj-row proj-arch-toggle"><input type="checkbox" id="projShowArchived"${showArchivedProjects ? ' checked' : ''}><span class="pn">显示已归档（${archivedProjects.length}）</span></label>`;
  host.querySelectorAll('.proj-row[data-pid]').forEach(row => row.addEventListener('click', e => {
    if (!e.target.closest('.proj-step,[data-restore]')) openProjectEditor(row.dataset.pid);
  }));
  host.querySelectorAll('.proj-step').forEach(btn => btn.addEventListener('click', e => { e.stopPropagation(); moveProjectStep(btn.dataset.pid, Number(btn.dataset.step)); }));
  host.querySelectorAll('[data-restore]').forEach(btn => btn.addEventListener('click', e => { e.stopPropagation(); restoreProject(btn.dataset.restore); }));
  $('#projShowArchived')?.addEventListener('change', e => { showArchivedProjects = e.target.checked; renderProjList(); });
}

async function moveProjectStep(id, step){
  const list = (store.projects || []).slice(), from = list.findIndex(p => p.id === id), to = from + step;
  if (from < 0 || to < 1 || to >= list.length) return;
  list.splice(to, 0, list.splice(from, 1)[0]);
  store.projects = list; renderProjList();
  try {
    const r = await api('POST', '/api/projects/reorder', { ids: list.filter(p => !isInbox(p.name)).map(p => p.id) });
    if (r.projects) { store.projects = r.projects; renderProjList(); }
    renderSidebar();
  } catch (err) { toast('排序没存上：' + err.message); await refresh(); renderProjList(); }
}

async function restoreProject(id){
  try { await api('PATCH', '/api/projects/' + enc(id), { archived_at: null }); await refresh(); await loadArchivedProjects(); renderProjList(); toast('项目已恢复'); }
  catch (err) { toast('恢复失败：' + err.message); }
}

function dirRow(d = {}){
  const wrap = document.createElement('div');
  wrap.className = 'dir-row';
  wrap.innerHTML = `<div class="dir-line"><input class="dp" aria-label="目录路径" placeholder="点右边选目录，或直接粘贴路径" value="${esc(d.path || '')}"><button type="button" class="pick" title="浏览目录"><svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg></button></div>`
    + `<div class="dir-line"><input class="dn" aria-label="目录说明" placeholder="说明（可选）" value="${esc(d.note || '')}"><select class="dm sel-native" data-sel="inline" title="这个目录是不是该项目的主目录"><option value="">副目录</option><option value="1"${d.primary ? ' selected' : ''}>主要目录</option></select><button type="button" class="rm" title="移除这个目录" aria-label="移除这个目录"><svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M10 11v6M14 11v6"/></svg></button></div>`;
  buildSels(wrap); selSync();
  wrap.querySelector('.rm').addEventListener('click', () => wrap.remove());
  wrap.querySelector('.pick').addEventListener('click', async () => {
    const input = wrap.querySelector('.dp'), current = input.value.trim(), btn = wrap.querySelector('.pick'), ico = btn.innerHTML;
    const setPath = path => { input.value = path; input.dispatchEvent(new Event('input', { bubbles: true })); };
    btn.disabled = true; btn.classList.add('busy');
    try { const r = await pickDirectory(current); if (r.path) setPath(r.path); return; }
    catch (e) { console.warn('原生对话框不可用，改用页面浏览：', e.message); }
    finally { btn.disabled = false; btn.classList.remove('busy'); btn.innerHTML = ico; }
    openPicker(current, setPath);
  });
  return wrap;
}

function mountProjectCombos(){
  if (!$('#p-model')) {
    if ($('#p-modelSlot')) $('#p-modelSlot').innerHTML = comboMarkup('p-model', 'provider/model');
    if ($('#p-verify-modelSlot')) $('#p-verify-modelSlot').innerHTML = comboMarkup('p-verify-model', '查证模型（留空 = 项目默认/系统默认）');
  }
  if (!projModelCombo) {
    projModelCombo = comboFrom('p-model', () => $('#p-agent').value || 'opencode'); projModelCombo.refresh();
    projVerifyModelCombo = comboFrom('p-verify-model', () => 'opencode'); projVerifyModelCombo.refresh();
    $('#p-agent')?.addEventListener('change', () => projModelCombo.refresh());
  }
  ensureModelCatalogue().then(() => { projModelCombo.refresh(); projVerifyModelCombo.refresh(); });
}

function openProjectEditor(id){
  dialogError($('#projForm'));
  const cfg = $('#cfg'), editor = { id, settingsOpener: cfg.open ? $(id ? '#cfg-tab-projects' : '#newProjectBtn') : null };
  projectEditor = editor;
  const p = id ? (store.projects || []).find(x => x.id === id) || archivedProjects.find(x => x.id === id) : null;
  mountProjectCombos();
  $('#projTitle').textContent = p ? '编辑项目' : '新建项目';
  $('#p-name').value = p?.name || '';
  $('#p-feishu').hidden = !p;
  if (p) {
    $('#p-feishu-binding').textContent = '正在读取飞书绑定…';
    void updateFeishuStatus().then(bindings => {
      if (projectEditor !== editor || !$('#projDlg').open) return;
      const b = bindings?.find(i => i.role === 'project' && i.project_id === p.id);
      $('#p-feishu-binding').textContent = b ? '绑定飞书群 · ' + (b.chat_name || b.chat_id) : bindings ? '未绑定飞书群' : '飞书绑定读取失败';
    });
  }
  $('#p-aliases').value = (p?.aliases || []).join(', ');
  $('#p-agent').value = p?.default_agent || '';
  projModelCombo.setValue(p?.default_model || ''); projModelCombo.refresh();
  $('#p-test-command').value = p?.test_command || '';
  $('#p-test-targets').value = (p?.test_targets || []).map(t => `${t.workspace} | ${t.command}`).join('\n');
  renderProjectTestRows();
  $('#p-discover-tests').disabled = !p;
  $('#p-discover-result').textContent = p ? '' : '先保存项目目录，再自动识别仓库。';
  $('#p-verify').checked = !!p?.verify_enabled;
  projVerifyModelCombo.setValue(p?.verify_model || ''); projVerifyModelCombo.refresh();
  $('#projDelete').style.display = p && !p.archived_at ? '' : 'none';
  $('#projArchive').style.display = p && p.name !== '默认' ? '' : 'none';
  $('#projArchive').textContent = p?.archived_at ? '恢复项目' : '归档项目';
  const list = $('#dirList'); list.innerHTML = '';
  (p?.dirs?.length ? p.dirs : [{}]).forEach(d => list.appendChild(dirRow(d)));
  buildSels($('#projForm')); selSync();
  if (editor.settingsOpener) cfg.close();
  $('#projDlg').showModal();
}

function parseProjectTestTargetLines(raw){
  return String(raw || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
    const at = line.indexOf('|');
    return at <= 0 ? { workspace: line, command: '' } : { workspace: line.slice(0, at).trim(), command: line.slice(at + 1).trim() };
  });
}

function syncProjectTestTargetsFromRows(){
  const host = $('#p-test-rows');
  if (!host) return;
  $('#p-test-targets').value = [...host.querySelectorAll('.test-target-row')].map(row => {
    const ws = row.dataset.workspace || '', cmd = row.querySelector('input')?.value.trim() || '';
    return ws ? (cmd ? `${ws} | ${cmd}` : ws) : '';
  }).filter(Boolean).join('\n');
}

function renderProjectTestRows(){
  const host = $('#p-test-rows');
  if (!host) return;
  const items = parseProjectTestTargetLines($('#p-test-targets').value);
  host.innerHTML = items.map((item, idx) => {
    const name = item.workspace.split(/[\\/]/).filter(Boolean).pop() || item.workspace;
    return `<div class="test-target-row" data-workspace="${esc(item.workspace)}"><span class="test-target-name" title="${esc(item.workspace)}">${esc(name)}</span><input type="text" class="test-target-cmd" aria-label="${esc(name + ' 测试命令')}" value="${esc(item.command)}" placeholder="npm test" spellcheck="false"><button type="button" class="icon-btn test-target-del" data-del-idx="${idx}" title="移除该仓库" aria-label="移除 ${esc(name)}">✕</button></div>`;
  }).join('');
}

$('#p-test-rows')?.addEventListener('input', syncProjectTestTargetsFromRows);
$('#p-test-rows')?.addEventListener('click', e => { const b = e.target.closest('.test-target-del'); if (b) { b.closest('.test-target-row')?.remove(); syncProjectTestTargetsFromRows(); } });
$('#p-test-targets')?.addEventListener('input', renderProjectTestRows);
$('#p-discover-tests').addEventListener('click', async () => {
  const editor = projectEditor;
  if (!editor?.id) return;
  const btn = $('#p-discover-tests'); btn.disabled = true;
  try {
    const repos = (await api('GET', '/api/projects/' + enc(editor.id) + '/test-suggestions')).repositories || [];
    if (projectEditor !== editor || !$('#projDlg').open) return;
    const lines = $('#p-test-targets').value.split(/\r?\n/).filter(l => l.trim()), seen = new Set(lines.map(l => l.split('|')[0].trim()));
    for (const r of repos) if (r.command && !seen.has(r.workspace)) lines.push(`${r.workspace} | ${r.command}`);
    $('#p-test-targets').value = lines.join('\n'); renderProjectTestRows();
    const missing = repos.filter(r => !r.command).map(r => r.workspace);
    $('#p-discover-result').textContent = `发现 ${repos.length} 个仓库。请核对建议命令后保存；不会自动执行。${missing.length ? ' 无法推断命令：' + missing.join('、') : ''}`;
  } catch (e) { if (projectEditor === editor) $('#p-discover-result').textContent = '识别失败：' + e.message; }
  finally { if (projectEditor === editor) btn.disabled = false; }
});
$('#projDlg').addEventListener('close', () => {
  if ($('#projDlg').open) return;
  const opener = projectEditor?.settingsOpener; projectEditor = null;
  if (opener) { showCfgTab($('#cfg-tab-projects')); $('#cfg').showModal(); opener.focus(); }
});
$('#newProjectBtn')?.addEventListener('click', () => openProjectEditor(null));
$('#sideNewProj')?.addEventListener('click', () => openProjectEditor(null));
$('#addDir')?.addEventListener('click', () => { $('#dirList').appendChild(dirRow({})); if (!projectEditor?.id) $('#p-verify').checked = true; });
$('#dirList')?.addEventListener('input', e => { if (!projectEditor?.id && e.target.classList.contains('dp') && e.target.value.trim()) $('#p-verify').checked = true; });
$('#projCancel')?.addEventListener('click', () => $('#projDlg').close());

async function finishProjectEdit(editor, message){
  try { await refresh(); await loadArchivedProjects(); renderProjList(); } catch (err) { message += '，刷新项目列表失败：' + err.message; }
  if (projectEditor === editor) $('#projDlg').close();
  toast(message);
}

$('#projForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const editor = projectEditor;
  dialogError(e.currentTarget);
  const name = $('#p-name').value.trim();
  if (!name) { dialogError(e.currentTarget, '项目名不能为空'); return; }
  const aliases = $('#p-aliases').value.split(',').map(x => x.trim()).filter(Boolean);
  const dirs = [...$('#dirList').querySelectorAll('.dir-row')].map(r => ({ path: r.querySelector('.dp').value.trim(), note: r.querySelector('.dn').value.trim(), primary: r.querySelector('select.dm').value === '1' })).filter(d => d.path);
  const testTargets = [];
  for (const line of $('#p-test-targets').value.split(/\r?\n/).filter(x => x.trim())) {
    const at = line.indexOf('|');
    if (at <= 0 || !line.slice(at + 1).trim()) { dialogError(e.currentTarget, '仓库测试配置格式：Git 根目录绝对路径 | 测试命令'); return; }
    testTargets.push({ workspace: line.slice(0, at).trim(), command: line.slice(at + 1).trim() });
  }
  const verifyEnabled = $('#p-verify').checked;
  const original = editor.id && ((store.projects || []).find(p => p.id === editor.id) || archivedProjects.find(p => p.id === editor.id));
  const verifyDirs = verifyEnabled ? (original?.verify_enabled ? (original.verify_dirs || []).filter(p => dirs.some(d => d.path === p)) : dirs.map(d => d.path)) : [];
  if (verifyEnabled && !verifyDirs.length) { dialogError(e.currentTarget, '查证授权目录为空，请关闭查证或恢复原授权目录'); return; }
  const payload = {
    name, aliases, dirs, default_agent: $('#p-agent').value || null, default_model: projModelCombo?.value() || null,
    test_command: $('#p-test-command').value.trim(), test_targets: testTargets,
    verify_enabled: verifyEnabled, verify_model: projVerifyModelCombo?.value() || null, verify_dirs: verifyDirs
  };
  try {
    await api(editor.id ? 'PATCH' : 'POST', editor.id ? '/api/projects/' + enc(editor.id) : '/api/projects', payload);
    await finishProjectEdit(editor, '项目已保存');
  } catch (err) {
    if (projectEditor === editor && $('#projDlg').open) dialogError($('#projForm'), '保存失败：' + err.message);
    else toast('保存失败：' + err.message);
  }
});

$('#projDelete')?.addEventListener('click', async () => {
  const editor = projectEditor, id = editor.id;
  if (!id || !await askConfirm('删除这个项目？', '项目里的任务会移到别的项目。', '删除项目')) return;
  try { await api('DELETE', '/api/projects/' + enc(id)); await finishProjectEdit(editor, '已删除'); }
  catch (err) { dialogError($('#projForm'), '删除失败：' + err.message); }
});

$('#projArchive')?.addEventListener('click', async () => {
  const editor = projectEditor, id = editor.id;
  const p = id && ((store.projects || []).find(x => x.id === id) || archivedProjects.find(x => x.id === id));
  if (!p) return;
  const restoring = !!p.archived_at;
  if (!restoring && !await askConfirm('归档这个项目？', '归档后项目会从侧栏收起。有未归档任务时须先处理这些任务。', '归档项目')) return;
  try { await api('PATCH', '/api/projects/' + enc(id), { archived_at: restoring ? null : new Date().toISOString() }); await finishProjectEdit(editor, restoring ? '项目已恢复' : '项目已归档'); }
  catch (err) { dialogError($('#projForm'), (restoring ? '恢复' : '归档') + '失败：' + err.message); }
});

/* ---------------- 设置、筛选、全局交互与轮询 ---------------- */
$('#c-role')?.addEventListener('change', () => {
  const p = latestRolePrompt($('#c-role').value);
  $('#c-role-prompt').value = p ? p.prompt : '';
  $('#c-role-hint').textContent = p ? `当前 v${p.version} · ${p.source || 'default'}` : '还没有版本';
});
$('#c-role-save')?.addEventListener('click', async () => {
  const role = $('#c-role').value, prompt = $('#c-role-prompt').value.trim();
  if (!prompt) { toast('角色 Prompt 不能为空'); return; }
  try {
    const r = await api('POST', '/api/roles/' + enc(role), { prompt });
    rolePrompts = rolePrompts.filter(x => !(x.role === role && x.version === r.prompt.version)).concat(r.prompt);
    $('#c-role-hint').textContent = '已保存 v' + r.prompt.version; toast('角色 Prompt 已保存');
  } catch (e) { toast('保存失败：' + e.message); }
});
$('#settingsBtn').addEventListener('click', openSettings);

const LS_THEME = 'ti.theme';
function readThemePref(){ try { const v = localStorage.getItem(LS_THEME); return ['light', 'dark', 'system'].includes(v) ? v : 'system'; } catch { return 'system'; } }
function applyTheme(mode){
  const next = ['light', 'dark', 'system'].includes(mode) ? mode : 'system';
  if (next === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = next;
  try { localStorage.setItem(LS_THEME, next); } catch {}
}
applyTheme(readThemePref());
$('#c-theme')?.addEventListener('change', e => applyTheme(e.target.value));
$('#cfgCancel').addEventListener('click', () => $('#cfg').close());
$('#cfgForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!settingsLoaded) return;
  dialogError(e.currentTarget);
  try {
    const next = await api('POST', '/api/settings', {
      backend: $('#c-backend').value, model: $('#c-model').value.trim(), classify: $('#c-classify').checked,
      auto_rework_rounds: Number($('#c-rework-rounds').value), role_defaults: collectRoleDefaults(), feishu: collectFeishuSettings()
    });
    appRoleDefaults = next.role_defaults || appRoleDefaults;
    $('#cfg').close(); toast('设置已保存');
    if (drTaskId) await drLoad();
    await refresh();
  } catch (err) {
    if ($('#cfg').open) dialogError($('#cfgForm'), '保存失败：' + err.message); else toast('保存失败：' + err.message);
  }
});

$('#attachBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', async e => { for (const f of [...e.target.files]) await uploadFile(f); e.target.value = ''; });
$('#project').addEventListener('change', e => { navProject = e.target.value; dockProjectOverride = null; navFilter = 'all'; navView = 'board'; syncFilterUI(); render(); renderSidebar(); });
$('#priority').addEventListener('change', e => { filters.priority = e.target.value; syncFilterUI(); render(); });
$('#category').addEventListener('change', e => { filters.category = e.target.value; syncFilterUI(); render(); });
$('#fltSearch')?.addEventListener('input', e => { filters.q = e.target.value.trim(); syncFilterUI(); render(); });
$('#fltReset').addEventListener('click', () => {
  filters = { project: '', priority: '', category: '', q: '' }; navProject = ''; dockProjectOverride = null;
  $('#priority').value = ''; $('#category').value = ''; if ($('#fltSearch')) $('#fltSearch').value = '';
  syncFilterUI(); render(); renderSidebar();
});

document.addEventListener('click', async e => {
  const assign = e.target.closest('[data-assign]');
  if (assign) { e.stopPropagation(); projectPicker(assign.dataset.assign, assign); return; }
  const rel = e.target.closest('[data-rel]');
  if (rel) { e.stopPropagation(); relEl ? closeRel() : relPicker(rel.dataset.rel, rel); return; }
  const blocked = e.target.closest('[data-blocked]');
  if (blocked) { e.stopPropagation(); relEl ? closeRel() : blockedPicker(blocked.dataset.blocked, blocked); return; }
  if (pickerEl && !pickerEl.contains(e.target)) closePicker();
  if (relEl && !relEl.contains(e.target)) closeRel();
  const unarchive = e.target.closest('[data-unarchive]');
  if (unarchive) {
    e.stopPropagation();
    const id = unarchive.dataset.unarchive, t = (store.tasks || []).find(x => x.id === id);
    try { await api('PATCH', '/api/tasks/' + enc(id), { archived_at: null }); await refresh(); toast('已取回' + (t ? `：「${t.title}」` : '')); }
    catch (err) { toast('取回失败：' + err.message); }
    return;
  }
  const img = e.target.closest('.shots img, .dm .atts img');
  if (img) { const lb = $('#lightbox'); lb.querySelector('img').src = img.src; lb.classList.add('on'); }
});
$('#lightbox').addEventListener('click', () => $('#lightbox').classList.remove('on'));

let dragDepth = 0;
document.addEventListener('dragenter', e => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); dragDepth++; $('#drop').classList.add('on'); } });
document.addEventListener('dragleave', e => { if (e.dataTransfer?.types?.includes('Files') && --dragDepth <= 0) { dragDepth = 0; $('#drop').classList.remove('on'); } });
document.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
document.addEventListener('drop', async e => {
  const dropped = [...(e.dataTransfer?.files || [])];
  if (!dropped.length) return;
  e.preventDefault(); dragDepth = 0; $('#drop').classList.remove('on');
  if (collapsed) setCollapsed(false);
  for (const f of dropped) await uploadFile(f);
});

document.addEventListener('keydown', e => {
  const typing = /input|textarea|select/i.test(document.activeElement.tagName);
  if (e.key === 'Escape') {
    if (e.defaultPrevented || $('dialog[open]')) return;
    if ($('#lightbox').classList.contains('on')) { $('#lightbox').classList.remove('on'); return; }
    if (relEl) { closeRel(); return; }
    if (docDrag) { docDrag = null; $('#drSplit')?.classList.remove('hot'); return; }
    if ($('#drMore').open) { $('#drMore').open = false; $('#drMore summary').focus({ preventScroll: true }); return; }
    if ($('#drawer')?.classList.contains('doc-on')) { drDocClose(); return; }
    if ($('#drawer')?.classList.contains('on')) drClose();
    return;
  }
  if (typing || e.metaKey || e.ctrlKey) return;
  if (e.key === '[') { e.preventDefault(); setCollapsed(!collapsed); }
  else if (e.key === ',') { e.preventDefault(); openSettings(); }
  else if (e.key === 'n') { e.preventDefault(); if (collapsed) setCollapsed(false); setTimeout(() => $('#text')?.focus(), 200); }
});

/* ---------------- 首屏加载 + 轮询 ---------------- */
function syncBootHeight(){
  const bar = document.getElementById('bootBar');
  if (!bar) { document.body.style.removeProperty('--boot-h'); return; }
  document.body.style.setProperty('--boot-h', Math.ceil(bar.getBoundingClientRect().height) + 'px');
}
function ensureBootBar(){
  let bar = document.getElementById('bootBar');
  if (!bar) { bar = document.createElement('div'); bar.id = 'bootBar'; document.body.insertBefore(bar, document.body.firstChild); }
  document.body.classList.add('boot-open');
  return bar;
}
function clearBootBar(){ document.getElementById('bootBar')?.remove(); document.body.classList.remove('boot-open'); document.body.style.removeProperty('--boot-h'); }
function showBootError(err){
  const bar = ensureBootBar(); bar.className = 'boot-bar bad';
  bar.innerHTML = `连不上任务服务：${esc(err.message)} <button type="button" id="bootRetry">重试</button>`;
  document.getElementById('bootRetry').onclick = () => boot(); syncBootHeight();
}
function showStaleBar(info){
  const bar = ensureBootBar(); bar.className = 'boot-bar warn';
  bar.innerHTML = `后端还是旧版本（v${esc(info.version || '?')}），改过的代码没有生效。<b>重启服务</b>后这里会自己消失。`;
  syncBootHeight();
}
window.addEventListener('resize', syncBootHeight);

async function boot(){
  clearBootBar();
  try { await refresh(); }
  catch (e) { showBootError(e); loadDecisionInbox().catch(() => {}); return; }
  loadDecisionInbox().catch(() => {});
  if (store.build?.stale) showStaleBar(store.build);
}

const POLL_MS = 3000;
let pollTimer = null, pollingInbox = false;
function startPolling(){
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    refresh({ poll: true }).then(() => { if (store.build?.stale) showStaleBar(store.build); }).catch(() => {});
    if (!pollingInbox) { pollingInbox = true; loadDecisionInbox().finally(() => { pollingInbox = false; }); }
  }, POLL_MS);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  refresh().then(() => { if (store.build?.stale) showStaleBar(store.build); }).catch(() => {});
  loadDecisionInbox().catch(() => {});
});
boot().finally(startPolling);
