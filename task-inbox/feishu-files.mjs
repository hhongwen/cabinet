import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isSensitivePath } from './readonly-workspace.mjs';

const MB = 1024 * 1024;
const TEXT = new Set(['.md', '.html', '.htm', '.txt', '.csv', '.json', '.xml', '.yaml', '.yml', '.svg']);
const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const BINARY = new Set(['.docx', '.pdf', '.xlsx', '.pptx', ...IMAGES]);
const textutil = '/usr/bin/textutil';

function fileName(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 120 || /[/\\]|\.\.|[\x00-\x1f\x7f-\x9f]/.test(name)
    || !(TEXT.has(path.extname(name).toLowerCase()) || BINARY.has(path.extname(name).toLowerCase()))) {
    throw new Error('文件名无效或格式不支持');
  }
  return path.basename(name);
}

function repoFile(repoDir, relative, limit) {
  if (!repoDir) throw new Error('仅允许开启源码读取的项目群发送 repo/ 内文件');
  const sensitive = rel => isSensitivePath(rel) || rel.split(/[\\/]/).some(part =>
    /^(?:\.repo-sync\.json|AGENTS\.md|STYLE\.md|\.env.*|\.agents|\.codex|\.claude)$/i.test(part));
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)
    || /[\\\x00-\x1f]/.test(relative) || relative.split('/').includes('..') || sensitive(relative)) {
    throw new Error('非法或敏感的 repo/ 文件路径');
  }
  const root = fs.realpathSync(repoDir);
  if (!fs.lstatSync(repoDir).isDirectory()) throw new Error('非法 repo/ 目录');
  const file = fs.realpathSync(path.resolve(repoDir, relative));
  const rel = path.relative(root, file);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || sensitive(rel)) {
    throw new Error('非法或敏感的 repo/ 文件路径');
  }
  const stat = fs.statSync(file);
  if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error('文件为空、超限或不是普通文件');
  return fs.readFileSync(file);
}

function generateDocx(text) {
  if (!fs.existsSync(textutil)) throw new Error('当前环境不支持直接生成 .docx，请改发 .html 或 .md');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-docx-'));
  try {
    const input = path.join(dir, 'input.html'), output = path.join(dir, 'output.docx');
    const html = /^\s*<(?:!doctype\b|[a-z][\w:-]*(?:\s|\/?>))/i.test(text) ? text
      : '<pre>' + text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</pre>';
    fs.writeFileSync(input, '<meta charset="utf-8">' + html, { mode: 0o600 });
    execFileSync(textutil, ['-convert', 'docx', '-format', 'html', '-noload', '-nostore', '-strip', '-output', output, input],
      { timeout: 10000, maxBuffer: MB, stdio: 'pipe' });
    return fs.readFileSync(output);
  } catch {
    throw new Error('生成 .docx 失败，请改发 .html 或 .md');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function prepareOutboundFile(action, { repoDir, sanitize }) {
  const name = fileName(sanitize(fileName(action.name), Infinity));
  const ext = path.extname(name).toLowerCase();
  const image = IMAGES.has(ext);
  const fromPath = action.path !== undefined;
  const base64 = action.encoding === 'base64';
  if (fromPath === (action.content !== undefined)) throw new Error('content 和 path 必须二选一');
  if (action.encoding !== undefined && !['utf8', 'base64'].includes(action.encoding)) throw new Error('无效 encoding');
  let bytes;
  let limit = (image || base64 ? 10 : fromPath ? 30 : 2) * MB;
  if (fromPath) {
    limit = (image ? 10 : 30) * MB;
    bytes = repoFile(repoDir, action.path, limit);
  } else {
    const { content } = action;
    if (typeof content !== 'string' || !content.length) throw new Error('文件内容为空或无效');
    if (base64) {
      if (content.length > Math.ceil(limit / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)
        || content.length % 4 === 1 || (content.includes('=') && content.length % 4)) {
        throw new Error('base64 内容无效或超过 10MB');
      }
      bytes = Buffer.from(content, 'base64');
      if (bytes.toString('base64').replace(/=+$/, '') !== content.replace(/=+$/, '')) throw new Error('无效 base64 内容');
    } else {
      if (BINARY.has(ext) && ext !== '.docx') throw new Error('该格式需传 base64 内容或改发 .html / .md / .csv');
      bytes = Buffer.from(content, 'utf8');
    }
  }
  if (!bytes.length || bytes.length > limit) throw new Error('文件内容为空或超过大小限制');
  if (TEXT.has(ext) || (!fromPath && !base64 && ext === '.docx')) {
    let text = sanitize(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), Infinity);
    if (ext === '.csv' && !text.startsWith('\uFEFF')) text = '\uFEFF' + text;
    bytes = Buffer.from(text, 'utf8');
    if (bytes.length > limit) throw new Error('文件内容超过大小限制');
    if (ext === '.docx') {
      bytes = generateDocx(text);
      limit = 30 * MB;
    }
  }
  if (!bytes.length || bytes.length > limit) throw new Error('文件内容为空或超过大小限制');
  if (BINARY.has(ext) && !image) {
    const signature = ext === '.pdf' ? bytes.subarray(0, 5).toString() === '%PDF-'
      : bytes.subarray(0, 4).toString('hex') === '504b0304';
    if (!signature) throw new Error('文件内容与二进制格式不符');
  }
  return { name, bytes, image };
}

export function safeAttachmentExtension(name) {
  const ext = path.extname(typeof name === 'string' ? name : '').toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

// Never extract archive entries to disk. Bound even the entries we do not read.
const OFFICE_TEXT = String.raw`
import re, sys, zipfile, xml.etree.ElementTree as ET
from pathlib import PurePosixPath
with zipfile.ZipFile(sys.argv[1]) as z:
    entries = z.infolist()
    if len(entries) > 200 or len(set(z.namelist())) != len(entries) or sum(i.file_size for i in entries) > 15 * 1024**2:
        raise ValueError('archive limit')
    for i in entries:
        p = PurePosixPath(i.filename)
        if i.file_size > 5 * 1024**2 or p.is_absolute() or '..' in p.parts or '\\' in i.filename or ':' in i.filename or i.flag_bits & 1:
            raise ValueError('unsafe entry')
    def xml(name):
        with z.open(name) as f:
            data = f.read(5 * 1024**2 + 1)
        if len(data) > 5 * 1024**2:
            raise ValueError('entry limit')
        text = data.decode('utf-8-sig')
        if re.search(r'<!\s*(?:DOCTYPE|ENTITY)', text, re.I):
            raise ValueError('unsafe XML')
        return ET.fromstring(text)
    def texts(node):
        return ''.join(t.text or '' for t in node.iter() if t.tag.split('}')[-1] == 't')
    def numbered(pattern):
        return sorted((n for n in z.namelist() if re.fullmatch(pattern, n)), key=lambda n: int(re.search(r'(\d+)\.xml$', n)[1]))
    remaining = 120 * 1024
    def emit(line):
        global remaining
        if remaining <= 0:
            return
        data = (line + '\n').encode('utf-8')[:remaining]
        sys.stdout.buffer.write(data)
        remaining -= len(data)
    if sys.argv[2] == '.docx':
        for p in xml('word/document.xml').iter():
            if remaining <= 0:
                break
            if p.tag.split('}')[-1] == 'p':
                emit(texts(p))
    elif sys.argv[2] == '.xlsx':
        shared = [texts(si) for si in xml('xl/sharedStrings.xml')] if 'xl/sharedStrings.xml' in z.namelist() else []
        for sheet in numbered(r'xl/worksheets/sheet\d+\.xml'):
            if remaining <= 0:
                break
            emit('Sheet ' + re.search(r'(\d+)\.xml$', sheet)[1])
            for row in xml(sheet).iter():
                if remaining <= 0:
                    break
                if row.tag.split('}')[-1] != 'row':
                    continue
                cells = []
                budget = remaining
                for c in row:
                    value = next((v.text or '' for v in c if v.tag.split('}')[-1] == 'v'), '')
                    if c.get('t') == 's':
                        value = shared[int(value)]
                    elif c.get('t') == 'inlineStr':
                        value = texts(c)
                    cells.append(value[:budget])
                    budget -= len(cells[-1]) + 1
                    if budget <= 0:
                        break
                emit('\t'.join(cells))
    else:
        for slide in numbered(r'ppt/slides/slide\d+\.xml'):
            if remaining <= 0:
                break
            emit('Slide ' + re.search(r'(\d+)\.xml$', slide)[1])
            for p in xml(slide).iter():
                if p.tag.split('}')[-1] == 'p':
                    emit(texts(p))
`;

export function extractAttachmentText(file, ext) {
  const options = { timeout: 5000, maxBuffer: 2 * MB, stdio: ['ignore', 'pipe', 'pipe'] };
  if (['.docx', '.xlsx', '.pptx'].includes(ext)) return execFileSync('python3', ['-c', OFFICE_TEXT, file, ext], options);
  if (['.doc', '.rtf'].includes(ext)) return execFileSync(textutil, ['-convert', 'txt', '-noload', '-nostore', '-stdout', file], options);
  if (ext === '.pdf') return execFileSync('pdftotext', [file, '-'], options);
  return null;
}
