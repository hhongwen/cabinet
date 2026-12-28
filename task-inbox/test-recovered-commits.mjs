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
let reviews=0, devs=0, incompleteReview=false, rejectReview=false, reworkText="", autoScenario=false, autoDev=0, autoReview=0, autoRepos=[], autoUncommitted=false, autoMode="code", autoReworkText='';
const fake=(kind)=>({
  kind,available:async()=>true,
  ensureSession:async({session})=>({externalSessionId:session.external_session_id || kind+'-'+session.id,created:true}),
  async runTurn({session,text,onEvent}) {
    if (session.role==='dev') { devs++;
      if(autoScenario){
        autoDev++;
        if(autoDev>1)autoReworkText=text;
        const targets=autoDev===1?autoRepos:[autoRepos[0]];
        for(const r of targets){
          const filename='auto.txt';
          r.write(filename,'round '+autoDev);
          onEvent({type:'tool_use',part:{tool:'write',state:{status:'completed',input:{filePath:path.join(r.workspace,filename)}}}});
          if(!autoUncommitted){r.git('add',filename);r.git('-c','user.name=Test','-c','user.email=a@example.invalid','commit','-qm','auto round '+autoDev);}
        }
        return {exitCode:0,resultText:'已修改指定仓库',finalReason:'stop'};
      }
      if (text.includes('修复已确认的交付问题')) {
        reworkText=text;
        b.write('extra.txt','follow-up fix');b.write('notes.txt','mixed uncommitted docs, must remain');b.git('add','extra.txt');
        b.git('-c','user.name=Test','-c','user.email=a@example.invalid','commit','-qm','follow up');
      }
      return {exitCode:0,resultText:'已完成两个独立 Git 仓库提交',finalReason:'stop'}; }
    assert.equal(kind,'codex');assert.equal(session.read_only,true);
    assert.match(text,/repo-1/);assert.match(text,/repo-2/);
    for (const name of ['repo-1','repo-2']) {
      assert.equal(fs.readFileSync(path.join(session.working_directory,name,'source.txt'),'utf8'),'updated');
      assert.equal(fs.readFileSync(path.join(session.working_directory,name,'notes.txt'),'utf8'),'committed notes');
    }
    if(autoScenario){
      autoReview++;
      if (autoReview===2) {
        assert.match(text,/上轮未关闭 must_fix：.*(补齐边界|实际环境验证|漏跑).*\n本轮增量/);
        assert.match(text,/新增阻断须说明/);
      }
      const summary=autoRepos.map((r,i)=>'repo-'+(i+1)+':'+execFileSync('git',['-C',path.join(session.working_directory,'repo-'+(i+1)),'rev-parse','HEAD'],{encoding:'utf8'}).trim()+' 核对').join('；');
      const reject=autoReview===1&&autoMode!=='assertion';
      return {exitCode:0,finalReason:'completed',resultText:JSON.stringify({verdict:reject?'changes_requested':'pass',summary,
        must_fix:reject?[{severity:'blocker',file:'repo-1/auto.txt',summary:autoMode==='config'?'[配置] 漏跑测试':['environment','env-freeze'].includes(autoMode)?'[环境] 实际环境验证尚未完成':'[代码] 补齐边界'}]:[],need_decision:[],optional:[]})};
    }
    const summary = (incompleteReview ? ['repo-1'] : ['repo-1','repo-2']).map(name=>name+':'+execFileSync('git',['-C',path.join(session.working_directory,name),'rev-parse','HEAD'],{encoding:'utf8'}).trim()+' 核对通过').join('；');
    reviews++;return {exitCode:0,resultText:JSON.stringify({verdict:rejectReview?'changes_requested':'pass',items:rejectReview?[{severity:'blocker',file:'repo-2/source.txt',summary:'修复边界'}]:[],summary}),finalReason:'completed'};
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
  await preview([entries[0]],400);
  await register(selected.token,true,[entries[0]],400);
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
  // Recovered rejection is not a retry and must hand off the selected findings
  // to the original developer; sign-off and same-commit re-registration stay closed.
  rejectReview=true;
  await run();assert.equal(sheet.state,'blocked');assert.ok(sheet.recovered_rework_required);
  assert.ok(sheet.recovered.testsOk&&!sheet.recovered.reviewOk);assert.equal(reviews,3);
  await call('POST',base+'/run-recovered-delivery',{deliveryId:sheet.id,diffId:sheet.diff_id},400);
  const stale=await preview();
  await register(stale.token,true,entries,400);
  await call('POST',base+'/sign-off',{acknowledgedDeliveryId:sheet.id},400);
  await call('POST',base+'/rework',{deliveryId:'stale',diffId:sheet.diff_id,reviewItems:['r1']},400);
  await call('POST',base+'/rework',{deliveryId:sheet.id,diffId:'stale',reviewItems:['r1']},400);
  await call('PATCH','/api/projects/'+project.id,{test_targets:testTargets([[a,'node check.mjs pass extra'],[b,'node check.mjs pass']])});
  await register((await preview()).token);
  sheet=await wait(d=>d.diff_id!==registered.diff_id);
  await run();
  assert.ok(sheet.repeated_findings.length && !sheet.config_changed);
  await call('POST',base+'/run-recovered-delivery',{deliveryId:sheet.id,diffId:sheet.diff_id},400);
  const oldSheet=sheet.id;
  b.write('notes.txt','preexisting dirty docs');
  await call('POST',base+'/rework',{deliveryId:sheet.id,diffId:sheet.diff_id,reviewItems:[sheet.review.items[0].id],note:'补充隔离验证'},202);
  sheet=await wait(d=>d.id!==oldSheet&&d.state==='blocked');
  assert.equal(sheet.rework_count,1);assert.equal(devs,2);assert.equal(sheet.dev_session_id,dev.id);
  assert.match(reworkText,/repo-2.*web/);assert.match(reworkText,/修复边界/);assert.match(reworkText,/补充隔离验证/);
  const nextHead=b.git('rev-parse','HEAD');
  assert.notEqual(nextHead,b.head);
  const unchanged=await call('POST',base+'/preview-recovered-commits',{deliveryId:sheet.id,repositories:entries},400);
  rejectReview=false;
  const shortened=[entries[0],{...entries[1],base:b.head,head:nextHead}];
  await preview(shortened,400);
  await register(selected.token,true,shortened,400);
  const extended=[entries[0],{...entries[1],head:nextHead}];
  assert.equal(sheet.recovery_committed_only,true);
  assert.deepEqual(sheet.recovery_required,extended);
  const fresh=await preview(sheet.recovery_required);
  assert.ok(fresh.repositories[1].unrelated_dirty.includes('notes.txt'));
  assert.ok(!fresh.repositories[1].files.includes('notes.txt'));
  assert.equal(fs.readFileSync(path.join(b.workspace,'notes.txt'),'utf8'),'mixed uncommitted docs, must remain');
  const next=await register(fresh.token,true,extended);
  sheet=await wait(d=>d.diff_id===next.diff_id);
  await run();assert.equal(sheet.state,'ready',JSON.stringify(sheet));
  assert.ok(sheet.recovered.testsOk&&sheet.recovered.reviewOk);assert.equal(reviews,5);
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
  // A new parent-directory task uses real Git commands, attributed file-write events,
  // no manual recovery requests and one automatic same-session rework.
  for(const scenario of ['committed','uncommitted','environment','env-freeze','assertion','config']) {
  const uncommitted=scenario==='uncommitted';
  autoUncommitted=uncommitted;autoMode=scenario;autoDev=0;autoReview=0;autoReworkText='';
  const parentAuto=path.join(root,scenario+'-project');fs.mkdirSync(parentAuto);
  autoRepos=[repo('backend',parentAuto),repo('web',parentAuto)];
  autoRepos[0].write('notes.txt','unrelated local dirty docs');
  autoScenario=true;
  await call('POST','/api/settings',{auto_rework_rounds:1,role_defaults:{impl_review:{agent:'codex'}}});
  const autoProject=await call('POST','/api/projects',{name:scenario+' project',dirs:[{path:parentAuto,primary:true}],
    test_targets:autoRepos.map((r,i)=>({workspace:r.workspace,command:scenario==='assertion'&&i===0?"node check.mjs pass && node -e \"require('node:assert/strict').equal(require('node:fs').readFileSync('auto.txt','utf8'),'round 2')\"":'node check.mjs pass'}))});
  const suggestions=await call('GET','/api/projects/'+autoProject.id+'/test-suggestions');
  assert.equal(suggestions.repositories.length,2);
  assert.ok(suggestions.repositories.every(r=>r.configured));
  const autoTask=rt.core.add({title:'automatic multi repo delivery',project_id:autoProject.id,status:'doing'});
  rt.core.patch(autoTask.id,{status:'doing',autopilot:true});
  rt.core.saveTaskContext(autoTask.id,{body:'## 验收标准\n- 两个仓库自动收集',expectedVersion:0});
  const autoSession=rt.core.createSession({taskId:autoTask.id,role:'dev',agent:'opencode',workingDirectory:parentAuto});
  await call('POST','/api/sessions/'+autoSession.id+'/turns',{text:'开始多仓开发'},202);
  let autoSheet;
  for(let i=0;i<500;i++){
    autoSheet=(await call('GET','/api/tasks/'+autoTask.id+'/delivery')).delivery;
    if(autoSheet?.state==='ready'||(['environment','env-freeze','config'].includes(scenario)&&autoSheet?.review?.verdict==='changes_requested'))break;
    await delay(60);
  }
  if(scenario==='config'){
    const url='/api/tasks/'+autoTask.id;
    assert.equal(autoDev,1);assert.ok(autoSheet.config_issue&&!autoSheet.config_changed);
    const input={deliveryId:autoSheet.id,diffId:autoSheet.diff_id};
    await call('POST',url+'/run-recovered-delivery',input,400);
    await call('PATCH','/api/projects/'+autoProject.id,{test_targets:autoRepos.map(r=>({workspace:r.workspace,command:'node check.mjs pass updated'}))});
    assert.ok((await call('GET',url+'/delivery')).delivery.config_changed);
    await call('POST',url+'/run-recovered-delivery',input,202);
    for(let i=0;i<300;i++){
      autoSheet=(await call('GET',url+'/delivery')).delivery;
      if(autoSheet.id!==input.deliveryId)break;
      await delay(60);
    }
    assert.equal(autoSheet.state,'ready',autoSheet.message);
    assert.equal(autoSheet.diff_id,input.diffId);assert.equal(autoDev,1);assert.equal(autoReview,2);
    console.log('✓ 配置退回不派工，同一补录版本可重跑');continue;
  }
  if(scenario==='env-freeze'){
    assert.ok(autoSheet.environment_pending && !autoSheet.recovered_rework_required);
    const envBase='/api/tasks/'+autoTask.id;
    await call('POST',envBase+'/sign-off',{acknowledgedDeliveryId:autoSheet.id},400);
    await call('POST',envBase+'/sign-off',{acknowledgedDeliveryId:autoSheet.id,acceptEnvironmentPending:true,note:'代码已冻，先去 UAT 实测'},200);
    const doneTask=rt.core.getTask(autoTask.id);
    assert.equal(doneTask.status,'done');
    const afterSheet=(await call('GET',envBase+'/delivery')).delivery;
    assert.ok(afterSheet.review_id);
    assert.equal(afterSheet.state,'ready');
    console.log('✓ 仅剩环境项时，人工知悉可直接冻结代码签收并绑定审理记录');continue;
  }
  if(scenario==='environment'){
    assert.ok(autoSheet.environment_pending && !autoSheet.recovered_rework_required);
    await delay(500);assert.equal(autoDev,1);assert.equal(autoReview,1);
    assert.equal(autoSheet.state,'blocked');assert.ok(autoSheet.recovered.testsOk&&!autoSheet.recovered.reviewOk);
    await call('POST','/api/tasks/'+autoTask.id+'/sign-off',{acknowledgedDeliveryId:autoSheet.id},400);
    const envBase='/api/tasks/'+autoTask.id;
    await call('POST',envBase+'/run-recovered-delivery',{deliveryId:autoSheet.id,diffId:autoSheet.diff_id},400);
    const envDiff=autoSheet.diff_id;
    await call('POST',envBase+'/uat',{deliveryId:autoSheet.id,diffId:envDiff,result:'passed',note:'隔离模拟验收：Windows 测试环境，当前交付版本，测试记录 fixture 2026-12-23，5 项断言通过。'},200);
    for(let i=0;i<500;i++){
      autoSheet=(await call('GET',envBase+'/delivery')).delivery;
      if(autoSheet?.state==='ready')break;
      await delay(60);
    }
    assert.equal(autoSheet.state,'ready',JSON.stringify(autoSheet));assert.equal(autoSheet.diff_id,envDiff);
    assert.equal(autoDev,1);assert.equal(autoReview,2);assert.ok(autoSheet.recovered.reviewOk);
    const evidenceArt=rt.core.listArtifacts(autoTask.id,{kind:'environment_evidence'})[0];
    assert.ok(evidenceArt);fs.appendFileSync(rt.core.artifactPath(evidenceArt.id),'changed');
    await call('POST',envBase+'/sign-off',{acknowledgedDeliveryId:autoSheet.id},400);
    console.log('✓ 环境验收阻断，不重复派工；补充新证据，同版本继续审阅；篡改证据不可签字');continue;
  }
  assert.equal(autoSheet?.state,'ready',JSON.stringify(autoSheet));
  assert.equal(autoDev,2);assert.equal(autoReview,scenario==='assertion'?1:2);
  assert.equal(JSON.parse(rt.core.conn().get('SELECT metrics FROM session_turns WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',[autoSession.id]).metrics).rework_reason,scenario==='assertion'?'自动测试退回':'审阅退回');
  if(uncommitted)assert.match(autoReworkText,/隔离快照合成提交，不存在于原仓/);
  assert.equal(autoSheet.dev_session_id,autoSession.id);
  assert.equal(autoSheet.recovered.repos.length,2);
  assert.ok(autoSheet.recovered.testsOk&&autoSheet.recovered.reviewOk);
  assert.equal(autoSheet.recovered.repos[0].base,autoRepos[0].head);
  assert.equal(autoSheet.recovered.repos[1].base,autoRepos[1].head);
  if(uncommitted){
    assert.ok(autoSheet.recovered.repos.every(r=>r.snapshot_artifact));
    assert.equal(autoRepos[0].git('rev-parse','HEAD'),autoRepos[0].head);
    assert.equal(autoRepos[1].git('rev-parse','HEAD'),autoRepos[1].head);
    assert.equal(fs.readFileSync(path.join(autoRepos[0].workspace,'auto.txt'),'utf8'),'round 2');
    autoRepos[0].write('auto.txt','post-review change');
    assert.equal((await (await fetch(rt.url+'/api/tasks/'+autoTask.id+'/delivery')).json()).delivery.recovered.testsOk,false);
  }else assert.equal(autoSheet.recovered.repos[0].head,autoRepos[0].git('rev-parse','HEAD'));
  assert.equal(fs.readFileSync(path.join(autoRepos[0].workspace,'notes.txt'),'utf8'),'unrelated local dirty docs');
  console.log('✓ '+(scenario==='assertion'?'明确测试断言失败自动返工':uncommitted?'未提交自动多仓采集':'已提交自动多仓采集')+'、隔离测试、原会话继续、聚合复验：零手工补录');
  }

} finally {
  delete process.env.CABINET_TEST_SECRET;
  await rt.stop();
  fs.rmSync(root,{recursive:true,force:true});
}
