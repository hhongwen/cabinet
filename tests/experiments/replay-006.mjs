// T-009: compare the original records with the same manual choices explicitly
// bound to the then-current delivery. Never infer a test pass from prose.
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { acceptanceReport, satisfied } from '../../task-inbox/acceptance-report.mjs';
import { evaluateReview } from '../../task-inbox/review.mjs';

const file = process.argv[2];
if (!file) throw Error('usage: node tests/experiments/replay-006.mjs <tasks.db>');
const db = new DatabaseSync(file,{readOnly:true});
db.exec('PRAGMA query_only=ON; BEGIN');
const task = db.prepare('SELECT id FROM tasks WHERE seq_no=9 AND title=?')
  .get('规划返利明细多维汇总页面（副本）');
const rows = sql => db.prepare(sql).all(task.id);
const reviews = rows("SELECT id,context_version,policy_id,closed_at,reason,acceptance_checks FROM review_cases WHERE task_id=? AND decision='approved' ORDER BY closed_at");
const policies = rows('SELECT id,acceptance_items,acceptance,created_at FROM review_policies WHERE task_id=?');
const history = rows("SELECT id,task_id,kind,sha256,check_state,created_at,meta FROM artifacts WHERE task_id=? AND kind IN ('diff','delivery','test','log','screenshot') ORDER BY created_at DESC,rowid DESC")
  .map(row=>({...row,meta:JSON.parse(row.meta)}));
const contexts = rows('SELECT version,created_at FROM task_context WHERE task_id=? ORDER BY version DESC');
db.exec('ROLLBACK');
db.close();
assert.equal(reviews.length,2);
let previous;
const signatures=reviews.map((review,index)=>{
  const artifacts=history.filter(a=>a.created_at<=review.closed_at);
  const context=contexts.find(c=>c.created_at<=review.closed_at);
  const sheet=artifacts.find(a=>a.kind==='delivery' && a.meta.review_id===review.id);
  const diff=artifacts.find(a=>a.kind==='diff');
  assert.equal(sheet.meta.diff_id,diff.id);
  assert.equal(sheet.meta.context_version,context.version);
  assert.equal(context.version,review.context_version);
  const policy=policies.find(p=>p.id===review.policy_id);
  const items=JSON.parse(policy.acceptance_items);
  const checks=JSON.parse(review.acceptance_checks);
  const input={items,artifacts,diff,contextVersion:context.version};
  const legacy=acceptanceReport({...input,checks});
  assert.ok(legacy.every(r=>r.status==='stale'));
  if(previous) {
    assert.ok(acceptanceReport({...input,checks:previous}).every(r=>r.status==='stale'));
  }
  // Simulate the explicit clicks with the original confirmation timestamps.
  const bound={};
  for(const {id} of items){
    assert.equal(checks[id].mode,'manual');
    assert.ok(checks[id].confirmed_at>=sheet.created_at && checks[id].confirmed_at<=review.closed_at);
    bound[id]={...checks[id],diff_id:diff.id,diff_sha256:diff.sha256,context_version:context.version};
  }
  previous=bound;
  const result=acceptanceReport({...input,checks:bound,note:review.reason});
  const pending=result.filter(r=>!satisfied(r.status)).map(r=>r.id);
  const evaluation=evaluateReview({task,context,artifacts,delivery:true,now:Date.parse(review.closed_at),
    policy:{...policy,acceptance_items:items},acceptanceChecks:bound,acceptanceNote:review.reason});
  const blocked=evaluation.checks.filter(c=>c.name.startsWith('acceptance:') && !c.ok).map(c=>c.name.slice(11));
  assert.deepEqual(blocked,pending);
  assert.deepEqual(pending,index===0?['a2','a3']:[]);
  assert.equal(items.length,4);
  assert.ok(!sheet.meta.test_id);
  return {sequence:index+1,contextVersion:context.version,legacyUnbound:legacy.length,
    replayedManual:result.filter(r=>r.status==='manual').length,needsEvidence:pending,
    machineVerified:result.filter(r=>r.status==='verified').length,hasBoundTest:!!sheet.meta.test_id};
});
console.log(JSON.stringify({experiment:'CAB-EXP-006',mode:'offline item gate, simulated version binding',signatures},null,2));
