// Only the current delivery and its own Diff may determine the next action.
// Older receipts kept the reason in message instead of a reason code.
export function deliveryRecovery(sheet, diff) {
  if (sheet?.state !== 'blocked') return null;
  if (!diff || diff.id !== sheet.diff_id || diff.check_state !== 'checked'
      || !diff.meta?.worktree_changed || !Array.isArray(diff.meta.unattributed_paths)
      || diff.meta.context_version !== sheet.context_version) return 'inspect';
  if (diff.meta.unattributed_paths.length && (!sheet.attribution_confirmed || /归属待确认/.test(sheet.message))) return 'attribute';
  if (sheet.block_reason === 'budget' || /超出审理时间预算/.test(sheet.message)) return 'budget';
  if (/测试证据/.test(sheet.message)) return 'evidence';
  if (/工作区已变化|验收依据已变化|共识已变化/.test(sheet.message)) return 'inspect';
  return 'resume';
}

export function timeBudgetExceeded(start, minutes, now = Date.now()) {
  return minutes > 0 && now - start >= minutes * 60000;
}
