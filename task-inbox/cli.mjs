#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore, PRIORITY_LABEL } from './core.mjs';
import { acquireDataLock } from './server.mjs';
import { restoreBundle } from './backup.mjs';

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const DATA_DIR = process.env.TASK_INBOX_DATA || path.join(os.homedir(), '.config', 'cabinet');
const core = createCore(DATA_DIR);

const argv = process.argv.slice(2);
const cmd = argv[0] || 'ls';
const flag = (name) => argv.includes(name);
const VALUE_FLAGS = new Set(['-p', '-c', '--project', '--category', '--priority', '--waive-review']);

function opt(name, short) {
  for (const n of [name, short].filter(Boolean)) {
    const i = argv.indexOf(n);
    if (i > -1 && argv[i + 1] && !argv[i + 1].startsWith('-')) return argv[i + 1];
  }
  return undefined;
}

function args() {
  const out = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('-')) {
      if (!a.includes('=') && VALUE_FLAGS.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function fmt(t) {
  const pr = PRIORITY_LABEL[t.priority] || t.priority;
  const marks = { todo: '  ', doing: '▶ ', done: '✓ ' };
  const dim = (s) => `\x1b[2m${s}\x1b[0m`;
  const bar = { p0: '\x1b[31m', p1: '\x1b[33m', p2: '\x1b[34m', p3: '\x1b[90m' }[t.priority] || '';
  const meta = [t.project !== '默认' ? t.project : '', t.category].filter(Boolean).join(' · ');
  const title = t.status === 'done' ? dim(t.title) : t.title;
  return `${marks[t.status] || '  '}${bar}${pr.padEnd(4)}\x1b[0m ${title}${meta ? dim('  ' + meta) : ''}`;
}

const usage = (msg) => { console.error('用法: ' + msg); process.exit(1); };

try {
  if (cmd === 'add' || cmd === 'a') {
    const title = args().join(' ').trim();
    if (!title) usage('node cli.mjs add "要做什么" [-p 项目] [--p0] [-c 类别]');
    const priority = ['--p0', '--p1', '--p2', '--p3'].find((k) => flag(k))?.slice(2) || opt('--priority') || 'p3';
    const t = core.add({
      title, project: opt('--project', '-p') || '默认', priority,
      category: opt('--category', '-c') || '', source: 'cli'
    });
    console.log(`已收下: ${t.title}   [${t.id}]`);
  } else if (cmd === 'ls' || cmd === 'list') {
    const status = flag('--todo') ? 'todo' : flag('--doing') ? 'doing' : flag('--done') ? 'done' : undefined;
    const archivedOnly = flag('--archived');
    const r = core.list({
      status, project: opt('--project', '-p'), category: opt('--category', '-c'),
      limit: opt('--limit', '-n'), include_archived: archivedOnly || undefined
    });
    if (archivedOnly) r.tasks = r.tasks.filter((t) => t.archived_at);
    if (flag('--json')) { console.log(JSON.stringify(r, null, 2)); process.exit(0); }

    const c = core.state().counts;
    console.log(r.tasks.length ? r.tasks.map(fmt).join('\n') : '（空）');
    console.log(`\n共 ${c.todo} 待办 / ${c.doing} 进行中 / ${c.done} 已完成`);
    if (archivedOnly) console.log('（以上是已归档任务，不计入上面的计数）');
  } else if (cmd === 'move' || cmd === 'mv') {
    const [id, status] = args();
    if (!id || !status) usage('node cli.mjs move <id> todo|doing|done');
    const t = core.move(id, status, opt('--waive-review'));
    console.log(`已移动: ${t.title} → ${status}`);
  } else if (cmd === 'done') {
    const [id] = args();
    if (!id) usage('node cli.mjs done <id>');
    console.log('已完成: ' + core.move(id, 'done', opt('--waive-review')).title);
  } else if (cmd === 'rm' || cmd === 'delete') {
    const [id] = args();
    if (!id) usage('node cli.mjs rm <id>');
    console.log('已删除: ' + core.remove(id).title);
  } else if (cmd === 'archive') {
    const days = core.loadSettings().archive_after_days;
    console.log(`已归档 ${core.archiveStale(days)} 条（阈值 ${days} 天）`);
  } else if (cmd === 'unarchive') {
    const [id] = args();
    if (!id) usage('node cli.mjs unarchive <id>');
    const t = core.patch(id, { archived_at: null });
    console.log(`已取回: ${t.title}（${t.status}）`);
  } else if (cmd === 'open' || cmd === 'url') {
    console.log('http://127.0.0.1:46001/');
  } else if (cmd === 'export') {
    const target = args()[0] || path.join(DATA_DIR, `export-${stamp()}.json`);
    const data = core.exportAll();
    fs.writeFileSync(target, JSON.stringify(data, null, 2), 'utf8');
    const msgs = data.tasks.reduce((n, t) => n + (t.messages || []).length, 0);
    console.log('已导出: ' + target);
    console.log(`  ${data.tasks.length} 个任务 / ${data.projects.length} 个项目 / ${msgs} 条消息（${(fs.statSync(target).size / 1024).toFixed(1)}KB）`);
  } else if (cmd === 'backup' || cmd === 'bak') {
    const target = args()[0] || path.join(DATA_DIR, `backup-${stamp()}.db`);
    const r = core.backupTo(target);
    console.log(`已备份: ${r.file}\n  大小: ${(r.bytes / 1024).toFixed(1)}KB`);
  } else if (cmd === 'backup-bundle' || cmd === 'bundle') {
    const target = args()[0] || path.join(DATA_DIR, `backup-bundle-${stamp()}`);
    const r = core.backupBundle(target);
    console.log(`已备份证据包: ${r.dir}`);
    console.log(`  DB + ${r.manifest.artifacts.length} 个证据 + ${r.manifest.files.length} 个附件或日志 / ${(r.bytes / 1024).toFixed(1)}KB（local-only，不上传）`);
  } else if (cmd === 'restore-bundle') {
    const source = args()[0];
    if (!source) throw new Error('用法: restore-bundle <备份目录> [--force]');
    let lock;
    try { lock = acquireDataLock(DATA_DIR); }
    catch (e) { throw new Error('数据目录被占用（先退出 Cabinet）: ' + e.message); }
    try {
      core.close();
      const r = restoreBundle({ bundleDir: source, dataDir: DATA_DIR, force: flag('--force') });
      console.log(`已恢复: ${r.db}\n  证据: ${r.artifacts} 个，附件或日志: ${r.files} 个`);
      if (r.manifest.version === 1) console.log('  此版本的备份包只包含已登记的证据。');
    } finally { lock.release(); }
  } else if (cmd === 'init') {
    let lock;
    try { lock = acquireDataLock(DATA_DIR); }
    catch (e) {
      console.error('数据目录被占用，不能初始化/迁移：' + e.message);
      console.error('先停止 Cabinet（stop.cmd / serve.cmd 对应的进程），再运行 init。');
      process.exit(1);
    }
    let r;
    try { r = core.init(); } finally { lock.release(); }
    console.log('数据目录已就绪: ' + core.dbFile);
    if (r.migration?.migrated) {
      console.log(`已从 tasks.json 迁移: ${r.migration.tasks} 个任务 / ${r.migration.messages} 条消息 / ${r.migration.projects} 个项目`);
      if (r.migration.backup) console.log('原文件已改名: ' + path.basename(r.migration.backup));
    } else if (r.migration?.reason) {
      console.log('迁移: ' + r.migration.reason);
    }
    console.log(`现有任务: ${core.count()} 条`);
  } else {
    console.log(`task-inbox

  add <标题> [-p 项目] [--p0..--p3] [-c 类别]   收一条
  ls [--todo|--doing|--done] [--archived] [--json]  看列表（默认不含归档）
  move <id> todo|doing|done                      换列
  done <id> [--waive-review <原因>]               标完成
  rm <id>                                        删除
  archive                                        手动跑一次自动归档
  unarchive <id>                                 从归档里取回
  init                                           初始化数据目录
  export [文件]                                  导成 tasks.json（给迁移/审阅用）
  backup [文件]                                  热备份成 .db（服务在跑也能备）
  backup-bundle [目录]                           备份 DB + 证据文件 + manifest
  restore-bundle <目录> [--force]                校验并恢复证据包（需先退出服务）
  open                                           打印看板地址

数据: ${core.dbFile}`);
  }
} catch (e) {
  console.error('错误: ' + e.message);
  process.exit(1);
}
