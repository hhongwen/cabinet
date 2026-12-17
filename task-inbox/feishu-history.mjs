// feishu-history.mjs — 飞书会话按月纯文本旁路归档，供 OpenCode 只读 grep/read 检索。
import fs from 'node:fs';
import path from 'node:path';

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
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('历史归档文件无效');
    fs.writeFileSync(fd, line, 'utf8');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return true;
}
