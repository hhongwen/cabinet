// feishu-history.mjs — 飞书会话按月纯文本旁路归档，供 OpenCode 只读 grep/read 检索。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_LINE_TEXT = 4000;
const MAX_SENDER = 80;
const pad2 = n => String(n).padStart(2, '0');

function formatStamp(timestampMs) {
  const ms = Number(timestampMs);
  const d = Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date();
  const month = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  const stamp = `${month}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return { month, stamp };
}

function formatBody(text, resources) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_TEXT);
  const items = Array.isArray(resources) ? resources : [];
  if (!items.length) return clean;
  const labels = items.map(item => {
    const name = String(item?.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return item?.type === 'image' ? '［图片］' : name ? `［附件:${name}］` : '［附件］';
  }).join('');
  return clean ? `${clean} ${labels}` : labels;
}

export function appendFeishuHistory(sessionDir, { timestampMs, sender, text, resources } = {}) {
  const body = formatBody(text, resources);
  if (!sessionDir || !body) return false;
  const root = path.resolve(sessionDir);
  const historyDir = path.resolve(root, 'history');
  if (path.dirname(historyDir) !== root) throw new Error('历史归档目录越界');
  fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(historyDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('历史归档目录无效');
  if ((dirStat.mode & 0o777) !== 0o700) fs.chmodSync(historyDir, 0o700);
  const { month, stamp } = formatStamp(timestampMs);
  const file = path.join(historyDir, `${month}.md`);
  const who = String(sender || '群成员').replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_SENDER) || '群成员';
  const line = `[${stamp}] ${who}: ${body}\n`;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('历史归档文件无效');
    fs.writeFileSync(fd, line, 'utf8');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return true;
}

// Replace the directory entry, never truncate an existing inode (including hard links).
export function writeFeishuLedger(sessionDir, content) {
  const root = path.resolve(sessionDir);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('台账目录无效');
  const temp = path.join(root, '.ledger-' + randomUUID());
  try {
    fs.writeFileSync(temp, String(content), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, path.join(root, 'ledger.md'));
  } finally { fs.rmSync(temp, { force: true }); }
}

const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const READ_TAIL_BYTES = 64 * 1024;

export function readRecentFeishuHistory(sessionDir, { maxLines = 12, maxChars = 2400 } = {}) {
  if (!sessionDir || maxLines <= 0 || maxChars <= 0) return '';
  const root = path.resolve(sessionDir);
  const historyDir = path.resolve(root, 'history');
  if (path.dirname(historyDir) !== root) return '';
  let dirStat;
  try { dirStat = fs.lstatSync(historyDir); } catch { return ''; }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return '';
  let files;
  try {
    files = fs.readdirSync(historyDir).filter(name => MONTH_FILE.test(name)).sort().reverse().slice(0, 2);
  } catch { return ''; }
  const picked = [];
  let chars = 0;
  for (const name of files) {
    const file = path.join(historyDir, name);
    let fd;
    let chunk = '';
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size) continue;
      const start = Math.max(0, stat.size - READ_TAIL_BYTES);
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      chunk = buf.toString('utf8');
      if (start > 0) {
        const nl = chunk.indexOf('\n');
        chunk = nl >= 0 ? chunk.slice(nl + 1) : '';
      }
    } catch { continue; } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    const lines = chunk.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].slice(0, Math.min(400, maxChars));
      const nextChars = chars + line.length + (picked.length ? 1 : 0);
      if (picked.length >= maxLines || (picked.length > 0 && nextChars > maxChars)) {
        return picked.reverse().join('\n');
      }
      picked.push(line);
      chars = nextChars;
    }
  }
  return picked.reverse().join('\n');
}
