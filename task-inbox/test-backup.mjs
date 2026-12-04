// test-backup.mjs —— 1B-1 E4：证据包备份、归档、删除与恢复
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';
import { inspectBundle, restoreBundle } from './backup.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-backup-'));
const data = path.join(tmp, 'data');
const bundle = path.join(tmp, 'bundle');
const restored = path.join(tmp, 'restored');
fs.mkdirSync(data, { recursive: true });
const core = createCore(data);
core.init();
const task = core.add({ title: '证据备份任务', project: 'Cabinet' });
fs.mkdirSync(path.join(data, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(data, 'sessions/ev.jsonl'), '{"type":"text","text":"ok"}\n', 'utf8');
const art = core.addArtifact({
  taskId: task.id, sourceKind: 'turn', sourceId: 'turn_1', kind: 'events',
  path: 'sessions/ev.jsonl', mediaType: 'application/x-ndjson'
});

console.log('\n=== 1. 归档不删证据 ===');
{
  core.patch(task.id, { archived_at: new Date().toISOString() });
  ok('归档后证据行还在', !!core.getArtifact(art.id));
  ok('归档后证据文件还在', fs.existsSync(core.artifactPath(art.id)));
}

console.log('\n=== 2. 备份包 ===');
{
  const b = core.backupBundle(bundle);
  eq('manifest 标记 local-only', b.manifest.privacy, 'local-only');
  eq('manifest 有 1 个证据', b.manifest.artifacts.length, 1);
  ok('DB 文件存在', fs.existsSync(path.join(bundle, 'tasks.db')));
  ok('证据文件存在', fs.existsSync(path.join(bundle, 'data/sessions/ev.jsonl')));
  const inspected = inspectBundle(bundle);
  eq('校验返回证据数', inspected.manifest.artifacts.length, 1);
}

console.log('\n=== 3. 篡改证据必须拒绝恢复 ===');
{
  fs.appendFileSync(path.join(bundle, 'data/sessions/ev.jsonl'), 'tampered\n', 'utf8');
  let err = null;
  try { restoreBundle({ bundleDir: bundle, dataDir: restored }); } catch (e) { err = e.message; }
  ok('hash 不一致拒绝恢复', !!err && /hash/.test(err), String(err));
  ok('失败时没有写出目标 DB', !fs.existsSync(path.join(restored, 'tasks.db')));
}

console.log('\n=== 4. 完整恢复 ===');
{
  // 重建一个未篡改的包
  const clean = path.join(tmp, 'clean-bundle');
  core.backupBundle(clean);
  const r = restoreBundle({ bundleDir: clean, dataDir: restored });
  eq('恢复证据数', r.artifacts, 1);
  ok('恢复 DB 存在', fs.existsSync(path.join(restored, 'tasks.db')));
  ok('恢复证据文件存在', fs.existsSync(path.join(restored, 'sessions/ev.jsonl')));
  const c2 = createCore(restored);
  c2.init();
  const t2 = c2.getTask(task.id);
  ok('恢复后任务还在', !!t2);
  eq('恢复后仍归档', !!t2.archived_at, true);
  const a2 = c2.getArtifact(art.id);
  ok('恢复后证据行还在', !!a2);
  eq('恢复后证据 hash 一致', a2.sha256, art.sha256);
  c2.close();
}

console.log('\n=== 5. 删除任务同时清证据文件 ===');
{
  const t = core.add({ title: '删除证据任务', project: 'Cabinet' });
  fs.writeFileSync(path.join(data, 'sessions/del.jsonl'), 'delete me\n', 'utf8');
  const a = core.addArtifact({ taskId: t.id, sourceKind: 'turn', sourceId: 'turn_del',
    kind: 'events', path: 'sessions/del.jsonl' });
  const file = core.artifactPath(a.id);
  core.remove(t.id);
  ok('删任务清证据文件', !fs.existsSync(file));
  eq('证据行已级联删除', core.getArtifact(a.id), null);
}

console.log('\n=== 6. 删除会话清该 Turn 的证据 ===');
{
  const t = core.add({ title: '删除会话证据', project: 'Cabinet' });
  const s = core.createSession({ taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: data });
  const turn = core.startTurn(s.id, '一轮');
  fs.writeFileSync(path.join(data, 'sessions/sess.jsonl'), 'session evidence\n', 'utf8');
  const a = core.addArtifact({ taskId: t.id, sourceKind: 'turn', sourceId: turn.id,
    kind: 'events', path: 'sessions/sess.jsonl' });
  const file = core.artifactPath(a.id);
  core.finishTurn(turn.id, { status: 'completed', resultText: 'done' });
  core.deleteSession(s.id);
  ok('删会话清证据文件', !fs.existsSync(file));
  eq('证据行已删除', core.getArtifact(a.id), null);
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
