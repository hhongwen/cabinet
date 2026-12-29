// test-summary.mjs —— Turn 结束后自动摘要与失败重试
import { createTurnSummarizer, buildSummaryInput } from './summary.mjs';
import { createSuite, openCore, runFakeTurn } from './test-helpers.mjs';

const { ok, eq, section, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-summary-');
const task = core.add({ title: '摘要测试', project: 'Cabinet' });
const session = core.createSession({ taskId: task.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
const newTurn = (text) => runFakeTurn(core, session.id, text, {
  status: 'completed', resultText: '改了 a.py，运行 npm test 通过', exitCode: 0
});

section('1. 摘要输入');
core.saveTaskContext(task.id, { body: '目标：改 A', expectedVersion: 0 });
const input = buildSummaryInput({ turn: newTurn('改 A'), task, context: core.getTaskContext(task.id) });
for (const [label, needle] of [
  ['带任务标题', '摘要测试'], ['带当前共识', '目标：改 A'], ['带本轮结果', 'npm test 通过']
]) ok(label, input.includes(needle));

section('2. 成功摘要');
{
  let seen = '';
  const s = createTurnSummarizer({
    core, backend: {
      name: 'fake',
      async chat({ text }) {
        seen = text;
        return { text: '## 做了什么\n改了 A\n## 验证了什么\nnpm test 通过\n## 风险与未决\n无\n## 下一步\n验收', model: 'fake/model' };
      }
    }
  });
  const turn = newTurn('总结这一轮');
  const res = await s.summarize(turn.id);
  eq('状态 done', res.summary_state, 'done');
  ok('摘要落库', res.summary.includes('改了 A'));
  eq('摘要模型', res.summary_model, 'fake/model');
  ok('摘要输入带本轮结果', seen.includes('npm test 通过'));
  eq('已完成不重复调用', (await s.summarize(turn.id)).summary, res.summary);
}

section('3. 失败可重试');
{
  let failNext = true;
  const s = createTurnSummarizer({
    core, backend: {
      name: 'fake',
      async chat() {
        if (failNext) throw new Error('摘要服务不可用');
        return { text: '## 做了什么\n重试成功\n## 验证了什么\n未验证\n## 风险与未决\n无\n## 下一步\n人工确认', model: 'fake/model' };
      }
    }
  });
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

section('4. 同一轮并发只跑一次');
{
  let calls = 0, release;
  const gate = new Promise((r) => { release = r; });
  const s = createTurnSummarizer({
    core, backend: { name: 'fake', async chat() { calls++; await gate; return { text: '摘要一次', model: 'fake/model' }; } }
  });
  const turn = newTurn('并发一轮');
  const [a, b] = [s.summarize(turn.id), s.summarize(turn.id)];
  release();
  await Promise.all([a, b]);
  eq('只调用一次模型', calls, 1);
}

done(cleanup);
