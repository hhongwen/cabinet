// acceptance-status.mjs —— CAB-EXP-006：逐项验收状态判定（无 IO 纯函数）。

const done = (status, reason = '') => ({ status, reason });
const clean = (value) => String(value ?? '').trim();

export function acceptanceStatus({ item, check, artifact, diff, contextVersion } = {}) {
  const itemText = clean(item?.text);
  const waiting = done('pending', itemText ? '待验收：' + itemText : '待验收');
  if (!check || !check.mode) return waiting;

  // 所有验收确认（人工/证据/豁免）都必须绑定当前已核验 Diff 与当前共识版本；
  // 旧版无版本绑定的记录一律视为过期，不自动通过。
  const bound = diff?.kind === 'diff' && diff.check_state === 'checked' && diff.meta?.context_version === contextVersion
    && !!diff.id && check.diff_id === diff.id
    && !!diff.sha256 && check.diff_sha256 === diff.sha256
    && contextVersion != null && check.context_version === contextVersion;
  if (!bound) {
    return done('stale', !diff
      ? '缺少当前已核验 Diff，验收确认已过期，请重新确认'
      : '验收确认未绑定当前 Diff 或版本（旧版记录或版本已变化），已过期，请重新确认');
  }

  if (check.mode === 'manual') return done('manual', '');

  if (check.mode === 'waived') {
    const why = clean(check.reason) || clean(check.note);
    return why ? done('waived', why) : done('failed', '豁免必须填写原因');
  }

  if (check.mode !== 'evidence') return done('failed', '未知验收方式：' + clean(check.mode));

  // 证据：同任务、已核验、与确认记录同哈希、同当前版本。
  if (!artifact || !check.artifact_id || artifact.id !== check.artifact_id) {
    return done('failed', '验收证据不存在或未绑定');
  }
  if (artifact.check_state !== 'checked') return done('failed', '验收证据尚未核验');
  const taskId = diff.task_id || check.task_id || item?.task_id;
  if (taskId && artifact.task_id !== taskId) return done('failed', '验收证据不属于当前任务');
  if (!artifact.sha256 || check.artifact_sha256 !== artifact.sha256) {
    return done('failed', '验收证据哈希不一致或已变化');
  }
  if (artifact.meta?.context_version != null && artifact.meta.context_version !== contextVersion) {
    return done('failed', '验收证据不是当前版本');
  }

  const kind = artifact.kind;
  if (!['test','log','screenshot'].includes(kind)) return done('failed','仅支持测试、日志和截图，Diff 本身不能证明验收通过');
  if (kind === 'test' || kind === 'log') {
    const meta = artifact.meta || {};
    const label = kind === 'test' ? '测试证据' : '日志证据';
    if (meta.diff_id !== diff.id || meta.diff_sha256 !== diff.sha256) {
      return done('failed', label + '未引用当前 Diff');
    }
    if (meta.execution && meta.execution.status !== 'finished') return done('failed','测试未正常结束');
    if (meta.exitCode !== 0 && meta.exitCode !== '0') {
      return done('failed', label + '未通过（exitCode 非 0）');
    }
  }
  if (kind === 'screenshot') {
    const turn = diff.source_id || diff.turn_id;
    const shotTurn = artifact.source_id || artifact.turn_id;
    if (!turn || !shotTurn || shotTurn !== turn) return done('failed', '截图不是当前回合');
  }

  return done('verified', '');
}
