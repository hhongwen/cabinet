// CAB-EXP-001: real HTTP + isolated SQLite, no agent or live user data.
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createCore } from './core.mjs';
import { createHandler } from './server.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-pages-'));
const core = createCore(tmp);
core.init();
const server = http.createServer(createHandler(core));
try {
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/';
  const task = core.add({title:'分页测试', project:'甲'});
  const add = (taskId, question) => core.createDecision({taskId,question,
    options:[{id:'a',label:'甲'},{id:'b',label:'乙'}]});
  async function read(kind, n) {
    const all = [];
    let snapshot, suffix = '';
    do {
      const res = await fetch(url + kind + '/open' + suffix);
      assert.equal(res.status,200);
      const page = await res.json();
      const rows = page[kind === 'reviews' ? 'reviews' : 'items'];
      assert.equal(rows.length, Math.min(200,n-all.length));
      all.push(...rows);
      assert.equal(page.total,n);
      assert.ok(page.snapshot && typeof page.snapshot === 'string');
      snapshot ??= page.snapshot;
      assert.equal(page.snapshot,snapshot);
      assert.equal(page.nextOffset,all.length < n ? all.length : null);
      suffix = '?offset=' + all.length + '&snapshot=' + encodeURIComponent(snapshot);
    } while (all.length < n);
    assert.equal(new Set(all.map(x=>x.id)).size,n);
    assert.ok(all.every(x=>x.task_id === task.id));
    console.log(kind,n,'OK');
    return {all,snapshot};
  }
  let count = 0;
  for (const n of [0,199,200,201,1000]) {
    while (count < n) add(task.id,'问题'+count++);
    await read('decisions',n);
  }
  const before = await fetch(url+'decisions/open').then(r=>r.json());
  add(task.id,' 问题 0 ');
  const stale = await fetch(url+'decisions/open?offset=200&snapshot='+encodeURIComponent(before.snapshot));
  assert.equal(stale.status,409);
  for (const [col,val] of [['status','done'],['archived_at',new Date().toISOString()],['merged_into',task.id]]) {
    const t = core.add({title:col,project:'乙'});
    add(t.id,col);
    core.createReviewCase({taskId:t.id});
    core.conn().run('UPDATE tasks SET '+col+'=? WHERE id=?',[val,t.id]);
  }
  const {all} = await read('decisions',1000);
  assert.equal(all.find(x=>x.duplicate_count===2)?.source_ids.length,2);
  for (let i=0;i<1000;i++) core.createReviewCase({taskId:task.id});
  await read('reviews',1000);
  console.log('snapshot, duplicate, excluded tasks OK');
} finally {
  server.close();
  core.close();
  fs.rmSync(tmp,{recursive:true,force:true});
}
