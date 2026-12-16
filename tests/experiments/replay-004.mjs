// Read-only input. Only aggregate counts leave this process. No Runtime, provider or live work directory.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createCore } from '../../task-inbox/core.mjs';
import { createAutopilot } from '../../task-inbox/autopilot.mjs';
import { buildMaterialPreview } from '../../task-inbox/collaboration.mjs';
import { planInputs } from '../../task-inbox/plan-material.mjs';
import { requirementHash } from '../../task-inbox/verification.mjs';
import { projectLegacy, verificationQuestionId } from '../../task-inbox/plan-rules.mjs';

const [, , file, taskId] = process.argv;
if (!file || !taskId) throw Error('usage: node tests/experiments/replay-004.mjs <db> <task-id>');
const db = new DatabaseSync(file,{readOnly:true});
db.exec('PRAGMA query_only=ON; BEGIN');
const all = sql => db.prepare(sql).all(taskId);
const [task] = all('SELECT title,brief,payload FROM tasks WHERE id=?');
task.payload = {text:JSON.parse(task.payload).text};
const turns = all('SELECT role,t.* FROM session_turns t JOIN agent_sessions s ON s.id=t.session_id WHERE task_id=? ORDER BY t.created_at,t.rowid');
const cards = all('SELECT * FROM decisions WHERE task_id=? ORDER BY created_at,rowid');
const contexts = all('SELECT version,body,source,requirement_hash,structured FROM task_context WHERE task_id=? ORDER BY version').map(c=>({...c,structured:JSON.parse(c.structured || '{}')}));
const [verification] = all('SELECT findings FROM verifications WHERE task_id=? ORDER BY created_at LIMIT 1');
verification.findings = JSON.parse(verification.findings);
for (const q of verification.findings.questions) q.id = verificationQuestionId(q);
const receipts = all("SELECT id,meta FROM artifacts WHERE task_id=? AND kind='plan_review' ORDER BY created_at,rowid")
  .map(r=>({...JSON.parse(r.meta),id:r.id}));
db.exec('ROLLBACK');
db.close();
const reviewTurns = turns.filter(t=>t.role==='review');
const resolved = cards.filter(c=>c.status==='resolved');
const history = resolved.map(c=>({...c,options:JSON.parse(c.options),evidence:JSON.parse(c.evidence)}));
const projectAt = version => projectLegacy(contexts.find(c=>c.version===version),history,contexts.filter(c=>c.version<=version));
const report = {experiment:'CAB-EXP-004',mode:'offline recorded inputs, no provider',
  observed:{nextAfterConfirmation:{},receipts:receipts.length,reviewTurns:reviewTurns.length,failures:reviewTurns.filter(t=>t.status==='failed').length,
    cards:cards.length,resolved:resolved.length,contexts:contexts.length,projectedRules:contexts.map(c=>projectAt(c.version).structured?.plan_rules?.length || 0)},
  material:{samples:0,beforeChars:0,afterChars:0,beforeDuplicateBrief:0,afterDuplicateBrief:0,beforePending:0,afterPending:0},
  dispatch:{confirmedBatches:0,answers:0,revisionStarts:0,followupStarts:0,fixesCarried:0,developmentStarts:0}};
const {material,dispatch}=report;
const prefix=s=>s.split('\n## 审阅技能')[0];
const pending=s=>s.split('\n').filter(l=>/^- 待确认(?: \[[^\]]+\])?：/.test(l)).length;
const repeated=s=>Math.max(0,s.split(task.brief).length-2);
// Reconstruct each input at its original version, never use an answer from a later version.
for (const t of reviewTurns) {
  const version=Number(t.user_text.match(/## 当前共识 v(\d+)/)?.[1] || 0);
  const context=projectAt(version);
  const plan=turns.find(p=>p.created_at <= t.created_at && p.role==='plan' && p.result_text && t.user_text.includes(p.result_text));
  assert.ok(plan,'missing recorded proposal');
  const rules=context?.structured?.plan_rules || [];
  const before=prefix(t.user_text);
  const prior=before.split('\n## 上次审阅意见')[1];
  const input=planInputs({task:{...task,brief:before.includes(task.brief)?task.brief:''},context,verification,rules});
  const after=prefix(buildMaterialPreview({...input,role:'review',planText:plan.result_text}).body.split('\n## 角色职责')[0])
    +(prior?'\n## 上次审阅意见'+prior:'');
  material.samples++;
  material.beforeChars+=before.length; material.afterChars+=after.length;
  material.beforeDuplicateBrief+=repeated(before); material.afterDuplicateBrief+=repeated(after);
  material.beforePending+=pending(before); material.afterPending+=pending(after);
}
// Independent checkpoints. A stub stops at each boundary lacking a real revised plan or review.
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cabinet-replay-'));
const core=createCore(tmp);
try {
  core.init();
  const cwd=path.join(tmp,'empty');
  fs.mkdirSync(cwd);
  const project=core.addProject('replay',{dirs:[{path:cwd,primary:true}]});
  core.saveSettings({classify:false,role_defaults:{design_review:{agent:'opencode',model:'replay'}}});
  for(const receipt of receipts) {
    const batch=cards.filter(c=>JSON.parse(c.evidence).plan_review_artifact_id===receipt.id);
    if (!batch.length || batch.some(c=>c.status!=='resolved')) continue;
    const savedAt=batch.map(c=>c.decided_at).sort().at(-1);
    const next=turns.find(t=>t.created_at>=savedAt && ['plan','review','dev'].includes(t.role))?.role || 'none';
    const counts=report.observed.nextAfterConfirmation;
    counts[next]=(counts[next] || 0)+1;
    const original=turns.find(t=>t.id===receipt.plan_turn_id);
    const prior=projectAt(receipt.context_version);
    const local=core.add({title:task.title,text:task.payload.text,project:project.name});
    const id=local.id;
    if(prior)core.saveTaskContext(id,{body:prior.body,structured:prior.structured});
    const s=core.createSession({taskId:id,role:'plan',agent:'codex',workingDirectory:cwd});
    const plan=core.startTurn(s.id,'replay');
    core.finishTurn(plan.id,{status:'completed',resultText:original.result_text});
    const events=[];
    const runner={start({sessionId,text,readOnly}) {
      const role=core.getSession(sessionId).role;
      if(role==='dev') dispatch.developmentStarts++;
      events.push({role,text,readOnly});
      const turn=core.startTurn(sessionId,text);
      // The last answer has a recorded successor. No production response is invented.
      const recorded=events.length===1 ? turns.find(t=>t.id===receipt.review_turn_id)
        : role==='plan' ? turns.find(t=>t.created_at>=savedAt && t.status==='completed' && t.role==='plan' && t.user_text.includes(receipt.id)) : null;
      const done=Promise.resolve(core.finishTurn(turn.id,recorded?
        {status:'completed',resultText:recorded.result_text}:{status:'failed',error:'replay boundary'}));
      return {turn,done};
    }};
    const ap=createAutopilot({core,runner,currentVerification:()=>({valid:verification})});
    await ap.reviewPlan(id,{planTurnId:plan.id}).done;
    const review=ap.planReview(id);
    assert.ok(review?.state==='needs_decision','cannot reproduce review');
    const localCards=core.listDecisions(id);
    assert.equal(localCards.length,batch.length);
    const answers=localCards.map(c=>{
      const old=batch.find(x=>x.question===c.question);
      assert.ok(old,'missing historical answer');
      const label=JSON.parse(old.options).find(o=>o.id===old.selected_option_id)?.label;
      const optionId=label?c.options.find(o=>o.label===label)?.id:'__custom__';
      assert.ok(optionId);
      return {id:c.id,optionId,note:old.decision_note};
    });
    const ctx=core.confirmPlanChoices(id,review.id,answers);
    await ap.reviewPlan(id,{planTurnId:plan.id,resumeReviewId:review.id}).done;
    assert.ok(events[1]?.role==='plan' && events[1].readOnly,'missing read-only revision');
    assert.ok(answers.every(a=>ctx.structured.plan_rules.some(r=>r.id===a.id)));
    assert.ok(ctx.structured.plan_rules.every(r=>events[1].text.includes(r.answer)));
    assert.ok(receipt.review.must_fix.every(f=>events[1].text.includes(f.summary)));
    dispatch.revisionStarts++; dispatch.answers+=answers.length; dispatch.confirmedBatches++;
    dispatch.fixesCarried+=receipt.review.must_fix.length;
    if(events[2]){
      assert.ok(events[2].role==='review' && events[2].readOnly && events[2].text.includes('## 上次审阅意见'));
      dispatch.followupStarts++;
    }
    assert.notEqual(ap.planReview(id).state,'ready');
    ap.close();
  }
  assert.equal(dispatch.answers,resolved.length);
  assert.equal(dispatch.developmentStarts,0);
  // Optional fixture for the rebate checkpoint. No mappings are persisted to the source.
  if (process.argv.includes('--checkpoint')) {
    const latest=turns.findLast(t=>t.role==='plan' && t.status==='completed');
    const prior=receipts.at(-1);
    const current=projectAt(contexts.at(-1).version);
    assert.ok(latest && latest.id!==prior.plan_turn_id && latest.user_text.includes(prior.id));
    assert.ok(current.version===prior.context_version+1 && current.requirement_hash===prior.requirement_hash);
    const questions=verification.findings.questions;
    const origin=questions.find(q=>q.question.includes('审批中/草稿'));
    const rule=current.structured.plan_rules.find(r=>r.question==='汇总页是否包含审批中/草稿结果？');
    assert.ok(origin && rule);
    const checkpoint={version:current.version, rules:current.structured.plan_rules.length, syntheticReviews:[]};
    for (const mode of ['legacy','linked','missingPrefix']) {
      const {id}=core.add({title:task.title,text:task.payload.text,project:project.name});
      const structured=structuredClone(current.structured);
      if(mode!=='legacy') structured.plan_rules.find(r=>r.id===rule.id).verification_question_id=origin.id;
      const hash=requirementHash(core.getTask(id),project,{filesDir:core.filesDir,imagesDir:core.imagesDir});
      for(const c of contexts) core.saveTaskContext(id,{body:c.version===current.version?current.body:c.body,
        structured:c.version===current.version?structured:c.structured,source:c.source,requirementHash:hash});
      const session=core.createSession({taskId:id,role:'plan',agent:'codex',workingDirectory:cwd,readOnly:true});
      const insert=text=>core.finishTurn(core.startTurn(session.id,'replay').id,{status:'completed',resultText:text});
      const old=insert(turns.find(t=>t.id===prior.plan_turn_id).result_text);
      const latestLocal=insert(latest.result_text);
      const meta={...prior,plan_turn_id:old.id,requirement_hash:hash};
      const file='artifacts/'+id+'.json';
      fs.writeFileSync(path.join(core.dataDir,file),JSON.stringify(meta));
      core.addArtifact({taskId:id,kind:'plan_review',sourceKind:'turn',sourceId:old.id,path:file,meta});
      const calls=[];
      const novel='是否需要增加一种新的导出格式？';
      const repeated='待审批与草稿状态的结果也纳入统计吗？';
      const probe={verdict:'changes_requested',summary:'synthetic probe',must_fix:[],optional:[],
        need_decision:[(mode==='missingPrefix'?'':'['+origin.id+'] ')+repeated,novel,rule.question]
          .map(question=>({question,options:['是','否'],impact:'probe'}))};
      const runner={start({sessionId,text,readOnly}){
        calls.push({role:core.getSession(sessionId).role,text,readOnly});
        const turn=core.startTurn(sessionId,text);
        return {turn,done:Promise.resolve(core.finishTurn(turn.id,{status:'completed',resultText:JSON.stringify(probe)}))};
      }};
      const ap=createAutopilot({core,runner,currentVerification:()=>({valid:verification})});
      await ap.reviewPlan(id,{planTurnId:latestLocal.id}).done;
      const result=ap.planReview(id);
      assert.ok(calls.length===1 && calls[0].role==='review' && calls[0].readOnly);
      assert.ok(result.plan_turn_id===latestLocal.id && calls[0].text.includes(latest.result_text));
      assert.ok(calls[0].text.includes('## 上次审阅意见') && prior.review.must_fix.every(f=>calls[0].text.includes(f.summary)));
      assert.ok(structured.plan_rules.every(r=>calls[0].text.includes(r.answer)));
      assert.ok(calls[0].text.includes('['+origin.id+']'),'verification reference absent from review input');
      const opened=core.listDecisions(id).map(d=>d.question);
      assert.ok(opened.includes(novel) && !opened.includes(rule.question));
      assert.equal(opened.includes(repeated),mode!=='linked');
      checkpoint.syntheticReviews.push({mode,reviewCalls:calls.length,pendingInMaterial:pending(calls[0].text),
        referenceVisible:calls[0].text.includes(origin.id),
        duplicateCards:Number(opened.includes(repeated)),newCards:Number(opened.includes(novel)),technicalFixes:result.review.must_fix.length});
      ap.close();
    }
    report.checkpoint=checkpoint;
  }
  console.log(JSON.stringify(report,null,2));
} finally {
  core.close();
  fs.rmSync(tmp,{recursive:true,force:true});
}
