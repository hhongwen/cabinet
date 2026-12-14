// CAB-EXP-002. No live agents, user DB or network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from './core.mjs';
import { createAgentRunner } from './agent.mjs';
import { collaborationReport } from './collaboration-report.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'cabinet-metrics-'));
let core = createCore(tmp);
try {
  core.init();
  const task = core.add({title:'交叉计时'});
  const other = core.add({title:'独立任务'});
  const session = (agent='opencode',taskId=task.id) => core.createSession({
    taskId,role:'dev',agent,workingDirectory:tmp,model:'p/example'
  });
  const legacy = session('opencode',other.id);
  core.finishTurn(core.startTurn(legacy.id,'不可泄露').id,{status:'failed'});
  core.conn().exec("ALTER TABLE session_turns DROP COLUMN metrics; UPDATE meta SET value='33' WHERE key='schema_version'");
  core.close();
  core = createCore(tmp);
  core.init();
  const report = (id=task.id) => collaborationReport(core.conn(),id);
  assert.equal(report().turn_count,0);
  assert.equal(report(other.id).turn_count,1);
  assert.equal(report(other.id).measured_count,0);
  assert.equal(report(other.id).elapsed_ms,null);
  assert.equal(report(other.id).totals.cost,null);
  const usage = {input_tokens:100,output_tokens:25,cache_read_tokens:80,cache_write_tokens:4,
    reasoning_tokens:3,total_tokens:128,cost:0.1,secret:'不可泄露'};
  const adapter = {kind:'opencode',async available(){return true;},
    async ensureSession(){return {externalSessionId:'ses_test',created:true};},
    async runTurn(){return {resultText:'不可泄露',exitCode:0,finalReason:'stop',usage};}};
  const runner = createAgentRunner({core,adapters:[adapter],timeoutMs:3000});
  const first = runner.start({sessionId:session().id,text:'不可泄露',reworkReason:'自动测试退回'});
  await first.done;
  assert.equal(report().turns[0].status,'completed');
  assert.equal(report().totals.cost,0.1);
  assert.equal(report().turns[0].model,'p/example');
  assert.equal(report().turns[0].rework_reason,'自动测试退回');
  assert.equal(report().turns[0].usage.cache_write_tokens,4);
  const iso = sec=>new Date(1700000000000+sec*1000).toISOString();
  const setTimes = (id,a,b)=>core.conn().run('UPDATE session_turns SET started_at=?, ended_at=? WHERE id=?',[iso(a),iso(b),id]);
  setTimes(first.turn.id,0,10);
  for(const [a,b,agent] of [[2,8,'opencode'],[4,12,'codex'],[20,21,'opencode']]){
    const t=core.startTurn(session(agent).id,'修复已确认的交付问题：不可泄露');
    core.finishTurn(t.id,{status:'failed',usage:{...usage,cost:0},error:'不可泄露'});
    core.finishTurn(t.id,{status:'completed'});
    setTimes(t.id,a,b);
  }
  const r=report();
  assert.equal(r.turn_count,4);
  assert.equal(r.measured_count,4);
  assert.equal(r.timed_count,4);
  assert.equal(r.cumulative_ms,25000);
  assert.equal(r.elapsed_ms,13000);
  assert.equal(r.parallel_ms,8000);
  assert.equal(r.rework_count,1);
  assert.equal(r.totals.input_tokens,400);
  assert.equal(r.totals.cache_read_tokens,320);
  assert.equal(r.totals.cost,null);
  assert.equal(r.totals.reasoning_tokens,null);
  assert.equal(collaborationReport({all(){throw new Error('db');}},task.id).unavailable,true);
  assert.equal(r.turns.find(t=>t.agent==='codex').usage.reasoning_tokens,null);
  assert.ok(!JSON.stringify(r).includes('不可泄露'));
  core.conn().run('UPDATE session_turns SET metrics=? WHERE id=?',['{bad',first.turn.id]);
  assert.equal(report().measured_count,3);
  console.log('CAB-EXP-002 migration, runner, time union, triple overlap, coverage, privacy OK');
} finally {
  core.close();
  fs.rmSync(tmp,{recursive:true,force:true});
}
