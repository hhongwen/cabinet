// test-verification.mjs —— 1B 查证的解析、队列、去重与落库
//
// 不调真实模型：run 用假实现返回固定 JSON。只读分析本身的安全边界在
// test-readonly.mjs 里验，这里验「查完怎么存、怎么去重、怎么失败」。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';
import {
  requirementHash, shouldVerify, buildVerificationPrompt,
  parseVerificationOutput, createVerificationQueue
} from './verification.mjs';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-verify-test-'));
const core = createCore(tmp);
core.init();
const project = core.addProject('查证项目', { dirs: [{ path: tmp, primary: true }] });

function newTask(text = '优化轮询扫描凌晨通知频率') {
  return core.add({
    title: '查证样本', project: '查证项目', project_id: project.id,
    category: '开发', text
  });
}

console.log('\n=== 1. 需求版本 ===');
{
  const t = newTask();
  const h1 = requirementHash(t, project);
  const h2 = requirementHash({ ...t, payload: { ...t.payload, text: '换一句需求' } }, project);
  ok('同输入 hash 稳定', h1 === requirementHash(t, project));
  ok('改原文 hash 变化', h1 !== h2);
  ok('hash 是短串', /^[0-9a-f]{32}$/.test(h1));
}

console.log('\n=== 2. 触发条件 ===');
{
  const t = newTask();
  ok('开发 + 有目录触发', shouldVerify(t, project));
  ok('运维 + 有目录触发', shouldVerify({ ...t, category: '运维' }, project));
  ok('工作类不自动触发', !shouldVerify({ ...t, category: '工作' }, project));
  ok('没目录不触发', !shouldVerify(t, { ...project, dirs: [] }));
  ok('没项目不触发', !shouldVerify(t, null));
}

console.log('\n=== 3. 提示词 ===');
{
  const t = newTask('凌晨 0 点到 9 点通知太多');
  const p = buildVerificationPrompt(t, project);
  ok('带原始需求', p.includes('凌晨 0 点到 9 点通知太多'));
  ok('要求 JSON 结构', p.includes('"facts"'));
  ok('要求 path', p.includes('每条必须有 path'));
  ok('区分未核实', p.includes('运行环境未核实'));
}

console.log('\n=== 4. 解析 ===');
{
  const good = JSON.stringify({
    facts: [
      { claim: '每 10 分钟触发', path: 'scripts/install.ps1', line: 17, quote: 'Minutes 10' },
      { claim: '没有出处的事实', path: '' }
    ],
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

  const empty = parseVerificationOutput('');
  eq('空回答不崩', empty.ok, false);
}

console.log('\n=== 5. 队列：成功 / 去重 / 强制 / 失败 ===');
{
  let mode = 'ok';
  const run = async ({ runId }) => {
    if (mode === 'fail') throw new Error('模型超时');
    return {
      text: JSON.stringify({
        facts: [{ claim: '扫描在 monitor.py', path: 'src/nvrp/jobs/monitor.py', line: 1497 }],
        suggestions: [{ text: '投递层加时间窗', basis: 'monitor.py:499' }],
        questions: [{ question: '减少扫描还是延迟投递？', options: ['A', 'B'], impact: '时效不同' }],
        unverified: ['生产配置未核实']
      }),
      sessionId: 'ses_fake_' + runId,
      eventsFile: path.join(tmp, 'verifications', runId, 'events.jsonl'),
      meta: { repos: [{ name: '.', head_short: 'abc1234', dirty: false, dirty_files: 0 }] }
    };
  };

  const q = createVerificationQueue(core, {
    run, model: 'fake/model', baseDir: path.join(tmp, 'verifications'), timeoutMs: 1000
  });
  const t = newTask();
  const first = q.enqueue(t.id);
  eq('第一次入队', first.skipped, false);
  const done = await first.done;
  eq('查证完成', done.verification.state, 'done');
  eq('事实落库', done.verification.findings.facts[0].line, 1497);
  ok('会话 ID 落库', String(done.verification.session_id).startsWith('ses_fake_'));
  ok('事件路径落库', String(done.verification.events_file).includes('events.jsonl'));
  ok('快照版本落库', done.verification.snapshot_meta.repos[0].head_short === 'abc1234');

  const again = q.enqueue(t.id);
  eq('同版本重复触发被去重', again.skipped, true);
  eq('返回已有结果', again.verification.id, done.verification.id);

  const forced = q.enqueue(t.id, { force: true });
  eq('force 重新入队', forced.skipped, false);
  const forcedDone = await forced.done;
  ok('force 产生新记录', forcedDone.verification.id !== done.verification.id);
  eq('旧记录保留', core.getVerification(done.verification.id).state, 'done');
  eq('历史两条', core.listVerifications(t.id, 10).length, 2);

  mode = 'fail';
  const failed = q.enqueue(t.id, { force: true });
  const failedDone = await failed.done;
  eq('失败落 failed', failedDone.verification.state, 'failed');
  ok('失败保留原因', String(failedDone.verification.error).includes('模型超时'));

  mode = 'ok';
  const retry = q.enqueue(t.id);
  eq('失败后自动触发会新建', retry.skipped, false);
  await retry.done;
}

console.log('\n=== 6. Brief 带上查证事实，但不把建议写成目标 ===');
{
  const { createBriefWriter } = await import('./brief.mjs');
  let captured = '';
  const writer = createBriefWriter({
    backend: {
      chat: async ({ text }) => {
        captured = text;
        return { text: '## 目标\n测试', model: 'fake' };
      }
    }
  });
  const t = newTask('凌晨通知太多');
  const v = {
    state: 'done',
    session_id: 'ses_fake',
    findings: {
      facts: [{ claim: '每 10 分钟扫描', path: 'scripts/install.ps1', line: 17 }],
      suggestions: [{ text: '加静默窗口', basis: 'monitor.py:499' }],
      questions: [{ question: '少扫还是延迟发？', options: ['少扫', '延迟'], impact: '时效不同' }],
      unverified: ['生产配置未核实']
    }
  };
  await writer.write({ task: t, project: core.getProject(project.id), verification: v });
  ok('Brief 输入带仓库已回答', captured.includes('仓库已回答'));
  ok('Brief 输入带文件行号', captured.includes('scripts/install.ps1:17'));
  ok('Brief 输入把建议标成未确认', captured.includes('建议方案（未确认'));
  ok('Brief 输入保留待确认', captured.includes('仍需用户确认'));
  ok('Brief 输入保留未核实', captured.includes('运行环境未核实'));
}

console.log('\n=== 7. 目录缺失不假装成功 ===');
{
  const badProject = core.addProject('坏目录项目', { dirs: [{ path: path.join(tmp, '不存在') }] });
  const t = core.add({
    title: '坏目录', project: '坏目录项目', project_id: badProject.id,
    category: '开发', payload: { text: '查一下' }
  });
  const q = createVerificationQueue(core, {
    run: async () => { throw new Error('不该跑到这里'); },
    model: 'fake', baseDir: path.join(tmp, 'verifications')
  });
  const r = q.enqueue(t.id);
  eq('目录缺失时跳过', r.skipped, true);
  ok('原因说清目录', /目录不存在/.test(r.reason));
  eq('目录缺失留下失败记录', r.verification?.state, 'failed');
  ok('失败记录带原因', /目录不存在/.test(r.verification?.error || ''));
}

console.log('\n=== 8. 分类完成自动触发（即使 dev_ready=1 且 gaps 为空） ===');
{
  const { start } = await import('./server.mjs');
  const fakeAdapter = {
    kind: 'opencode',
    async available() { return true; },
    async ensureSession() { return { externalSessionId: 'ses_fake', created: true }; },
    async runTurn() { throw new Error('不该走 Agent Session'); },
    async exportSession() { throw new Error('no'); }
  };
  const started = await start(core, {
    port: 46439,
    ports: [46439],
    adapters: [fakeAdapter],
    _classifyMod: {
      createClassifier: () => ({
        async classify() {
          return {
            priority: 'p2', kind: 'text', title: '自动查证', category: '开发',
            project: '查证项目', reason: '常规', dev_ready: true, dev_gaps: [],
            model: 'fake', backend: 'fake'
          };
        }
      })
    },
    run: async ({ runId }) => ({
      text: JSON.stringify({
        facts: [{ claim: '自动触发成功', path: 'src/a.py', line: 1 }],
        suggestions: [], questions: [], unverified: []
      }),
      sessionId: 'ses_auto_' + runId,
      eventsFile: path.join(tmp, 'verifications', runId, 'events.jsonl'),
      meta: { repos: [] }
    }),
    model: 'fake/model'
  });
  try {
    const t = core.add({
      title: '自动查证任务', project: '查证项目', project_id: project.id,
      text: '这是一条已经说清楚、没有缺口的开发需求', classify_state: 'pending'
    });
    const classified = await started.queue.runOne(t.id);
    eq('初判可开工', classified.dev_ready, true);
    eq('初判缺口为空', classified.dev_gaps, []);
    let v = null;
    for (let i = 0; i < 60; i++) {
      v = core.latestVerification(t.id);
      if (v && ['done', 'partial', 'failed'].includes(v.state)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    eq('缺口为空仍然触发查证', v?.state, 'done');
    eq('事实落库', v?.findings?.facts?.[0]?.claim, '自动触发成功');
  } finally {
    await new Promise((r) => started.server.close(r));
  }
}

core.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
