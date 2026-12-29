import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const NOFOLLOW = fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0);
const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const READ_TAIL_BYTES = 64 * 1024;
const pad2 = n => String(n).padStart(2, '0');
const cleanText = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);

function resolveHistoryDir(sessionDir, create = false) {
  const fail = msg => {
    if (create) throw new Error(msg);
    return null;
  };
  const root = path.resolve(sessionDir);
  const dir = path.resolve(root, 'history');
  if (path.dirname(dir) !== root) return fail('历史归档目录越界');
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (e) {
    if (create) throw e;
    return null;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return fail('历史归档目录无效');
  if (create && (stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

function withSafeFile(file, flags, mode, fn) {
  let fd;
  try {
    fd = fs.openSync(file, flags | NOFOLLOW, mode);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('历史归档文件无效');
    return fn(fd, stat);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function appendFeishuHistory(sessionDir, { timestampMs, sender, text, resources } = {}) {
  const clean = cleanText(text, 4000);
  const labels = (Array.isArray(resources) ? resources : []).map(item => {
    const name = cleanText(item?.name, 80);
    return item?.type === 'image' ? '［图片］' : name ? `［附件:${name}］` : '［附件］';
  }).join('');
  const body = clean && labels ? `${clean} ${labels}` : (clean || labels);
  if (!sessionDir || !body) return false;
  const dir = resolveHistoryDir(sessionDir, true);
  const ms = Number(timestampMs);
  const d = Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date();
  const month = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  const stamp = `${month}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const who = String(sender || '群成员').replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || '群成员';
  withSafeFile(path.join(dir, `${month}.md`), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, 0o600, fd => {
    fs.writeFileSync(fd, `[${stamp}] ${who}: ${body}\n`, 'utf8');
  });
  return true;
}

export function writeFeishuLedger(sessionDir, content) {
  const root = path.resolve(sessionDir);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('台账目录无效');
  const temp = path.join(root, '.ledger-' + randomUUID());
  try {
    fs.writeFileSync(temp, String(content), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, path.join(root, 'ledger.md'));
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function readRecentFeishuHistory(sessionDir, { maxLines = 12, maxChars = 2400 } = {}) {
  if (!sessionDir || maxLines <= 0 || maxChars <= 0) return '';
  const dir = resolveHistoryDir(sessionDir, false);
  if (!dir) return '';
  let files;
  try {
    files = fs.readdirSync(dir).filter(n => MONTH_FILE.test(n)).sort().reverse().slice(0, 2);
  } catch {
    return '';
  }
  const picked = [];
  let chars = 0;
  for (const name of files) {
    let chunk = '';
    try {
      chunk = withSafeFile(path.join(dir, name), fs.constants.O_RDONLY, undefined, (fd, stat) => {
        if (!stat.size) return '';
        const start = Math.max(0, stat.size - READ_TAIL_BYTES);
        const buf = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        const text = buf.toString('utf8');
        return start ? (text.indexOf('\n') >= 0 ? text.slice(text.indexOf('\n') + 1) : '') : text;
      });
    } catch {
      continue;
    }
    for (const raw of chunk.split(/\r?\n/).reverse()) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const line = trimmed.slice(0, Math.min(400, maxChars));
      const nextChars = chars + line.length + (picked.length ? 1 : 0);
      if (picked.length >= maxLines || (picked.length > 0 && nextChars > maxChars)) return picked.reverse().join('\n');
      picked.push(line);
      chars = nextChars;
    }
  }
  return picked.reverse().join('\n');
}
