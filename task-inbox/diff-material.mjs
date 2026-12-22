import { redactSecrets } from './redact.mjs';

function gitPath(label) {
  let value = label.replace(/\t$/, '');
  if (value.startsWith('"') && value.endsWith('"')) {
    const escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
    value = value.slice(1, -1).replace(/\\([0-7]{3}|[abtnvfr"\\])/g, (_, code) =>
      String.fromCharCode(escapes[code] ?? Number.parseInt(code, 8)));
    value = Buffer.from(value, 'latin1').toString('utf8');
  }
  return value.replace(/^[ab]\//, '');
}

export function diffFiles(body) {
  const files = new Map();
  for (const section of body.split(/(?=^diff --git |^### (?:工作区|暂存区)内容$)/m)) {
    if (!section.startsWith('diff --git ')) continue;
    const firstHunk = section.search(/^@@/m);
    const header = firstHunk === -1 ? section : section.slice(0, firstHunk);
    const target = header.match(/^\+\+\+ ([^\n]+)/m)?.[1];
    const source = header.match(/^--- ([^\n]+)/m)?.[1];
    const firstLine = header.split('\n')[0];
    const label = (target && target !== '/dev/null' ? target : source)
      || firstLine.match(/ ("b\/.*")$/)?.[1] || firstLine.split(' b/').at(-1);
    const file = gitPath(label);
    const lines = firstHunk === -1 ? [] : section.slice(firstHunk).split('\n');
    const entry = files.get(file) || { file, additions: 0, deletions: 0, diff: '' };
    entry.additions += lines.filter(line => line.startsWith('+')).length;
    entry.deletions += lines.filter(line => line.startsWith('-')).length;
    entry.diff += section;
    files.set(file, entry);
  }
  return [...files.values()];
}

// Index the original artifact before limiting the prompt. Only the Cabinet
// evidence viewer needs the full patch. Never create a file in the source tree.
export function reviewDiffExcerpt(patch) {
  const limit = 24000;
  const safe = redactSecrets(patch);
  if (safe.length <= limit) return safe;
  const files = diffFiles(safe);
  const rows = [];
  let size = 0;
  for (const {file, additions, deletions} of files) {
    const name = /^(?:[\\/~]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(file)
      ? '[路径已省略]' : JSON.stringify(file.slice(0, 240));
    const row = name + ' (+' + additions + ' / -' + deletions + ')';
    size += row.length + 1;
    if (size > 6000 || rows.length >= 200) break;
    rows.push(row);
  }
  const index = ['本轮逐文件索引（' + files.length + ' 个文件）', ...rows];
  if (rows.length < files.length) index.push('另有 ' + (files.length - rows.length) + ' 个文件未列出');
  const header = index.join('\n') + '\n\n';
  const note = '\n[Diff 超长已截断，完整差异见 Cabinet 本轮证据]';
  return header + safe.slice(0, limit - header.length - note.length) + note;
}
