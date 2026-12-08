// 本地备份包的校验与恢复。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openSqlite } from './storage.mjs';

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function safeRel(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (!p || p.includes(':') || p.split('/').some(x => !x || x === '.' || x === '..')) {
    throw new Error('备份内路径非法: ' + rel);
  }
  return p;
}

function attachmentPath(ref, folder) {
  const value = typeof ref === 'string' ? ref : (ref?.path || ref?.url || ref?.name || '');
  const raw = String(value).replace(/\\/g, '/');
  if (!raw || /^(https?:|data:|blob:)/i.test(raw)) return null;
  const name = path.posix.basename(raw);
  if (!name || name === '..' || name === '.') return null;
  if (raw.includes('/') && path.posix.basename(path.posix.dirname(raw)) !== folder) return null;
  return safeRel(folder + '/' + name);
}

function mapAttachments(db, convert) {
  for (const [table, column] of [['tasks', 'payload'], ['messages', 'attachments']]) {
    const rows = db.all('SELECT id, ' + column + ' AS body FROM ' + table + ' WHERE ' + column + ' IS NOT NULL');
    for (const row of rows) {
      let body;
      try { body = JSON.parse(row.body); }
      catch { continue; }
      if (!body || typeof body !== 'object') continue;
      let changed = false;
      for (const folder of ['files', 'images']) {
        if (!Array.isArray(body[folder])) continue;
        body[folder] = body[folder].map(ref => {
          const rel = attachmentPath(ref, folder);
          const next = rel ? convert(ref, rel) : ref;
          changed ||= next !== ref;
          return next;
        });
      }
      if (changed) db.run('UPDATE ' + table + ' SET ' + column + ' = ? WHERE id = ?', [JSON.stringify(body), row.id]);
    }
  }
}

export function bundleReferences(db) {
  const files = new Set();
  mapAttachments(db, (ref, rel) => { files.add(rel); return ref; });
  for (const table of ['session_turns', 'verifications']) {
    for (const { events_file } of db.all('SELECT events_file FROM ' + table + ' WHERE events_file IS NOT NULL')) {
      if (events_file) files.add(safeRel(events_file));
    }
  }
  return files;
}

export function inspectBundle(bundleDir) {
  const dir = path.resolve(String(bundleDir || ''));
  const manifestFile = path.join(dir, 'manifest.json');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); }
  catch (e) { throw new Error('备份 manifest 读不了: ' + e.message); }
  if (!manifest || ![1, 2].includes(manifest.version)) throw new Error('不支持的备份版本');
  if (manifest.privacy && manifest.privacy !== 'local-only') {
    throw new Error('备份隐私标记不兼容: ' + manifest.privacy);
  }
  if (!manifest.db || manifest.db.file !== 'tasks.db') throw new Error('备份数据库路径非法');
  const dbFile = path.join(dir, manifest.db.file);
  if (!fs.existsSync(dbFile) || !fs.lstatSync(dbFile).isFile()) throw new Error('备份数据库不存在');
  if (sha256File(dbFile) !== manifest.db.sha256) throw new Error('备份数据库 hash 不匹配');
  const entries = [...(manifest.artifacts || []), ...(manifest.files || [])];
  const bundleData = path.join(dir, 'data');
  if (entries.length && !fs.lstatSync(bundleData).isDirectory()) throw new Error('备份数据目录无效');
  const dataRoot = entries.length ? fs.realpathSync(bundleData) + path.sep : '';
  for (const a of entries) {
    const rel = safeRel(a.path);
    const file = path.join(dir, 'data', ...rel.split('/'));
    if (!fs.existsSync(file)) throw new Error('备份文件缺失: ' + rel);
    const st = fs.lstatSync(file);
    if (!st.isFile() || !fs.realpathSync(file).startsWith(dataRoot)
      || st.size !== Number(a.bytes) || sha256File(file) !== a.sha256) {
      throw new Error('备份文件 hash 不匹配: ' + rel);
    }
  }
  if (manifest.version === 2) {
    const snapshot = openSqlite(dbFile);
    try {
      const paths = new Set(entries.map(entry => safeRel(entry.path)));
      const expected = bundleReferences(snapshot);
      for (const artifact of snapshot.all('SELECT path FROM artifacts')) expected.add(safeRel(artifact.path));
      for (const rel of expected) {
        if (!paths.has(rel)) throw new Error('备份清单缺少文件: ' + rel);
      }
    } finally { snapshot.close(); }
  }
  return { dir, manifest, dbFile, entries };
}

export function restoreBundle({ bundleDir, dataDir, force = false } = {}) {
  const { dir, manifest, dbFile, entries } = inspectBundle(bundleDir);
  if (!dataDir) throw new Error('缺少恢复目标目录');
  const target = path.resolve(String(dataDir));
  const targetDb = path.join(target, 'tasks.db');
  if (fs.existsSync(targetDb) && !force) {
    throw new Error('目标已有 tasks.db，拒绝覆盖；确认后传 force=true');
  }
  fs.mkdirSync(target, { recursive: true });
  const staging = fs.mkdtempSync(path.join(target, '.restore-'));
  const changed = [];
  let cleanup = true;
  try {
    const paths = new Map(entries.map(entry => [safeRel(entry.path), entry]));
    for (const [rel, entry] of paths) {
      const top = rel.split('/')[0];
      if (['tasks.db', 'tasks.db-wal', 'tasks.db-shm', 'server.lock'].includes(top)) {
        throw new Error('备份文件不能覆盖运行时文件: ' + rel);
      }
      const copy = path.join(staging, 'files', rel);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.copyFileSync(path.join(dir, 'data', rel), copy);
      if (sha256File(copy) !== entry.sha256) throw new Error('备份文件在恢复时变化: ' + rel);
    }
    const stagedDb = path.join(staging, 'tasks.db');
    fs.copyFileSync(dbFile, stagedDb);
    if (sha256File(stagedDb) !== manifest.db.sha256) throw new Error('备份数据库在恢复时变化');
    const db = openSqlite(stagedDb);
    try {
      db.tx(() => {
        mapAttachments(db, (ref, rel) => {
          if (!paths.has(rel)) return ref;
          const name = path.posix.basename(rel);
          return typeof ref === 'string' ? name : { ...ref, path: name };
        });
        db.run("UPDATE agent_sessions SET status = 'unknown' WHERE external_session_id IS NOT NULL");
      });
    } finally { db.close(); }

    // 先提交文件，最后替换引用它们的数据库，失败则恢复已经替换的文件。
    function install(rel, source) {
      const dest = path.join(target, rel);
      let parent = target;
      for (const part of rel.split('/').slice(0, -1)) {
        parent = path.join(parent, part);
        if (!fs.existsSync(parent)) fs.mkdirSync(parent);
        if (!fs.lstatSync(parent).isDirectory()) throw new Error('恢复路径不是普通目录: ' + parent);
      }
      const existing = fs.existsSync(dest);
      const saved = path.join(staging, 'previous-' + changed.length);
      if (existing) {
        if (!fs.lstatSync(dest).isFile()) throw new Error('恢复目标存在非普通文件: ' + dest);
        fs.renameSync(dest, saved);
      }
      changed.push({ dest, saved: existing ? saved : null });
      if (source) fs.renameSync(source, dest);
    }
    for (const rel of paths.keys()) install(rel, path.join(staging, 'files', rel));
    for (const extra of ['tasks.db-wal', 'tasks.db-shm']) install(extra, null);
    install('tasks.db', stagedDb);
    return { restored: true, artifacts: (manifest.artifacts || []).length,
      files: (manifest.files || []).length, db: targetDb, manifest };
  } catch (e) {
    try {
      for (const { dest, saved } of changed.reverse()) {
        fs.rmSync(dest, { force: true });
        if (saved) fs.renameSync(saved, dest);
      }
    } catch (rollbackError) {
      cleanup = false;
      throw new Error('恢复回滚失败，原文件保存在 ' + staging + '：' + rollbackError.message, { cause: e });
    }
    throw e;
  } finally {
    if (cleanup) fs.rmSync(staging, { recursive: true, force: true });
  }
}
