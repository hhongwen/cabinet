// test-auto-review.mjs —— 自动送审监听器
import fs from 'node:fs';
import path from 'node:path';
import { openRuntime } from './runtime.mjs';
import { apiClient, createSuite, fakeAdapter, initGitRepo, mkTmp, rmDir, waitFor } from './test-helpers.mjs';

const tmp = mkTmp('ti-auto-review-');
const data = path.join(tmp, 'data');
const repo = path.join(tmp, 'repo');
fs.mkdirSync(data, { recursive: true });
const { git } = initGitRepo(repo, { 'base.txt': 'base\n' }, 'baseline');
git('checkout', '-B', 'feat/test');

const fakeCodex = fakeAdapter({
  kind: 'codex',
  async runTurn({ onEvent, session }) {
    if (session.read_only !== true) throw new Error('自动审阅必须只读');
    const resultText = JSON.stringify({ verdict: 'pass', items: [] });
    onEvent({ type: 'thread.started', thread_id: 'thread_auto_1' });
    onEvent({ type: 'item.completed', item: { type: 'agent_message', text: resultText } });
    onEvent({ type: 'turn.completed' });
    return { externalRef: 'thread_auto_1', resultText, exitCode: 0, finalReason: 'completed' };
  },
  async exportSession() { throw new Error('no export'); }
});
const fakeOpenCode = fakeAdapter({
  kind: 'opencode',
  async runTurn({ text, session, onEvent }) {
    if (text.includes('AUTO_DIFF')) {
      const filePath = path.join(session.working_directory, 'base.txt');
      fs.appendFileSync(filePath, 'auto\n', 'utf8');
      onEvent({ type: 'tool_use', part: { tool: 'edit', state: { status: 'completed', input: { filePath } } } });
    }
    if (text.includes('UNATTRIBUTED')) {
      fs.writeFileSync(path.join(session.working_directory, 'changed-by-unknown.txt'), 'unknown\n');
    }
    onEvent({ type: 'step_start', part: { messageID: 'msg_auto_1' } });
    onEvent({ type: 'text', text: '收到', part: {} });
    onEvent({ type: 'step_finish', part: { reason: 'stop' } });
    return { externalRef: 'msg_auto_1', resultText: '收到', exitCode: 0, finalReason: 'stop' };
  },
  async exportSession() { return { outcome: 'succeeded', status: 'idle', lastText: '', messageCount: 0, messages: [] }; }
});

const { ok, done } = createSuite();
const rt = await openRuntime({
  dataDir: data, port: 46510,
  startOptions: { ports: [46510], adapters: [fakeOpenCode, fakeCodex], summarize: false },
  log: () => {}
});
const rawCall = apiClient(rt.url);
const call = async (method, url, body) => {
  const r = await rawCall(method, url, body);
  if (r.status < 200 || r.status >= 300) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};

try {
  const project = await call('POST', '/api/projects', { name: '自动送审项目', dirs: [{ path: repo, primary: true }] });
  const task = await call('POST', '/api/tasks', {
    classify: false, project: project.name, project_id: project.id, title: '自动送审', category: '开发'
  });
  const taskPath = '/api/tasks/' + encodeURIComponent(task.id);
  await call('POST', taskPath + '/context', { body: '目标：自动送审\n\n## 验收标准\n- 确认变更', expectedVersion: 0 });
  const dev = await call('POST', taskPath + '/sessions', { role: 'dev', agent: 'opencode', working_directory: repo });
  const review = await call('POST', taskPath + '/sessions', { role: 'review', agent: 'codex', working_directory: repo });
  await call('PATCH', taskPath, { auto_review_session_id: review.session.id });

  fs.appendFileSync(path.join(repo, 'base.txt'), 'pre-existing\n');
  for (const text of ['只是回复', 'UNATTRIBUTED 期间出现其他变化']) {
    const started = await call('POST', `/api/sessions/${encodeURIComponent(dev.session.id)}/turns`, { text });
    await waitFor(() => rt.core.getTurn(started.turn.id)?.status === 'completed', { intervalMs: 50, message: '开发轮未完成: ' + started.turn.id });
  }
  const skipped = await call('GET', taskPath + '/handoffs');
  ok('无本轮变更和来源未确认的改动均不自动送审', skipped.handoffs.length === 0, JSON.stringify(skipped.handoffs));

  await call('POST', taskPath + '/dispatch', { role: 'dev', answers: [{ question: '要做什么', answer: 'AUTO_DIFF 生成改动' }] });
  const handoff = await waitFor(async () => {
    const r = await call('GET', taskPath + '/handoffs');
    const h = (r.handoffs || []).find(x => x.role === 'review');
    return h?.status === 'delivered' ? h : null;
  }, { timeoutMs: 8000, intervalMs: 100 });
  ok('自动送审监听器产生 review handoff', handoff?.role === 'review', JSON.stringify(handoff));
  ok('自动送审 delivered', handoff?.status === 'delivered', String(handoff?.status));
  ok('自动送审材料包含本轮 Diff', /diff --git a\/base\.txt b\/base\.txt/.test(handoff?.body || ''));
  const all = await call('GET', taskPath + '/handoffs');
  ok('重复触发不重复送审', (all.handoffs || []).filter(h => h.role === 'review').length === 1);

  const detail = await call('GET', taskPath);
  ok('交办写入澄清并开始开发', detail.task.status === 'doing' && detail.task.brief.includes('要做什么'));
  ok('未配测试命令仍生成待人工确认的交付单', detail.delivery?.state === 'ready' && !detail.delivery?.test_id, JSON.stringify(detail.delivery));
  const file = await call('GET', taskPath + '/delivery?file=base.txt');
  ok('可以预览指定文件的本轮 Diff', file.delivery?.files?.some(item => item.file === 'base.txt' && item.diff?.includes('+auto')));

  for (const item of detail.delivery.acceptance) {
    await call('POST', `/api/reviews/${detail.delivery.review_id}/acceptance`, {
      itemId: item.id, deliveryId: detail.delivery.id, mode: 'manual'
    });
  }
  await call('POST', taskPath + '/sign-off', { acknowledgedDeliveryId: detail.delivery.id });
  ok('人工签字结案并移动任务', (await call('GET', taskPath)).task.status === 'done');
} finally {
  await rt.stop();
  rmDir(tmp);
}
done();
