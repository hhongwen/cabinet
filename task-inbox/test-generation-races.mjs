import assert from 'node:assert/strict';
import { createClassifyQueue, createHandler, createTaskServices } from './server.mjs';
import { memHttp, openCore } from './test-helpers.mjs';

const { core, cleanup } = openCore('cabinet-generation-race-');
try {
  const task = core.add({ title: 'Original title', text: 'Original requirement', priority: 'p3' });
  let release;
  const queue = createClassifyQueue(core, {
    _classifyMod: { createClassifier: () => ({ classify: () => new Promise(r => { release = r; }) }) }
  });
  const pending = queue.runOne(task.id);
  core.patch(task.id, { title: 'Manual title', priority: 'p1', payload: { text: 'new requirement' } });
  release({ title: 'Old response', priority: 'p3', dev_ready: true });
  assert.equal(await pending, null);
  assert.deepEqual(
    [core.getTask(task.id).title, core.getTask(task.id).priority, core.getTask(task.id).classify_state],
    ['Manual title', 'p1', 'failed']
  );
  const fresh = queue.runOne(task.id);
  release({ title: 'New response', priority: 'p2', dev_ready: true });
  assert.equal((await fresh).title, 'New response');

  let complete, entered;
  const handler = createHandler(core, {
    backend: { chat: () => { entered?.(); return new Promise(r => { complete = r; }); } }, services: {}
  });
  const launch = async (url, body) => {
    const reached = new Promise(r => { entered = r; });
    const req = memHttp(handler, 'POST', url, body);
    await Promise.race([reached, req.then(r => { throw new Error('Unexpected early response ' + JSON.stringify(r)); })]);
    return { pending: req, finish: () => complete({ text: 'Fixture generated brief', backend: 'fake' }) };
  };
  const t2 = core.add({ title: 'Consensus race', text: 'original' });
  const endpoint = `/api/tasks/${t2.id}/consensus`;
  const a = await launch(endpoint, {});
  const newer = core.saveTaskContext(t2.id, { body: 'user newer consensus', expectedVersion: 0, source: 'manual' });
  a.finish();
  assert.equal((await a.pending).status, 409);
  assert.deepEqual(
    [core.getTaskContext(t2.id).version, core.getTaskContext(t2.id).body, core.getTask(t2.id).brief],
    [newer.version, 'user newer consensus', '']
  );
  const b = await launch(endpoint, {});
  core.pushMessage(t2.id, { role: 'user', text: 'new clarification' });
  b.finish();
  assert.equal((await b.pending).status, 409);
  const c = await launch(endpoint, {});
  c.finish();
  assert.equal((await c.pending).status, 200);
  assert.equal(core.getTaskContext(t2.id).version, 2);

  let finishChat;
  const task3 = core.add({ title: 'Chat race', text: 'original', priority: 'p3' });
  const services = createTaskServices(core, {
    queue: {}, chatFactory: () => ({ reply: () => new Promise(r => { finishChat = r; }) })
  });
  const reply = services.replyToTask({ taskId: task3.id, text: 'change the priority' });
  core.patch(task3.id, { priority: 'p1' });
  finishChat({ reply: 'Proposed priority', patch: { priority: 'p3' }, gaps: [] });
  const late = await reply;
  assert.deepEqual([late.body.conflict, late.body.patch, core.getTask(task3.id).priority], [true, {}, 'p1']);
  console.log('Generation races: stale classification and stale consensus rejected; fresh results saved.');
} finally {
  cleanup();
}
