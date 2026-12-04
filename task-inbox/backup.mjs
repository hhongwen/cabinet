// backup.mjs —— 本地证据包的校验与恢复
//
// 备份包 = tasks.db + data/<artifact path> + manifest.json。
// 恢复前先逐项校验 DB 与每个 artifact 的 sha256/大小；不一致直接拒绝，
// 不把半套材料恢复成一个看起来能用的库。这里只做本地文件操作，不发网络。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function safeRel(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (!p || p.startsWith('/') || p.split('/').some((x) => x === '..' || x === '')) {
    throw new Error('备份内路径非法: ' + rel);
  }
  return p;
}

export function inspectBundle(bundleDir) {
  const dir = path.resolve(String(bundleDir || ''));
  const manifestFile = path.join(dir, 'manifest.json');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); }
  catch (e) { throw new Error('备份 manifest 读不了: ' + e.message); }
  if (!manifest || manifest.version !== 1) throw new Error('不支持的备份版本');
  if (manifest.privacy && manifest.privacy !== 'local-only') {
    throw new Error('备份隐私标记不兼容: ' + manifest.privacy);
  }
  const dbFile = path.join(dir, String(manifest.db?.file || 'tasks.db'));
  if (!fs.existsSync(dbFile)) throw new Error('备份数据库不存在');
  if (sha256File(dbFile) !== manifest.db.sha256) throw new Error('备份数据库 hash 不匹配');
  for (const a of manifest.artifacts || []) {
    const rel = safeRel(a.path);
    const file = path.join(dir, 'data', ...rel.split('/'));
    if (!fs.existsSync(file)) throw new Error('备份证据缺失: ' + rel);
    const st = fs.statSync(file);
    if (st.size !== Number(a.bytes) || sha256File(file) !== a.sha256) {
      throw new Error('备份证据 hash 不匹配: ' + rel);
    }
  }
  return { dir, manifest, dbFile };
}

export function restoreBundle({ bundleDir, dataDir, force = false } = {}) {
  const { dir, manifest, dbFile } = inspectBundle(bundleDir);
  const target = path.resolve(String(dataDir || ''));
  if (!target) throw new Error('缺少恢复目标目录');
  const targetDb = path.join(target, 'tasks.db');
  if (fs.existsSync(targetDb) && !force) {
    throw new Error('目标已有 tasks.db，拒绝覆盖；确认后传 force=true');
  }
  fs.mkdirSync(target, { recursive: true });
  // 先恢复证据，再替换 DB：DB 是引用入口，最后落地最不容易出现「库能打开但证据没到」。
  for (const a of manifest.artifacts || []) {
    const rel = safeRel(a.path);
    const src = path.join(dir, 'data', ...rel.split('/'));
    const dest = path.join(target, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  const tmp = targetDb + '.restore-tmp-' + Date.now();
  fs.copyFileSync(dbFile, tmp);
  if (force) {
    for (const extra of ['tasks.db-wal', 'tasks.db-shm']) {
      try { fs.unlinkSync(path.join(target, extra)); } catch { /* 没有就算了 */ }
    }
  }
  fs.renameSync(tmp, targetDb);
  return { restored: true, artifacts: (manifest.artifacts || []).length, db: targetDb, manifest };
}
