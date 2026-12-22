import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAttachment } from './attachment-paths.mjs';
import { createClassifier } from './classify.mjs';
import { createChat } from './chat.mjs';
import { createBriefWriter } from './brief.mjs';
import { requirementHash } from './verification.mjs';
import { createCore } from './core.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-attachment-paths-'));
const core = createCore(path.join(tmp, 'data'));
const marker = 'OUTSIDE_PRIVATE_FIXTURE';
const inputs = [];
const backend = { async chat(input) {
  inputs.push(input);
  return { text: '{"title":"测试","priority":"p2","reply":"测试","patch":{}}' };
} };
try {
  core.init();
  const valid = core.saveFile('data:text/plain;base64,' + Buffer.from('ALLOWED_ATTACHMENT_FIXTURE').toString('base64'), 'note.txt');
  const validImage = core.saveImage('data:image/png;base64,' + Buffer.from('allowed-image-fixture').toString('base64'));
  const outside = path.join(tmp, 'outside.txt');
  const outsideImage = path.join(tmp, 'outside.png');
  fs.writeFileSync(outside, marker);
  fs.writeFileSync(outsideImage, marker);
  const sameBasenameOutside = path.join(tmp, valid.name);
  fs.writeFileSync(sameBasenameOutside, marker);
  const opts = { backend, filesDir: core.filesDir, imagesDir: core.imagesDir };
  const validRefs = [valid.name, valid.path, valid, 'files/' + valid.name, { url: '/files/' + valid.name }];
  for (const ref of validRefs) assert.equal(resolveAttachment(ref, core.filesDir), valid.path);
  assert.equal(resolveAttachment(validImage, core.imagesDir), validImage.path);
  const invalidFiles = [outside, sameBasenameOutside, '../outside.txt', { path: outside, name: valid.name }, 'https://example.invalid/note.txt', '../files/' + valid.name];
  const invalidImages = [outsideImage, '../outside.png', { path: outsideImage, name: validImage.name }];
  let symlinkFile, symlinkImage;
  // Windows may prohibit unprivileged symlinks; exercise on all systems that support them.
  try {
    symlinkFile = path.join(core.filesDir, 'link.txt');
    symlinkImage = path.join(core.imagesDir, 'link.png');
    fs.symlinkSync(outside, symlinkFile);
    fs.symlinkSync(outsideImage, symlinkImage);
    invalidFiles.push(symlinkFile);
    invalidImages.push(symlinkImage);
    assert.equal(core.filePath('link.txt'), null);
    assert.equal(core.imagePath('link.png'), null);
    // The storage directory itself cannot redirect new uploads outside.
    const redirected = createCore(path.join(tmp, 'redirected'));
    try {
      redirected.init();
      const target = path.join(tmp, 'outside-folder');
      fs.mkdirSync(target);
      fs.symlinkSync(target, redirected.filesDir, 'dir');
      fs.symlinkSync(target, redirected.imagesDir, 'dir');
      assert.throws(() => redirected.saveFile('data:text/plain;base64,WA==', 'x.txt'));
      assert.throws(() => redirected.saveImage('data:image/png;base64,WA=='));
      assert.deepEqual(fs.readdirSync(target), []);
    } finally { redirected.close(); }
  } catch (err) {
    if (process.platform !== 'win32' || !['EPERM','EACCES'].includes(err.code)) throw err;
  }
  for (const ref of invalidFiles) assert.equal(resolveAttachment(ref, core.filesDir), null);
  for (const ref of invalidImages) assert.equal(resolveAttachment(ref, core.imagesDir), null);
  assert.equal(resolveAttachment(outside, ''), null);
  assert.equal(core.filePath('../' + valid.name), null);
  const task = {
    id:'fixture', title:'附件路径隔离', status:'todo', priority:'p2', project:'默认',
    category:'开发', payload:{text:'测试', files:[valid,...invalidFiles], images:[validImage,...invalidImages]}
  };
  await createClassifier(opts).classify({ title:task.title, files:task.payload.files, images:task.payload.images });
  await createChat(opts).reply({ task, thread:[], userText:'测试', projects:[], files:task.payload.files, images:task.payload.images });
  await createBriefWriter(opts).write({task});
  assert.equal(inputs.length, 3);
  for (const request of inputs) {
    assert.ok(request.text.includes('ALLOWED_ATTACHMENT_FIXTURE'));
    assert.ok(!request.text.includes(marker));
    assert.deepEqual(request.images, [validImage.path]);
  }

  const project = {name:'默认', dirs:[]};
  const hash = requirementHash(task, project, opts);
  fs.writeFileSync(outside, 'changed private outside');
  fs.writeFileSync(outsideImage, 'changed private outside image');
  fs.writeFileSync(sameBasenameOutside, 'changed outside same basename');
  assert.equal(requirementHash(task, project, opts), hash, 'outside file edits must not affect requirement hash');
  fs.writeFileSync(valid.path, 'changed allowed');
  assert.notEqual(requirementHash(task, project, opts), hash, 'managed attachment edits must affect requirement hash');
  const hostile = core.add({title:'hostile delete', files:[sameBasenameOutside, '../files/' + valid.name]});
  assert.equal(core.remove(hostile.id).removedFiles.length, 0);
  assert.ok(fs.existsSync(valid.path));
  const ordinary = core.add({title:'valid delete', files:[valid]});
  assert.equal(core.remove(ordinary.id).removedFiles.length, 1);
  assert.ok(!fs.existsSync(valid.path));
  console.log('附件隔离通过：分类/聊天/需求说明、需求 hash、下载解析、删除');
} finally {
  core.close();
  fs.rmSync(tmp, { recursive:true, force:true });
}
