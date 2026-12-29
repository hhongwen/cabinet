// Attachments are stored as flat files, not arbitrary local filesystem paths.
// Accept old DB representations (filename, managed path, or upload descriptor).
// Never fall back to the untrusted path or resolve against process.cwd().
import fs from 'node:fs';
import path from 'node:path';

function attachmentRef(ref) {
  const value = typeof ref === 'string' ? ref : (ref?.path || ref?.url || ref?.name);
  return typeof value === 'string' ? value : '';
}

export function attachmentName(ref) {
  return path.posix.basename(attachmentRef(ref).replaceAll('\\', '/')) || '附件';
}

export function resolveAttachment(ref, dir) {
  const raw = attachmentRef(ref);
  if (!dir || !raw || raw.includes('\0') || raw.split(/[\\/]/).includes('..')) return null;
  const name = attachmentName(ref);
  if (!name || name === '.' || name === '..' || /[:\\/\0]/.test(name)) return null;
  try {
    const root = path.resolve(dir);
    // The attachment directory itself must not be a symlink; its configured
    // ancestors may be aliases (e.g. macOS /var -> /private/var).
    if (!fs.lstatSync(root).isDirectory()) return null;
    const realRoot = fs.realpathSync(root);
    const candidate = path.join(root, name);
    const realCandidate = path.join(realRoot, name);
    const normalized = raw.replaceAll('\\', '/');
    const folder = path.basename(root);
    const localUrl = ['images', 'files'].includes(folder) && normalized === '/' + folder + '/' + name;
    const localRelative = normalized === folder + '/' + name;
    const basenameOnly = raw === name;
    // Full paths are allowed only when they point directly at this managed
    // directory. A path in another directory cannot claim the same basename.
    const absolute = path.isAbsolute(raw) && [candidate, realCandidate].includes(path.resolve(raw));
    if (!(basenameOnly || localUrl || localRelative || absolute)) return null;
    if (!fs.lstatSync(candidate).isFile()) return null; // no links, devices or FIFOs
    if (fs.realpathSync(candidate) !== realCandidate) return null;
    return candidate;
  } catch { return null; }
}

const TEXT_EXTS = new Set([
  '.txt', '.md', '.json', '.csv', '.log', '.yml', '.yaml',
  '.js', '.mjs', '.ts', '.py', '.java', '.sql', '.html', '.css', '.xml'
]);

const humanSize = (n) => (n < 1024 ? n + 'B'
  : n < 1024 * 1024 ? Math.round(n / 1024) + 'KB' : (n / 1024 / 1024).toFixed(1) + 'MB');

export function describeAttachments(files = [], filesDir, { maxPreview = 800, compact = false } = {}) {
  return files.map((f) => {
    const p = resolveAttachment(f, filesDir);
    const name = attachmentName(f);
    if (!p) return `- ${name}（附件不可用）`;
    let size = 0;
    try { size = fs.statSync(p).size; } catch {}
    const head = compact ? `- ${name}` : `- ${name}（${path.extname(name).toLowerCase() || '无扩展名'}，${humanSize(size)}）`;
    let preview = null;
    try {
      if (size <= 2 * 1024 * 1024 && TEXT_EXTS.has(path.extname(p).toLowerCase())) {
        preview = fs.readFileSync(p, 'utf8').slice(0, Math.max(maxPreview, 1500));
      }
    } catch {}
    return preview
      ? `${head}${compact ? '：' : '\n  内容片段：'}${preview.replace(/\s+/g, ' ').slice(0, maxPreview)}`
      : head;
  }).join('\n');
}
