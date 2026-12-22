// T-009. Read only the rows needed for replay. No Runtime, provider, Git checkout or network.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import vm from 'node:vm';
import { createAutopilot } from '../../task-inbox/autopilot.mjs';
import { deliveryRecovery, timeBudgetExceeded } from '../../task-inbox/delivery-recovery.mjs';
import { evaluateReview } from '../../task-inbox/review.mjs';

const file = process.argv[2];
if (!file) throw Error('usage: node tests/experiments/replay-005.mjs <tasks.db>');
const db = new DatabaseSync(file, {readOnly:true});
db.exec('PRAGMA query_only=ON; BEGIN');
const {id} = db.prepare('SELECT id FROM tasks WHERE seq_no=9 AND title=?')
  .get('规划返利明细多维汇总页面（副本）');
const rows = sql => db.prepare(sql).all(id);
const artifacts = rows("SELECT id,kind,source_id,created_at,meta,check_state FROM artifacts WHERE task_id=? AND kind IN ('diff','delivery','plan_review') ORDER BY created_at,rowid")
  .map(a => ({...a, meta:JSON.parse(a.meta)}));
const turns = rows("SELECT t.id,t.session_id,t.created_at,t.ended_at,t.status,s.role,s.slot,CASE WHEN s.role='plan' THEN t.result_text END result_text FROM session_turns t JOIN agent_sessions s ON t.session_id=s.id WHERE s.task_id=? ORDER BY t.created_at");
const handoffs = rows("SELECT turn_id,body,role,created_at FROM handoffs WHERE task_id=? AND role='review' ORDER BY created_at DESC");
const contexts = rows("SELECT version,source,created_at,json_extract(structured,'$.plan_turn_id') adopted FROM task_context WHERE task_id=? ORDER BY version")
  .map(c => ({...c,structured:{plan_turn_id:c.adopted}}));
const closures = rows("SELECT closed_at,acceptance_checks FROM review_cases WHERE task_id=? AND status='closed' ORDER BY closed_at");
const [policy] = rows('SELECT created_at,max_minutes FROM review_policies WHERE task_id=? ORDER BY version');
db.exec('ROLLBACK');
db.close();

// Reconstruct a time-bounded, in-memory view. Only inspect original plan coverage:
// live project hashes cannot be reproduced without opening the business checkout.
const ui = {drEvidence:{artifacts:[]}, drSessions:{sessions:[]}, drReviews:{}, esc:String, store:{projects:[]}};
vm.runInNewContext(fs.readFileSync(new URL('../../task-inbox/ui/scripts/06-drawer-flow-decisions.js',import.meta.url),'utf8'),ui);
const task = {id,status:'doing',runtime_state:'active'};
let at;
const byKind = kind => artifacts.filter(a=>a.kind===kind);
const core = {
  getTask:()=>task, findProject:()=>null, loadSettings:()=>({}),
  getTaskContext:()=>contexts.filter(c=>c.created_at<=at).at(-1),
  getTurn:key=>turns.find(t=>t.id===key && t.created_at<=at),
  listHandoffs:()=>handoffs.filter(h=>h.created_at<=at),
  listArtifacts:(_,o)=>byKind(o.kind).filter(a=>a.created_at<=at && (!o.sourceId || o.sourceId===a.source_id)).reverse(),
  listSessions:()=>[...new Set(turns.filter(t=>t.created_at<=at && t.role==='dev').map(t=>t.session_id))].map(id=>({id,role:'dev'})),
  listTurns:key=>turns.filter(t=>t.session_id===key && t.ended_at && t.ended_at<=at),
  openTurn:()=>null
};
const pilot = createAutopilot({core});
const plans = byKind('plan_review').map(a=>{
  at=a.created_at;
  const review=pilot.planReview(id);
  return {state:review.state,complete:review.material_complete};
});
assert.deepEqual(plans.filter(p=>p.state==='ready').map(p=>p.complete), [false,true]);
const counts = {};
const deliveries = byKind('delivery');
let tempDiffBlocks = 0;
for(const a of deliveries) {
  at = a.created_at;
  const sheet={...a.meta,id:a.id,turn_id:a.source_id};
  const diff=byKind('diff').find(d=>d.id===sheet.diff_id && d.created_at<=at);
  assert.ok(diff);
  sheet.recovery=deliveryRecovery(sheet,diff);
  const action=sheet.recovery || sheet.state;
  counts[action]=(counts[action]||0)+1;
  if(sheet.state!=='blocked') continue;
  sheet.unattributed_paths=diff.meta.unattributed_paths;
  const html=ui.drDeliveryNext(sheet,{t:task,active:true});
  assert.ok(html.includes('data-flow-action="confirm-delivery"') && html.includes(sheet.id));
  if (/归属待确认/.test(sheet.message)) {
    assert.equal(action,'attribute');
    assert.ok(html.includes('确认归属'));
    if (sheet.unattributed_paths.some(p=>p.endsWith('full.diff'))) tempDiffBlocks++;
  } else {
    assert.equal(action,'budget');
    assert.ok(html.includes('授权再验收一轮'));
    const checks=evaluateReview({task,policy,now:Date.parse(at),delivery:true}).checks;
    assert.ok(checks.find(c=>c.name==='budget:time').ok);
  }
}
const interrupted=turns.filter(t=>t.slot==='impl_review' && t.status==='interrupted');
for (const turn of interrupted) {
  at=turn.ended_at;
  const card={...task,agent_session_count:core.listSessions().length};
  pilot.syncDeliverySummary(card);
  const latest=turns.filter(t=>t.role==='dev' && t.ended_at<=at && t.status==='completed').at(-1);
  assert.equal(card.delivery_id,'pending_'+latest.id);
  assert.equal(card.delivery_state,'blocked');
}
for(const c of closures) {
  ui.drReviews.latest={status:'closed'};
  assert.equal(ui.taskStage({...task,status:'done'}),5);
  assert.equal(Object.keys(JSON.parse(c.acceptance_checks)).length,4);
}
ui.drSessions.sessions=core.listSessions();
assert.equal(ui.taskStage({...task,delivery:deliveries[7].meta}),4);
assert.ok(timeBudgetExceeded(0,policy.max_minutes,policy.max_minutes*60000));
assert.deepEqual([turns.length,contexts.length,plans.length,deliveries.length,closures.length,interrupted.length],[37,8,5,9,2,1]);
assert.deepEqual(counts,{changes_requested:1,attribute:4,budget:2,ready:2});
assert.equal(tempDiffBlocks,3);
console.log(JSON.stringify({experiment:'CAB-EXP-005',mode:'offline snapshot, no provider',turns:turns.length,
  contexts:contexts.length,plans,deliveryActions:counts,tempDiffBlocks,interrupted:interrupted.length,
  closures:closures.length,reopenedStage:4},null,2));
