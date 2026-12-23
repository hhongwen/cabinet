import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createCore } from './core.mjs';
import { createClassifyQueue, createHandler, createTaskServices } from './server.mjs';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-generation-race-'));
const core = createCore(dataDir);
core.init();
try {
  const task = core.add({ title: 'Original title', text: 'Original requirement', priority: 'p3' });
  let release;
  const queue = createClassifyQueue(core, {
    _classifyMod: { createClassifier: () => ({
      classify: () => new Promise(resolve => { release = resolve; })
    }) }
  });
  const pending = queue.runOne(task.id);
  core.patch(task.id, { title: 'Manual title', priority: 'p1', payload: {text: 'new requirement'} });
  release({ title: 'Old response', priority:'p3', dev_ready:true });
  assert.equal(await pending, null);
  assert.equal(core.getTask(task.id).title, 'Manual title');
  assert.equal(core.getTask(task.id).priority, 'p1');
  assert.equal(core.getTask(task.id).classify_state, 'failed');
  const fresh = queue.runOne(task.id);
  release({ title: 'New response', priority:'p2', dev_ready:true });
  assert.equal((await fresh).title, 'New response');

  let complete, entered;
  const writer = { chat: () => {
    entered?.();
    return new Promise(resolve => { complete = resolve; });
  }};
  const handler = createHandler(core, { backend: writer, services: {} });
  const call = (url, body) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method:'POST', url, headers:{} });
    return new Promise((resolve,reject) => {
      let status;
      const res = { writeHead(n) { status=n; }, end(raw) { resolve({status, body:JSON.parse(raw)}); } };
      handler(req,res).catch(reject);
    });
  };
  const launch = async (url, body) => {
    let pending;
    const reached = new Promise(resolve => { entered=resolve; });
    pending = call(url,body);
    await Promise.race([reached, pending.then(result => {throw new Error('Unexpected early response '+JSON.stringify(result));})]);
    return { pending, finish: () => complete({ text:'Fixture generated brief', backend:'fake' }) };
  };
  const t2 = core.add({title:'Consensus race',text:'original'});
  const endpoint = '/api/tasks/'+t2.id+'/consensus';
  const a = await launch(endpoint,{});
  const newer = core.saveTaskContext(t2.id,{body:'user newer consensus',expectedVersion:0,source:'manual'});
  a.finish();
  assert.equal((await a.pending).status,409);
  assert.equal(core.getTaskContext(t2.id).version,newer.version);
  assert.equal(core.getTaskContext(t2.id).body,'user newer consensus');
  assert.equal(core.getTask(t2.id).brief,'');
  const b = await launch(endpoint,{});
  core.pushMessage(t2.id,{role:'user',text:'new clarification'});
  b.finish();
  assert.equal((await b.pending).status,409);
  const c = await launch(endpoint,{});
  c.finish();
  assert.equal((await c.pending).status,200);
  assert.equal(core.getTaskContext(t2.id).version,2);
  let finishChat;
  const task3=core.add({title:'Chat race',text:'original',priority:'p3'});
  const services=createTaskServices(core,{queue:{},chatFactory:()=>({reply:()=>new Promise(resolve=>{finishChat=resolve;})})});
  const reply=services.replyToTask({taskId:task3.id,text:'change the priority'});
  core.patch(task3.id,{priority:'p1'});
  finishChat({reply:'Proposed priority',patch:{priority:'p3'},gaps:[]});
  const late=await reply;
  assert.equal(late.body.conflict,true);
  assert.deepEqual(late.body.patch,{});
  assert.equal(core.getTask(task3.id).priority,'p1');
  console.log('Generation races: stale classification and stale consensus rejected; fresh results saved.');
} finally {
  core.close();
  fs.rmSync(dataDir,{recursive:true,force:true});
}
