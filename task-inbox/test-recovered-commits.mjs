import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openRuntime } from './runtime.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cabinet-recovered-http-')));
const parent=path.join(root,'project');
fs.mkdirSync(parent);
function repo(name,parentDir=parent) {
  const workspace=path.join(parentDir,name);
  fs.mkdirSync(workspace);
  const git=(...args)=>execFileSync('git',['-C',workspace,...args],{encoding:'utf8'}).trim();
  const write=(file,body)=>fs.writeFileSync(path.join(workspace,file),body);
  git('init','-q','-b','feat/test');
  write('source.txt','original');
  write('notes.txt','committed notes');
  write('check.mjs',`import assert from 'node:assert/strict';import fs from 'node:fs';
    assert.equal(fs.readFileSync('source.txt','utf8'), 'updated');
    assert.equal(fs.readFileSync('notes.txt','utf8'), 'committed notes');
    assert.equal(process.env.CABINET_TEST_SECRET, undefined);
    assert.equal(process.argv[2], 'pass'); console.log('verified immutable commit');`);
  git('add','-A');git('-c','user.name=Test','-c','user.email=a@example.invalid','commit','-qm','base');
  const base=git('rev-parse','HEAD');write('source.txt','updated');git('add','source.txt');
  git('-c','user.name=Test','-c','user.email=a@example.invalid','commit','-qm','existing work');
  return {workspace,base,head:git('rev-parse','HEAD'),git,write};
}
const a=repo('backend'),b=repo('web'),outside=repo('outside',root);
a.write('notes.txt','unrelated local dirty docs');
const entries=[a,b].map(({workspace,base,head})=>({workspace,base,head}));
let reviews=0, devs=0, incompleteReview=false;
const fake=(kind)=>({
  kind,available:async()=>true,
  ensureSession:async({session})=>({externalSessionId:session.external_session_id || kind+'-'+session.id,created:true}),
  async runTurn({session,text}) {
    if (session.role==='dev') { devs++;return {exitCode:0,resultText:'已完成两个独立 Git 仓库提交',finalReason:'stop'}; }
    assert.equal(kind,'codex');assert.equal(session.read_only,true);
    assert.match(text,/repo-1/);assert.match(text,/repo-2/);
    for (const name of ['repo-1','repo-2']) {
      assert.equal(fs.readFileSync(path.join(session.working_directory,name,'source.txt'),'utf8'),'updated');
      assert.equal(fs.readFileSync(path.join(session.working_directory,name,'notes.txt'),'utf8'),'committed notes');
    }
    const summary = (incompleteReview ? ['repo-1'] : ['repo-1','repo-2']).map(name=>name+':'+execFileSync('git',['-C',path.join(session.working_directory,name),'rev-parse','HEAD'],{encoding:'utf8'}).trim()+' 核对通过').join('；');
    reviews++;return {exitCode:0,resultText:JSON.stringify({verdict:'pass',items:[],summary}),finalReason:'completed'};
  }
});
const rt=await openRuntime({dataDir:path.join(root,'data'),port:46529,log:()=>{},startOptions:{
  ports:[46529],adapters:[fake('opencode'),fake('codex')],summarize:false
}});
async function call(method,target,body,expected=200) {
  const res=await fetch(rt.url+target,{method,...(body?{headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{})});
  const data=await res.json();
  assert.equal(res.status,expected,method+' '+target+' '+JSON.stringify(data));return data;
}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const testTargets=(rows)=>rows.map(([r,command])=>({workspace:r.workspace,command}));
try {
  process.env.CABINET_TEST_SECRET='synthetic-secret-do-not-leak';
  await call('POST','/api/settings',{role_defaults:{impl_review:{agent:'codex'}}});
  const project=await call('POST','/api/projects',{name:'Project',dirs:[{path:parent,primary:true}],
    test_targets:testTargets([[a,'node check.mjs pass']])});
  const task=rt.core.add({title:'Existing two repo work',project_id:project.id,status:'doing'});
  rt.core.patch(task.id,{status:'doing',autopilot:true});
  rt.core.saveTaskContext(task.id,{body:'## 验收标准\n- 两个仓库提交均核对',expectedVersion:0});
  const dev=rt.core.createSession({taskId:task.id,role:'dev',agent:'opencode',workingDirectory:parent});
  await call('POST','/api/sessions/'+dev.id+'/turns',{text:'完成已有代码'},202);
  const base='/api/tasks/'+task.id;
  const get=async()=> (await call('GET',base+'/delivery')).delivery;
  async function wait(predicate) {
    for(let i=0;i<300;i++){const d=await get();if(d&&predicate(d))return d;await delay(50);}
    assert.fail(JSON.stringify(await get()));
  }
  let sheet=await wait(d=>d.state==='blocked'&&!d.diff_id);
  const preview=async(repositories=entries,expected=200)=>call('POST',base+'/preview-recovered-commits',{deliveryId:sheet.id,repositories},expected);
  await preview([{workspace:outside.workspace,base:outside.base,head:outside.head}],400);
  const alias=path.join(parent,'alias');fs.symlinkSync(outside.workspace,alias);
  await preview([{workspace:alias,base:outside.base,head:outside.head}],400);
  await preview([{...entries[0],head:a.base}],400);
  await preview([{...entries[0],head:'HEAD'}],400);
  await preview([{...entries[0],workspace:parent}],400);
  a.write('source.txt','overlapping dirty');
  await preview(entries,400);
  a.write('source.txt','updated');
  const selected=await preview();
  assert.deepEqual(selected.repositories[0].unrelated_dirty,['notes.txt']);
  assert.ok(selected.repositories[1].test_error);
  assert.match(selected.patch,/repo-1\/source.txt/);
  assert.match(selected.patch,/repo-2\/source.txt/);
  const register=async(token=selected.token,acknowledged=true,repositories=entries,expected=200)=>call('POST',base+'/register-recovered-commits',
    {deliveryId:sheet.id,repositories,token,acknowledged,allRepositoriesConfirmed:true},expected);
  await register('invalid',true,entries,400);
  await register(selected.token,false,entries,400);
  await call('POST',base+'/register-recovered-commits',{deliveryId:sheet.id,repositories:entries,token:selected.token,acknowledged:true},400);
  const registered=await register();
  sheet=await wait(d=>d.diff_id===registered.diff_id);
  assert.equal(sheet.recovered.repos.length,2);assert.ok(!sheet.recovered.testsOk);assert.ok(!sheet.recovered.reviewOk);
  const run=async()=>{const previous=sheet.id;await call('POST',base+'/run-recovered-delivery',{deliveryId:sheet.id,diffId:sheet.diff_id},202);
    sheet=await wait(d=>d.id!==previous&&['blocked','ready'].includes(d.state));};
  await call('POST',base+'/sign-off',{acknowledgedDeliveryId:sheet.id},400);
  // Even a generic permissive policy cannot auto-close a recovered manifest.
  await call('POST',base+'/review-policies',{acceptance:'两个仓库须核对',autoClose:true,requireDiff:false,requireTest:false,maxRounds:2});
  const early=await call('POST',base+'/review/start',{});
  assert.notEqual(early.review.status,'closed');
  await call('POST','/api/reviews/'+early.review.id+'/decision',{decision:'approve'},400);
  // A manually registered test cannot qualify as actual isolated evidence.
  await call('POST',base+'/test-evidence',{diffArtifactId:sheet.diff_id,command:'node check.mjs pass',exitCode:0,log:'manual'});
  await run();assert.ok(!sheet.recovered.testsOk);assert.equal(reviews,0);
  assert.ok(sheet.recovered.tests[0].ok);assert.ok(!sheet.recovered.tests[1].ok);
  const incomplete=await preview([entries[0]]);
  await register(incomplete.token,true,[entries[0]],400);
  await call('PATCH','/api/projects/'+project.id,{test_targets:testTargets([[a,'node check.mjs pass'],[b,'node check.mjs fail']])});
  await run();assert.ok(!sheet.recovered.testsOk);assert.equal(sheet.recovered.tests[1].exit_code,1);assert.equal(reviews,0);
  await call('PATCH','/api/projects/'+project.id,{test_targets:testTargets([[a,'node check.mjs pass'],[b,'node check.mjs pass']])});
  incompleteReview=true;await run();assert.ok(sheet.recovered.testsOk);assert.ok(!sheet.recovered.reviewOk);assert.equal(reviews,1);
  await call('POST',base+'/sign-off',{acknowledgedDeliveryId:sheet.id},400);
  incompleteReview=false;
  await run();
  assert.equal(sheet.state,'ready',JSON.stringify(sheet));
  assert.ok(sheet.recovered.testsOk);assert.ok(sheet.recovered.reviewOk);assert.equal(reviews,2);
  assert.equal(devs,1);assert.equal(sheet.dev_session_id,dev.id);assert.equal(a.git('rev-parse','HEAD'),a.head);
  assert.equal(fs.readFileSync(path.join(a.workspace,'notes.txt'),'utf8'),'unrelated local dirty docs');
  // Configuration change invalidates readiness and signature, even with unchanged commits.
  await call('PATCH','/api/projects/'+project.id,{test_targets:testTargets([[a,'node check.mjs pass'],[b,'node check.mjs fail']])});
  await call('POST',base+'/sign-off',{acknowledgedDeliveryId:sheet.id},400);
  await call('PATCH','/api/projects/'+project.id,{test_targets:testTargets([[a,'node check.mjs pass'],[b,'node check.mjs pass']])});
  // A later real commit invalidates the previous approved manifest; continuing
  // the same dev session requires all previously recovered repository ranges.
  b.write('extra.txt','follow-up fix');
  b.git('add','extra.txt');b.git('-c','user.name=Test','-c','user.email=a@example.invalid','commit','-qm','follow up');
  const nextHead=b.git('rev-parse','HEAD');
  await call('POST',base+'/sign-off',{acknowledgedDeliveryId:sheet.id},400);
  const oldSheet=sheet.id;
  await call('POST','/api/sessions/'+dev.id+'/turns',{text:'继续原开发回合修复'},202);
  sheet=await wait(d=>d.id!==oldSheet&&d.state==='blocked');
  const shortened=[entries[0],{...entries[1],base:b.head,head:nextHead}];
  const cropped=await preview(shortened);
  await register(cropped.token,true,shortened,400);
  const extended=[entries[0],{...entries[1],head:nextHead}];
  const fresh=await preview(extended);
  const next=await register(fresh.token,true,extended);
  sheet=await wait(d=>d.diff_id===next.diff_id);
  await run();assert.equal(sheet.state,'ready',JSON.stringify(sheet));
  assert.ok(sheet.recovered.testsOk&&sheet.recovered.reviewOk);assert.equal(reviews,3);
  const finalId=sheet.id;
  for(const item of sheet.acceptance) await call('POST','/api/reviews/'+sheet.review_id+'/acceptance',{
    itemId:item.id,deliveryId:sheet.id,mode:'manual'
  });
  // A different or stale signature is rejected.
  await call('POST',base+'/sign-off',{acknowledgedDeliveryId:'wrong'},400);
  await call('POST',base+'/sign-off',{acknowledgedDeliveryId:finalId});
  assert.equal(rt.core.getTask(task.id).status,'done');
  assert.equal(devs,2);
  console.log('✓ 已有多仓库提交补录、权限与版本校验、隔离测试、聚合审阅、签字，以及原仓库无修改');
} finally {
  delete process.env.CABINET_TEST_SECRET;
  await rt.stop();
  fs.rmSync(root,{recursive:true,force:true});
}
