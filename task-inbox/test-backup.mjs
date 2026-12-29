// test-backup.mjs —— 1B-1 E4：证据包备份、归档、删除与恢复
import fs from 'node:fs';
import path from 'node:path';
import { createCore } from './core.mjs';
import { inspectBundle, restoreBundle } from './backup.mjs';
import { createSuite, mkTmp, rmDir, writeFiles } from './test-helpers.mjs';

const { ok, eq, throws, section, done } = createSuite();
const tmp = mkTmp('ti-backup-');
const data = path.join(tmp, 'data');
const bundle = path.join(tmp, 'bundle');
const restored = path.join(tmp, 'restored');
writeFiles(data, { 'sessions/ev.jsonl': '{"type":"text","text":"ok"}\n' });
const core = createCore(data);
core.init();
const task = core.add({ title: '证据备份任务', project: 'Cabinet' });
const art = core.addArtifact({
  taskId: task.id, sourceKind: 'turn', sourceId: 'turn_1', kind: 'events',
  path: 'sessions/ev.jsonl', mediaType: 'application/x-ndjson'
});

section('1. 归档不删证据');
core.patch(task.id, { archived_at: new Date().toISOString() });
ok('归档后证据行还在', !!core.getArtifact(art.id));
ok('归档后证据文件还在', fs.existsSync(core.artifactPath(art.id)));

section('2. 备份包');
const b = core.backupBundle(bundle);
eq('manifest 标记 local-only', b.manifest.privacy, 'local-only');
eq('manifest 有 1 个证据', b.manifest.artifacts.length, 1);
ok('DB 文件存在', fs.existsSync(path.join(bundle, 'tasks.db')));
ok('证据文件存在', fs.existsSync(path.join(bundle, 'data/sessions/ev.jsonl')));
eq('校验返回证据数', inspectBundle(bundle).manifest.artifacts.length, 1);

section('3. 篡改证据必须拒绝恢复');
fs.appendFileSync(path.join(bundle, 'data/sessions/ev.jsonl'), 'tampered\n', 'utf8');
throws('hash 不一致拒绝恢复', () => restoreBundle({ bundleDir: bundle, dataDir: restored }), /hash/);
ok('失败时没有写出目标 DB', !fs.existsSync(path.join(restored, 'tasks.db')));

section('4. 完整恢复');
const clean = path.join(tmp, 'clean-bundle');
core.backupBundle(clean);
eq('恢复证据数', restoreBundle({ bundleDir: clean, dataDir: restored }).artifacts, 1);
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

section('5. 删除任务同时清证据文件');
const tDel = core.add({ title: '删除证据任务', project: 'Cabinet' });
writeFiles(data, { 'sessions/del.jsonl': 'delete me\n' });
const aDel = core.addArtifact({ taskId: tDel.id, sourceKind: 'turn', sourceId: 'turn_del', kind: 'events', path: 'sessions/del.jsonl' });
const delFile = core.artifactPath(aDel.id);
core.remove(tDel.id);
ok('删任务清证据文件', !fs.existsSync(delFile));
eq('证据行已级联删除', core.getArtifact(aDel.id), null);

section('6. 删除会话清该 Turn 的证据');
const tSess = core.add({ title: '删除会话证据', project: 'Cabinet' });
const s = core.createSession({ taskId: tSess.id, role: 'dev', agent: 'opencode', workingDirectory: data });
const turn = core.startTurn(s.id, '一轮');
writeFiles(data, { 'sessions/sess.jsonl': 'session evidence\n' });
const aSess = core.addArtifact({ taskId: tSess.id, sourceKind: 'turn', sourceId: turn.id, kind: 'events', path: 'sessions/sess.jsonl' });
const sessFile = core.artifactPath(aSess.id);
core.finishTurn(turn.id, { status: 'completed', resultText: 'done' });
core.deleteSession(s.id);
ok('删会话清证据文件', !fs.existsSync(sessFile));
eq('证据行已删除', core.getArtifact(aSess.id), null);

section('7. 附件、对话、未登记事件和外部会话恢复');
const source = path.join(tmp, 'portable-original');
const target = path.join(tmp, 'portable-restored');
const pkgPath = path.join(tmp, 'portable-bundle');
const sc = createCore(source);
sc.init();
const file = sc.saveFile('data:text/plain;base64,dGFzayBmaWxl', 'input.txt');
const image = sc.saveImage('data:image/png;base64,aW1hZ2U=');
const card = sc.add({ title: '包含附件', files: [file.path] });
sc.pushMessage(card.id, { role: 'user', text: '附图', attachments: { images: [image.path] } });
const ps = sc.createSession({ taskId: card.id, role: 'dev', agent: 'opencode', workingDirectory: source });
sc.bindExternalSession(ps.id, 'external-opencode');
const unfinished = sc.startTurn(ps.id, '继续');
writeFiles(source, { 'sessions/unfinished.jsonl': '{"type":"step_start"}\n' });
sc.markTurnRunning(unfinished.id, { eventsFile: 'sessions/unfinished.jsonl' });
eq('备份对话和任务的附件以及未登记事件', sc.backupBundle(pkgPath).manifest.files.length, 3);
sc.close();

fs.renameSync(source, source + '-unavailable');
restoreBundle({ bundleDir: pkgPath, dataDir: target });
const rec = createCore(target);
rec.init();
eq('任务附件引用便携', rec.getTask(card.id).payload.files, [file.name]);
eq('附件在恢复目录可读', fs.readFileSync(rec.filePath(file.name), 'utf8'), 'task file');
eq('对话图片引用便携', rec.listMessages(card.id)[0].attachments.images, [image.name]);
eq('图片在恢复目录可读', fs.readFileSync(rec.imagePath(image.name), 'utf8'), 'image');
ok('未登记事件可回查', fs.existsSync(path.join(target, 'sessions/unfinished.jsonl')));
eq('外部会话待核对', rec.getSession(ps.id).status, 'unknown');
eq('外部会话 ID 保留', rec.getSession(ps.id).external_session_id, 'external-opencode');
rec.close();

fs.appendFileSync(path.join(pkgPath, 'data', 'files', file.name), 'changed');
throws('篡改普通附件也拒绝恢复', () => restoreBundle({ bundleDir: pkgPath, dataDir: target, force: true }), /hash/);
eq('拒绝后已有恢复仍完好', fs.readFileSync(path.join(target, 'files', file.name), 'utf8'), 'task file');

done(() => { core.close(); rmDir(tmp); });
