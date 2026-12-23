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
