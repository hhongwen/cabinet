import { acceptanceStatus } from './acceptance-status.mjs';

// A note can call attention to missing verification. It can never establish a pass.
// Only use explicit, numbered references, so a general release caveat is not
// mistaken for evidence about every acceptance criterion.
export function notedGaps(note) {
  const gaps = new Set();
  if (/验收不符合[：:]/.test(note)) gaps.add('*');
  for (const clause of String(note || '').split(/[。；;\n]/)) {
    for (const match of clause.matchAll(/\b(a\d+)\b([^。；;\n]*?)(?=\ba\d+\b|$)/gi)) {
      if (/(?:尚未|未|没有)(?:重新|实际|独立|补做|补|重跑|跑|完成|执行|进行|通过|做|提供|覆盖|验证|核实|测试|回归|验收|走查)|缺少(?:测试|验证|证据)|待(?:验证|补测|回归)|(?:测试|回归|验证)失败/.test(match[2])) {
        gaps.add(match[1].toLowerCase());
      }
    }
  }
  return gaps;
}

export const satisfied = status => ['verified','manual','waived'].includes(status);

// Artifacts arrive newest first. A passing run must not conceal a later
// failure of the same command on the same revision.
export function latestProof(artifact, artifacts) {
  if (!artifact?.meta?.command) return true;
  return artifacts.find(a=>['test','log'].includes(a.kind) &&
    a.meta?.diff_id === artifact.meta.diff_id && a.meta.command === artifact.meta.command
    && (!artifact.meta.execution?.recovery_commit || (a.meta.execution?.workspace === artifact.meta.execution.workspace
      && a.meta.execution?.recovery_commit === artifact.meta.execution.recovery_commit)))?.id === artifact.id;
}

export function acceptanceReport({items, checks, artifacts, diff, contextVersion, note = ''}) {
  const gaps = notedGaps(note);
  return items.map(item => {
    const check = checks?.[item.id];
    const artifact = check?.artifact_id && artifacts.find(a => a.id === check.artifact_id);
    let result = acceptanceStatus({item, check, artifact, diff, contextVersion});
    if (result.status === 'verified' && !latestProof(artifact,artifacts)) {
      result = {status:'stale',reason:'同一命令已有更新结果，请核对最新测试'};
    }
    if (gaps.has('*')) {
      result = {status:'pending',reason:'备注包含验收不符合项，请退回开发或核实后更新备注'};
    } else if (result.status !== 'waived' && gaps.has(item.id)) {
      result = {status:'pending',reason:'备注显示仍有验证缺口，请补证并更新备注，或明确豁免'};
    }
    const source = artifact?.kind === 'screenshot' ? '截图' :
      artifact?.meta?.test_origin === 'cabinet' ? '项目测试' : '人工登记';
    return {...item,...result,...(result.status==='verified'?{proof_source:source}: {})};
  });
}
