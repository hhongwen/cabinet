// test-summary.mjs —— Turn 结束后自动摘要与失败重试
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';
import { createTurnSummarizer, buildSummaryInput } from './summary.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-summary-'));
const core = createCore(tmp);
core.init();
const task = core.add({ title: '摘要测试', project: 'Cabinet' });
const session = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });

function newTurn(text) {
  const t = core.startTurn(session.id, text);
  core.markTurnRunning(t.id, { eventsFile: null });
  return core.finishTurn(t.id, {
    status: 'completed', resultText: '改了 a.py，运行 npm test 通过', exitCode: 0
  });
}

console.log('\n=== 1. 摘要输入 ===');
{
  core.saveTaskContext(task.id, { body: '目标：改 A', expectedVersion: 0 });
  const turn = newTurn('改 A');
  const input = buildSummaryInput({ turn, task, context: core.getTaskContext(task.id) });
  ok('带任务标题', input.includes('摘要测试'));
  ok('带当前共识', input.includes('目标：改 A'));
  ok('带本轮结果', input.includes('npm test 通过'));
}

console.log('\n=== 2. 成功摘要 ===');
{
  let seen = '';
  const backend = {
    name: 'fake',
    async chat({ text }) {
      seen = text;
      return { text: '## 做了什么\n改了 A\n## 验证了什么\nnpm test 通过\n## 风险与未决\n无\n## 下一步\n验收', model: 'fake/model' };
    }
  };
  const s = createTurnSummarizer({ core, backend });
  const turn = newTurn('总结这一轮');
  const done = await s.summarize(turn.id);
  eq('状态 done', done.summary_state, 'done');
  ok('摘要落库', done.summary.includes('改了 A'));
  eq('摘要模型', done.summary_model, 'fake/model');
  ok('摘要输入带本轮结果', seen.includes('npm test 通过'));
  const again = await s.summarize(turn.id);
  eq('已完成不重复调用', again.summary, done.summary);
}

console.log('\n=== 3. 失败可重试 ===');
{
  let failNext = true;
  const backend = {
    name: 'fake',
    async chat() {
      if (failNext) throw new Error('摘要服务不可用');
      return { text: '## 做了什么\n重试成功\n## 验证了什么\n未验证\n## 风险与未决\n无\n## 下一步\n人工确认', model: 'fake/model' };
    }
  };
  const s = createTurnSummarizer({ core, backend });
  const turn = newTurn('失败一轮');
  const failed = await s.summarize(turn.id);
  eq('失败状态 failed', failed.summary_state, 'failed');
  ok('失败原因保留', /摘要服务不可用/.test(failed.summary_error));
  ok('原始结果仍在', core.getTurn(turn.id).result_text.includes('npm test 通过'));
  failNext = false;
  const retried = await s.summarize(turn.id, { force: true });
  eq('重试后 done', retried.summary_state, 'done');
  ok('重试摘要落库', retried.summary.includes('重试成功'));
}

console.log('\n=== 4. 同一轮并发只跑一次 ===');
{
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const backend = {
    name: 'fake',
    async chat() {
      calls++;
      await gate;
      return { text: '摘要一次', model: 'fake/model' };
    }
  };
  const s = createTurnSummarizer({ core, backend });
  const turn = newTurn('并发一轮');
  const a = s.summarize(turn.id);
  const b = s.summarize(turn.id);
  release();
  await Promise.all([a, b]);
  eq('只调用一次模型', calls, 1);
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
