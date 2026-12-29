// test-verification.mjs —— 1B 查证的解析、队列、去重与落库
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  requirementHash, shouldVerify, buildVerificationPrompt,
  parseVerificationOutput, createVerificationQueue,
  authorizationSnapshot, validateFindings, executionSummary
} from './verification.mjs';
import { createSuite, openCore, mkTmp, rmDir, writeFiles, fakeAdapter, waitFor } from './test-helpers.mjs';

const { ok, eq, throws, section, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-verify-test-');
let project = core.addProject('查证项目', { dirs: [{ path: tmp, primary: true }] });
project = core.updateProject(project.id, { verify_enabled: true, verify_dirs: [tmp], verify_model: 'fake/model' });

const MONITOR_REL = 'src/nvrp/jobs/monitor.py';
writeFiles(tmp, { [MONITOR_REL]: Array.from({ length: 1500 }, (_, i) => (i === 1496 ? 'scan_and_deliver()' : '#' + i)).join('\n') });

const newTask = (text = '优化轮询扫描凌晨通知频率') =>
  core.add({ title: '查证样本', project: '查证项目', project_id: project.id, category: '开发', text });

const baseDir = path.join(tmp, 'verifications');
const fakeRunResult = (runId, prepared, { claim = '当前文件', prefix = 'ses_fake_', findings, meta, result = { exitCode: 0, finalReason: 'stop', stderr: '' } } = {}) => ({
  text: JSON.stringify(findings || {
    facts: [{ claim, path: MONITOR_REL, line: 1497, quote: 'scan_and_deliver' }],
    suggestions: [], questions: [], unverified: []
  }),
  sessionId: prefix + runId,
  eventsFile: path.join(baseDir, runId, 'events.jsonl'),
  meta: meta ?? (prepared?.meta || {}),
  result, timedOut: false, aborted: false
});
const makeQueue = (run, extra = {}) => createVerificationQueue(core, { run, model: 'fake/model', baseDir, ...extra });

section('1. 需求版本');
{
  const t = newTask();
  const h1 = requirementHash(t, project);
  ok('同输入 hash 稳定', h1 === requirementHash(t, project));
  ok('改原文 hash 变化', h1 !== requirementHash({ ...t, payload: { ...t.payload, text: '换一句需求' } }, project));
  ok('hash 是短串', /^[0-9a-f]{32}$/.test(h1));

  const filesDir = path.join(tmp, 'attach-files');
  writeFiles(filesDir, { 'a.txt': 'one' });
  const t1 = { ...t, payload: { ...t.payload, files: ['a.txt'] } };
  const hA = requirementHash(t1, project, { filesDir });
  writeFiles(filesDir, { 'a.txt': 'two' });
  ok('附件内容变化使需求 hash 失效', hA !== requirementHash(t1, project, { filesDir }));
  ok('只改附件名不足以说明内容', hA !== requirementHash({ ...t, payload: { ...t.payload, files: [] } }, project, { filesDir }));

  const imagesDir = path.join(tmp, 'attach-images');
  writeFiles(imagesDir, { 'pic.png': 'image-one' });
  const ti = { ...t, payload: { ...t.payload, images: ['pic.png'] } };
  const iA = requirementHash(ti, project, { imagesDir });
  writeFiles(imagesDir, { 'pic.png': 'image-two' });
  ok('图片内容变化使需求 hash 失效', iA !== requirementHash(ti, project, { imagesDir }));
}

section('2. 触发条件');
{
  const t = newTask();
  ok('开发 + 有目录触发', shouldVerify(t, project));
  ok('运维 + 有目录触发', shouldVerify({ ...t, category: '运维' }, project));
  ok('工作类不自动触发', !shouldVerify({ ...t, category: '工作' }, project));
  eq('卡片可以打开非开发分类的自动查证', shouldVerify(core.patch(t.id, { category: '工作', verify_auto: true }), project), true);
  eq('卡片关闭优先于开发分类', shouldVerify(core.patch(t.id, { category: '开发', verify_auto: false }), project), false);
  const disabledQueue = createVerificationQueue(core, { model: 'fake' });
  eq('关闭自动查证时自动入队跳过', disabledQueue.enqueue(t.id).skipped, true);
  await disabledQueue.close();
  eq('恢复默认后按分类触发', shouldVerify(core.patch(t.id, { verify_auto: null }), project), true);
  ok('没目录不触发', !shouldVerify(t, { ...project, dirs: [] }));
  ok('没授权不触发', !shouldVerify(t, { ...project, verify_enabled: false }));
  ok('授权目录为空不触发', !shouldVerify(t, { ...project, verify_dirs: [] }));
  ok('没项目不触发', !shouldVerify(t, null));

  const auth = authorizationSnapshot(project);
  ok('授权快照启用', auth.enabled);
  eq('授权目录', auth.dirs, [tmp]);
  eq('授权模型', auth.model, 'fake/model');

  const off = core.addProject('未授权项目', { dirs: [{ path: tmp }] });
  const offTask = core.add({ title: '未授权任务', project: '未授权项目', project_id: off.id, category: '开发', text: '查一下' });
  ok('旧项目默认不自动查', !shouldVerify(offTask, core.getProject(off.id)));
  const offR = createVerificationQueue(core, { run: async () => { throw new Error('不该跑'); }, model: 'fake' }).enqueue(offTask.id);
  eq('未授权手动也排队失败', offR.skipped, true);
  ok('拒绝原因说清授权', /未开启查证授权/.test(offR.reason), offR.reason);
  eq('未授权不留下查证记录', core.listVerifications(offTask.id).length, 0);
  throws('查证目录必须是项目源目录子集', () => core.updateProject(project.id, { verify_dirs: [path.join(tmp, 'not-a-project-dir')] }), /子集/);
}

section('3. 提示词');
{
  const p = buildVerificationPrompt(newTask('凌晨 0 点到 9 点通知太多'), project);
  for (const [label, needle] of [
    ['带原始需求', '凌晨 0 点到 9 点通知太多'], ['要求 JSON 结构', '"facts"'],
    ['要求 path', '每条必须有 path'], ['区分未核实', '运行环境未核实']
  ]) ok(label, p.includes(needle));
}

section('4. 解析');
{
  const good = JSON.stringify({
    facts: [{ claim: '每 10 分钟触发', path: 'scripts/install.ps1', line: 17, quote: 'Minutes 10' }, { claim: '没有出处的事实', path: '' }],
    suggestions: [{ text: '在投递层加静默窗口', basis: 'monitor.py:1497' }],
    questions: [{ question: '0-9 点是少扫还是延迟发？', options: ['减少扫描', '延迟投递'], impact: '时效 vs 通知时间' }],
    unverified: ['生产 monitor.json 未核实']
  });
  const r = parseVerificationOutput('说明\n```json\n' + good + '\n```\n结束');
  eq('解析成功', r.ok, true);
  eq('有出处的事实保留', r.findings.facts.length, 1);
  eq('行号保留', r.findings.facts[0].line, 17);
  eq('建议保留', r.findings.suggestions.length, 1);
  eq('待确认保留', r.findings.questions.length, 1);
  eq('未核实保留', r.findings.unverified.length, 1);

  const bad = parseVerificationOutput('这不是 JSON，只是一段回答');
  eq('非 JSON 判 partial', bad.ok, false);
  eq('原始回答保留', bad.raw.includes('不是 JSON'), true);
  eq('结构为空', bad.findings.facts.length, 0);
  eq('空回答不崩', parseVerificationOutput('').ok, false);
}

section('4b. 引用核验');
{
  const ws = mkTmp('ti-verify-ws-');
  writeFiles(ws, { 'src/a.py': 'first\nscan_and_deliver()\nthird\n' });
  const checkFact = (fact) => validateFindings({ facts: [fact], suggestions: [], questions: [], unverified: [] }, ws);
  const good = checkFact({ claim: '扫描', path: 'src/a.py', line: 2, quote: 'scan_and_deliver' });
  eq('真实引用通过', good.findings.facts.length, 1);
  eq('引用标记已核验', good.findings.facts[0].check, 'path+line+quote');
  const badPath = checkFact({ claim: '假路径', path: 'src/nope.py', line: 1, quote: '' });
  eq('假路径被移出事实', badPath.findings.facts.length, 0);
  ok('假路径进入未核实', badPath.findings.unverified.some((x) => /文件不存在/.test(x)));
  eq('错行被移出事实', checkFact({ claim: '错行', path: 'src/a.py', line: 99, quote: '' }).findings.facts.length, 0);
  eq('错原文被移出事实', checkFact({ claim: '错原文', path: 'src/a.py', line: 2, quote: 'not here' }).findings.facts.length, 0);
  eq('执行摘要有终态', executionSummary({ result: { exitCode: 0, finalReason: 'stop' }, meta: { truncated: false } }).final_reason, 'stop');
  const failedExec = executionSummary({ result: { exitCode: 1, finalReason: null }, meta: { truncated: false } });
  ok('非零退出不算成功', failedExec.exit_code === 1 && failedExec.final_reason === null);
  eq('截断被记录', executionSummary({ result: { exitCode: 0, finalReason: 'stop' }, meta: { truncated: true } }).truncated, true);
  rmDir(ws);
}

section('5. 队列：成功 / 去重 / 强制 / 失败');
{
  let mode = 'ok';
  const q = makeQueue(async ({ runId, prepared }) => {
    if (mode === 'fail') throw new Error('模型超时');
    return fakeRunResult(runId, prepared, {
      findings: {
        facts: [{ claim: '扫描在 monitor.py', path: MONITOR_REL, line: 1497, quote: 'scan_and_deliver' }],
        suggestions: [{ text: '投递层加时间窗', basis: 'monitor.py:499' }],
        questions: [{ question: '减少扫描还是延迟投递？', options: ['A', 'B'], impact: '时效不同' }],
        unverified: ['生产配置未核实']
      },
      meta: { ...(prepared?.meta || {}), repos: [{ name: '.', head_short: 'abc1234', dirty: false, dirty_files: 0 }] }
    });
  }, { timeoutMs: 1000 });
  const t = newTask();
  const first = q.enqueue(t.id);
  eq('第一次入队', first.skipped, false);
  const res = await first.done;
  eq('查证完成', res.verification.state, 'done');
  eq('事实落库', res.verification.findings.facts[0].line, 1497);
  ok('会话 ID 落库', String(res.verification.session_id).startsWith('ses_fake_'));
  ok('事件路径落库', String(res.verification.events_file).includes('events.jsonl'));
  ok('快照版本落库', res.verification.snapshot_meta.repos[0].head_short === 'abc1234');

  const again = q.enqueue(t.id);
  eq('同版本重复触发被去重', again.skipped, true);
  eq('返回已有结果', again.verification.id, res.verification.id);

  const forced = q.enqueue(t.id, { force: true });
  eq('force 重新入队', forced.skipped, false);
  const forcedDone = await forced.done;
  ok('force 产生新记录', forcedDone.verification.id !== res.verification.id);
  eq('旧记录保留', core.getVerification(res.verification.id).state, 'done');
  eq('历史两条', core.listVerifications(t.id, 10).length, 2);

  mode = 'fail';
  const failedDone = await q.enqueue(t.id, { force: true }).done;
  eq('失败落 failed', failedDone.verification.state, 'failed');
  ok('失败保留原因', String(failedDone.verification.error).includes('模型超时'));

  mode = 'ok';
  const retry = q.enqueue(t.id);
  eq('失败重跑不覆盖上一条有效结果', retry.skipped, true);
  eq('仍返回上一次有效结果', retry.verification.state, 'done');
}

section('5b. 快照/工作区变化使旧结果失效');
{
  const t = newTask('改动文件后要重新查');
  const q = makeQueue(async ({ runId, prepared }) => fakeRunResult(runId, prepared, { prefix: 'ses_change_' }));
  const a = await q.enqueue(t.id).done;
  eq('首次完成', a.verification.state, 'done');
  fs.appendFileSync(path.join(tmp, MONITOR_REL), '\nchanged\n', 'utf8');
  const second = q.enqueue(t.id);
  eq('工作区变化不复用旧结果', second.skipped, false);
  const b = await second.done;
  eq('新结果完成', b.verification.state, 'done');
  ok('旧结果仍在历史里', core.getVerification(a.verification.id).state === 'done');
  ok('新快照 hash 不同', a.verification.snapshot_hash !== b.verification.snapshot_hash);
}

section('5c. 异步晚返回不污染新版本');
{
  const t = newTask('晚返回测试');
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = makeQueue(async ({ runId, prepared }) => {
    await gate;
    return fakeRunResult(runId, prepared, { claim: '旧快照事实', prefix: 'ses_late_' });
  });
  const job = q.enqueue(t.id);
  await delay(80);
  fs.appendFileSync(path.join(tmp, MONITOR_REL), '\nwhile-running\n', 'utf8');
  release();
  const res = await job.done;
  eq('晚返回被标 superseded', res.verification.state, 'superseded');
  ok('过期原因可读', /变化|过期/.test(res.verification.error), res.verification.error);
}

section('5c2. 运行中撤权，旧回包不得生效');
{
  const t = newTask('撤权在途测试');
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = makeQueue(async ({ runId, prepared }) => {
    await gate;
    return fakeRunResult(runId, prepared, { claim: '旧授权事实', prefix: 'ses_revoke_' });
  });
  const job = q.enqueue(t.id);
  await delay(80);
  core.updateProject(project.id, { verify_enabled: false });
  release();
  const res = await job.done;
  eq('撤权后回包 superseded', res.verification.state, 'superseded');
  ok('撤权原因可读', /授权|过期|变化/.test(res.verification.error), res.verification.error);
  throws('过期结果不能改开工', () => core.setVerificationDecision(res.verification.id, 'proceed'), /有效版本/);
  eq('开工状态未被改动', core.getTask(t.id).dev_ready, true);
  core.updateProject(project.id, { verify_enabled: true });
}

section('5d. CLI 非成功 / 缺终态不标成功');
{
  const t = newTask('执行失败测试');
  const q = makeQueue(async ({ runId, prepared }) => fakeRunResult(runId, prepared, {
    claim: '文件存在', prefix: 'ses_bad_', result: { exitCode: 1, finalReason: null, stderr: 'boom' }
  }));
  const res = await q.enqueue(t.id).done;
  eq('非零退出标 failed', res.verification.state, 'failed');
  ok('失败原因可见', /没有正常结束/.test(res.verification.findings.unverified.join(' ')), JSON.stringify(res.verification.findings.unverified));
}

section('6. Brief 带上查证事实，但不把建议写成目标');
{
  const { createBriefWriter } = await import('./brief.mjs');
  let captured = '';
  const writer = createBriefWriter({ backend: { chat: async ({ text }) => { captured = text; return { text: '## 目标\n测试', model: 'fake' }; } } });
  const v = {
    state: 'done', session_id: 'ses_fake',
    findings: {
      facts: [{ claim: '每 10 分钟扫描', path: 'scripts/install.ps1', line: 17 }],
      suggestions: [{ text: '加静默窗口', basis: 'monitor.py:499' }],
      questions: [{ question: '少扫还是延迟发？', options: ['少扫', '延迟'], impact: '时效不同' }],
      unverified: ['生产配置未核实']
    }
  };
  await writer.write({ task: newTask('凌晨通知太多'), project: core.getProject(project.id), verification: v });
  for (const [label, needle] of [
    ['Brief 输入带仓库已回答', '仓库已回答'], ['Brief 输入带文件行号', 'scripts/install.ps1:17'],
    ['Brief 输入把建议标成未确认', '建议方案（未确认'], ['Brief 输入保留待确认', '仍需用户确认'],
    ['Brief 输入保留未核实', '运行环境未核实']
  ]) ok(label, captured.includes(needle));
}

section('7. 目录缺失不假装成功');
{
  const missingDir = path.join(tmp, '不存在');
  const badProject = core.addProject('坏目录项目', { dirs: [{ path: missingDir }] });
  core.updateProject(badProject.id, { verify_enabled: true, verify_dirs: [missingDir], verify_model: 'fake' });
  const t = core.add({ title: '坏目录', project: '坏目录项目', project_id: badProject.id, category: '开发', payload: { text: '查一下' } });
  const r = makeQueue(async () => { throw new Error('不该跑到这里'); }, { model: 'fake' }).enqueue(t.id);
  eq('目录缺失时跳过', r.skipped, true);
  ok('原因说清目录', /目录不存在/.test(r.reason));
  eq('目录缺失留下失败记录', r.verification?.state, 'failed');
  ok('失败记录带原因', /目录不存在/.test(r.verification?.error || ''));
}

section('7b. 未决取舍与用户决定');
{
  const t = newTask('需要业务取舍');
  const v = core.ensureVerification({ taskId: t.id, requirementHash: 'decision-hash' });
  core.finishVerification(v.id, {
    state: 'done', model: 'fake',
    findings: { facts: [], suggestions: [], questions: [{ question: 'A 还是 B？', options: ['A', 'B'], impact: '时效' }], unverified: [] }
  });
  eq('有未决问题标阻塞', core.getTask(t.id).verify_blocked, true);
  const blocked = core.setVerificationDecision(v.id, 'blocked', '需要先确认');
  eq('转待澄清 dev_ready=0', blocked.task.dev_ready, false);
  eq('用户决定已记录', blocked.verification.user_decision, 'blocked');
  const proceed = core.setVerificationDecision(v.id, 'proceed', '按 A 做');
  eq('确认开工 dev_ready=1', proceed.task.dev_ready, true);
  eq('开工来源是用户', proceed.task.dev_ready_source, 'user');
  eq('确认后解除阻塞', proceed.task.verify_blocked, false);
}

section('7c. 停止 / 关闭查证队列');
{
  const t = newTask('停止队列');
  const q = makeQueue(({ signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ text: '{"facts":[],"suggestions":[],"questions":[],"unverified":[]}', meta: {}, result: { exitCode: 0, finalReason: 'stop' }, timedOut: false, aborted: false }), 5000);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('已取消'), { aborted: true })); }, { once: true });
  }));
  const job = q.enqueue(t.id);
  if (job.skipped) ok('测试前置：应已排队', false, job.reason);
  else {
    await delay(100);
    await q.stop();
    eq('停止后在途状态 cancelled', (await job.done).verification.state, 'cancelled');
    eq('关队列后不再接新活', q.enqueue(t.id).skipped, true);
  }
}

section('7d. 授权撤销阻止已排队任务启动');
{
  const t = newTask('授权撤销');
  const q = makeQueue(async () => ({ text: '{"facts":[],"suggestions":[],"questions":[],"unverified":[]}', meta: {}, result: { exitCode: 0, finalReason: 'stop' }, timedOut: false, aborted: false }));
  const prepared = q.prepare(t.id);
  if (prepared.skipped) ok('测试前置：应已准备', false, prepared.reason);
  else {
    core.updateProject(project.id, { verify_enabled: false });
    const result = await q.runPrepared(prepared);
    eq('撤销后不启动', result.verification.state, 'failed');
    ok('撤销原因可读', /撤销|变更/.test(result.verification.error));
    core.updateProject(project.id, { verify_enabled: true, verify_dirs: [tmp], verify_model: 'fake/model' });
  }
}

if (!process.argv.includes('--offline')) {
  section('8. 分类完成自动触发（即使 dev_ready=1 且 gaps 为空）');
  const { start } = await import('./server.mjs');
  const started = await start(core, {
    port: 46439, ports: [46439],
    adapters: [fakeAdapter({
      ensureSession: async () => ({ externalSessionId: 'ses_fake', created: true }),
      runTurn: async () => { throw new Error('不该走 Agent Session'); },
      exportSession: async () => { throw new Error('no'); }
    })],
    _classifyMod: {
      createClassifier: () => ({
        async classify() {
          return { priority: 'p2', kind: 'text', title: '自动查证', category: '开发', project: '查证项目', reason: '常规', dev_ready: true, dev_gaps: [], model: 'fake', backend: 'fake' };
        }
      })
    },
    run: async ({ runId, prepared }) => fakeRunResult(runId, prepared, { claim: '自动触发成功', prefix: 'ses_auto_', meta: prepared?.meta || { repos: [] } }),
    model: 'fake/model'
  });
  try {
    const t = core.add({ title: '自动查证任务', project: '查证项目', project_id: project.id, text: '这是一条已经说清楚、没有缺口的开发需求', classify_state: 'pending' });
    const classified = await started.queue.runOne(t.id);
    eq('初判可开工', classified.dev_ready, true);
    eq('初判缺口为空', classified.dev_gaps, []);
    const v = await waitFor(() => {
      const latest = core.latestVerification(t.id);
      return latest && ['done', 'partial', 'failed'].includes(latest.state) ? latest : null;
    }, { timeoutMs: 3000, intervalMs: 50 });
    eq('缺口为空仍然触发查证', v?.state, 'done');
    eq('事实落库', v?.findings?.facts?.[0]?.claim, '自动触发成功');
  } finally {
    await new Promise((r) => started.server.close(r));
  }
}

done(cleanup);
