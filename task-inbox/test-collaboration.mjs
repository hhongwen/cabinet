import assert from 'node:assert/strict';
// test-collaboration.mjs —— 1B-2 协议、角色材料与协作动态
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';
import {
  parseCollaborationProtocol, parseReviewResult, buildMaterialPreview, buildCollaborationTimeline,
  REVIEW_SCHEMA, ROLES
} from './collaboration.mjs';
import { buildRecallPrompt, parseRecall, scoreRecall } from './recall.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

console.log('\n=== 1. 协议 v1 ===');
{
  const good = JSON.stringify({
    protocol_version: 1,
    outcome: 'request_review',
    summary: '完成静默窗口实现',
    artifact_refs: ['art_1'],
    unresolved: ['严重告警是否穿透'],
    next_action: { role: 'review', reason: '核对穿透逻辑' }
  });
  const r = parseCollaborationProtocol('说明\n```json\n' + good + '\n```', { allowedArtifactIds: ['art_1'] });
  eq('有效协议 state', r.state, 'valid');
  eq('outcome 保留', r.intent.outcome, 'request_review');
  eq('下一步角色', r.intent.nextAction.role, 'review');

  const unknown = parseCollaborationProtocol('{"protocol_version":2,"outcome":"completed","summary":"x"}');
  eq('未知版本 unknown', unknown.state, 'unknown');

  const badRole = parseCollaborationProtocol(JSON.stringify({
    protocol_version: 1, outcome: 'request_review', summary: 'x',
    next_action: { role: 'admin' }
  }));
  eq('未知角色 invalid', badRole.state, 'invalid');
  ok('错误说清角色', badRole.errors.some((e) => /角色/.test(e)));

  const cross = parseCollaborationProtocol(JSON.stringify({
    protocol_version: 1, outcome: 'completed', summary: 'x', artifact_refs: ['art_other']
  }), { allowedArtifactIds: ['art_1'] });
  eq('跨任务证据 invalid', cross.state, 'invalid');
  ok('错误说清引用', cross.errors.some((e) => /证据引用/.test(e)));

  eq('无协议 absent', parseCollaborationProtocol('普通回答').state, 'absent');
  eq('坏 JSON invalid', parseCollaborationProtocol('{"protocol_version":1,').state, 'invalid');
}

console.log('\n=== 1b. 三分流审阅回执 ===');
{
  const pass = parseReviewResult(JSON.stringify({
    verdict: 'pass', summary: '通过', must_fix: [], need_decision: [], optional: []
  }));
  eq('合法 pass', pass.verdict, 'pass');
  eq('合法 pass 不算解析失败', pass.parse_failed, false);

  const missing = parseReviewResult('{"verdict":"pass"}');
  eq('缺字段仍退回', missing.verdict, 'changes_requested');
  eq('缺字段标记解析失败', missing.parse_failed, true);

  const must = parseReviewResult(JSON.stringify({
    verdict: 'pass', summary: '还有硬伤',
    must_fix: [{ severity: 'blocker', file: 'a.js', summary: '补异常分支' }],
    need_decision: [], optional: []
  }));
  eq('pass 但有必改项被纠正', must.verdict, 'changes_requested');
  eq('必改项保留', must.must_fix[0].summary, '补异常分支');
  eq('兼容 items 带 id', must.items[0].id, 'r1');

  const decision = parseReviewResult(JSON.stringify({
    verdict: 'changes_requested', summary: '需要拍板',
    must_fix: [], need_decision: [{ question: '选 A 还是 B', options: ['A', 'B'] }], optional: []
  }));
  eq('待决定保留', decision.need_decision[0].question, '选 A 还是 B');

  const legacy = parseReviewResult(JSON.stringify({
    verdict: 'changes_requested',
    items: [{ severity: 'blocker', summary: '必须修' }, { summary: '建议改名' }]
  }));
  eq('旧格式 blocker 归必改', legacy.must_fix.length, 1);
  eq('旧格式普通建议归可选', legacy.optional[0].summary, '建议改名');
  eq('旧格式不误判解析失败', legacy.parse_failed, false);

  const broken = parseReviewResult('这不是 JSON\n- 请补测试');
  eq('非法 JSON 保守退回', broken.verdict, 'changes_requested');
  eq('非法 JSON 标记解析失败', broken.parse_failed, true);
  eq('非法 JSON 保留可读条目', broken.items[0].summary, '请补测试');
  ok('审阅 Schema 覆盖五字段',
    ['verdict', 'summary', 'must_fix', 'need_decision', 'optional']
      .every(key => REVIEW_SCHEMA.required.includes(key)));
  const checkStrictSchema = (node, label = 'root') => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object') {
      eq(label + ' 禁止额外属性', node.additionalProperties, false);
      const propKeys = Object.keys(node.properties || {});
      const req = new Set(node.required || []);
      ok(label + ' required 覆盖全部 properties（Codex strict JSON Schema）',
        propKeys.every(k => req.has(k)));
      for (const k of propKeys) checkStrictSchema(node.properties[k], label + '.' + k);
    }
    if (node.type === 'array' && node.items) checkStrictSchema(node.items, label + '[]');
  };
  checkStrictSchema(REVIEW_SCHEMA);
}

console.log('\n=== 2. 角色材料 ===');
{
  const task = { id: 't1', title: '通知降频', brief: '把凌晨通知降频', payload: { text: '原文' } };
  const context = { version: 2, source: 'manual', body: '目标：只压投递' };
  const verification = {
    id: 'v1', requirement_hash: 'rh',
    findings: { facts: [{ claim: '每 10 分钟', path: 'a.py', line: 1 }],
      questions: [{ question: '是否穿透失败' }], unverified: ['生产配置'] }
  };
  const artifacts = [{ id: 'art1', kind: 'events', path: 'sessions/a.jsonl', sha256: 'abc' }];
  const p = buildMaterialPreview({ task, role: 'review', context, verification, artifacts });
  ok('按角色输出', p.body.includes('审阅职责'));
  ok('带目标', p.body.includes('把凌晨通知降频'));
  ok('带共识版本', p.body.includes('当前共识 v2'));
  ok('带查证事实', p.body.includes('每 10 分钟'));
  ok('带待确认', p.body.includes('是否穿透失败'));
  ok('带证据 hash', p.body.includes('sha256:abc'));
  eq('refs 固定版本', p.refs.context_version, 2);
  eq('refs 证据', p.refs.artifact_ids, ['art1']);
  ok('hash 稳定', p.hash === buildMaterialPreview({ task, role: 'review', context, verification, artifacts }).hash);
  const enhanced = buildMaterialPreview({
    task, role: 'review', context, planText: '方案原文：先做只读分析。',
    previousReview: { summary: '上次要求补测试', must_fix: [{ file: 'a.js', summary: '补异常' }] },
    skill: { name: 'design-review', text: '技能正文：先找硬伤。', fallback: false }
  });
  ok('带待审方案原文', enhanced.body.includes('方案原文：先做只读分析。'));
  ok('带上次审阅意见', enhanced.body.includes('上次要求补测试'));
  ok('带技能正文', enhanced.body.includes('技能正文：先找硬伤。'));
  let bad = null;
  try { buildMaterialPreview({ task, role: 'admin' }); } catch (e) { bad = e.message; }
  ok('未知角色被拒', /未知角色/.test(String(bad)));
  eq('角色清单包含 review', ROLES.includes('review'), true);

  // 审阅材料不得截断长方案和已并入方案的长共识：截断会让模型只审前半段却给出通过。
  const longPlan = '# 超长方案\n' + '方案细节。\n'.repeat(3000) + '\nPLAN_TAIL_END';
  const longContext = { version: 4, source: 'plan-review:x', body: '共识前缀\n' + '约束。\n'.repeat(2500) + '\nCONTEXT_TAIL_END' };
  const longPlanPreview = buildMaterialPreview({ task, role: 'review', context: longContext, planText: longPlan });
  ok('待审方案原文完整保留', longPlanPreview.body.includes('PLAN_TAIL_END') && !longPlanPreview.body.includes('待审方案（原文）\n# 超长方案\n[已截断]'));
  ok('方案审阅时完整保留当前共识', longPlanPreview.body.includes('CONTEXT_TAIL_END'));
  const longImplPreview = buildMaterialPreview({ task, role: 'review', context: longContext });
  ok('实现审阅材料完整保留长共识', longImplPreview.body.includes('CONTEXT_TAIL_END'));

  const wsReview = buildMaterialPreview({
    task, role: 'review', context: longContext,
    allowWorkspaceRead: true,
    workspaceSummary: '当前分支：feat/demo\nM a.py',
    artifacts: [{ id: 'art_big', kind: 'diff', path: 'd.diff', sha256: 'abc', excerpt: 'x'.repeat(25000) }]
  });
  ok('只读工作区审阅允许读盘核实', wsReview.body.includes('直接读取仓库源码') && !wsReview.body.includes('只依据以上材料'));
  ok('只读工作区审阅带累计变更摘要', wsReview.body.includes('工作区累计变更') && wsReview.body.includes('feat/demo'));
  ok('超 24KB diff 截断提示直接读工作区', wsReview.body.includes('Diff 超长已截断，完整内容请直接读取工作区文件'));

  const dupBody = '## 完整方案\nUNIQUE_DEDUP_MARKER\n步骤一、步骤二';
  const dedupPreview = buildMaterialPreview({
    task: { ...task, brief: dupBody }, role: 'review',
    context: { version: 8, source: 'dispatch', body: dupBody + '\n\n## 补充决定\nA' }
  });
  eq('brief 已被共识包含时审阅材料只注入一次', dedupPreview.body.split('UNIQUE_DEDUP_MARKER').length - 1, 1);
}

console.log('\n=== 3. 协作动态 ===');
{
  const items = buildCollaborationTimeline({
    task: { id: 't1', title: 'T', created_at: '2026-12-02T01:00:00Z' },
    verifications: [{ id: 'v1', state: 'done', created_at: '2026-12-02T02:00:00Z', finished_at: '2026-12-02T02:05:00Z' }],
    contexts: [{ version: 1, source: 'manual', created_at: '2026-12-02T03:00:00Z' }],
    artifacts: [{ id: 'a1', kind: 'events', path: 'a.jsonl', sha256: 'abcdef', created_at: '2026-12-02T02:30:00Z' }],
    turns: [{ id: 'turn1', status: 'completed', summary: '完成', created_at: '2026-12-02T04:00:00Z' }],
    intents: [{ id: 'i1', outcome: 'request_review', summary: '请审阅', created_at: '2026-12-02T04:10:00Z', state: 'valid' }],
    materials: [{ id: 'm1', role: 'review', hash: '1234567890', created_at: '2026-12-02T04:20:00Z' }]
  });
  ok('动态按时间倒序', items[0].at >= items[items.length - 1].at);
  ok('包含 Turn', items.some((x) => x.kind === 'turn'));
  ok('包含意图', items.some((x) => x.kind === 'intent'));
  ok('包含材料', items.some((x) => x.kind === 'material'));
}

console.log('\n=== 3b. 独立复述 ===');
{
  const prompt = buildRecallPrompt('任务材料：目标 A；验收 B');
  ok('复述提示带材料', prompt.includes('目标 A'));
  const good = parseRecall(JSON.stringify({
    goal: '目标 A', status: '进行中', acceptance: ['验收 B'],
    evidence: ['art1'], unresolved: ['问题 C']
  }));
  eq('复述解析 ok', good.ok, true);
  const score = scoreRecall(good.recall, {
    goal: '目标 A', status: '进行中', acceptance: ['验收 B'], evidence: ['art1'], unresolved: ['问题 C']
  });
  eq('复述覆盖完整', score.ok, true);
  const miss = scoreRecall(good.recall, { unresolved: ['问题 D'] });
  eq('漏掉待决项失败', miss.ok, false);
  eq('无 JSON invalid', parseRecall('普通文字').ok, false);
}

console.log('\n=== 4. 落库 ===');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-collab-'));
  const core = createCore(tmp); core.init();
  const t = core.add({ title: '协作任务', project: 'Cabinet' });
  const limit = '字'.repeat(200000);
  core.saveTaskContext(t.id, {body:limit});
  let refused = false;
  try { core.saveTaskContext(t.id, {body:limit + '尾'}); }
  catch (err) { refused = /超过 20 万字符/.test(err.message); }
  ok('共识超限拒绝写入且原版本保持完整', refused && core.getTaskContext(t.id).version === 1
    && core.getTaskContext(t.id).body === limit);
  const i = core.addCollaborationIntent({
    taskId: t.id, turnId: 'turn1', protocolVersion: 1, outcome: 'request_review',
    summary: '请审阅', artifactRefs: ['a1'], state: 'valid', errors: []
  });
  ok('意图落库', !!i.id);
  eq('意图可列回', core.listCollaborationIntents(t.id)[0].outcome, 'request_review');
  const m = core.saveMaterialPreview({ taskId: t.id, role: 'dev', body: '材料', refs: { a: 1 }, hash: 'h1' });
  ok('材料落库', !!m.id);
  eq('最新材料', core.latestMaterialPreview(t.id, 'dev').hash, 'h1');
  core.close(); fs.rmSync(tmp, { recursive: true, force: true });
}

import {ruleKey,mergeRules,routeReview,projectLegacy,verificationQuestionId} from './plan-rules.mjs';
import {planInputs} from './plan-material.mjs';
import {parseVerificationOutput} from './verification.mjs';

{
  const rules = mergeRules([], [{id:'d1',question:'一、按月汇总？',answer:'是',version:1}]);
  eq('明确题号不重复',rules[0].key,ruleKey('按月汇总?'));
  ok('小数含义不同',ruleKey('1.5%')!==ruleKey('2.5%'));
  const ask = (question,impact='') => ({question,options:['是','否'],impact});
  const review = {must_fix:[],need_decision:[
    ask('[查证] 字段是否存在'),ask('按月汇总'),ask('[变更:d1] 改为季度？'),
    ask('[变更:d1] 改为季度？','结算周期已调整'),ask('是否归档'),ask('是否归档？')
  ]};
  const routed = routeReview(review,rules);
  eq('查证、重复、无依据变更转回规划',routed.must_fix.length,3);
  eq('保留有据变更和新的业务取舍',routed.need_decision.length,2);
  eq('保留原始回执',review.need_decision.length,6);
  const next = mergeRules(rules,[{id:'d2',key:routed.need_decision[0].rule_key,question:'改为季度？',answer:'是',version:2}]);
  eq('变更引用旧规则',next[0].supersedes[0],'d1');
  eq('重复合并幂等',mergeRules(next,next).length,1);
  const first = planInputs({task:{title:'示例'}});
  ok('首轮不虚构材料', !first.previousReview && !first.verification && !first.context);
  const evidence = {findings:{facts:[{claim:'存在'}],questions:[ask('按月汇总'),ask('是否归档')],unverified:['未实测']}};
  const material = planInputs({task:{brief:'目标',payload:{text:'目标'}},context:{body:'目标'},verification:evidence,rules,
    previousReview:{summary:'旧摘要',must_fix:[{summary:'补测'}],need_decision:evidence.findings.questions}});
  eq('查证只过滤已回答项',material.verification.findings.questions.length,1);
  eq('不修改证据',evidence.findings.questions.length,2);
  eq('未知风险仍保留',material.verification.findings.unverified[0],'未实测');
  eq('复核保留必改',material.previousReview.must_fix[0].summary,'补测');
  eq('复核保留未决',material.previousReview.need_decision[0].question,'是否归档');
  ok('正文没有重复目标',!material.task.brief && !material.task.payload.text);
  const previous = {version:1,requirement_hash:'a',structured:{plan_rules:rules}};
  const rewrite = {source:'consensus',version:2,body:'新正文',requirement_hash:'a'};
  const project = c => projectLegacy(c,[],[previous,c]);
  eq('同指纹 AI 整理保留决定',project(rewrite).structured.plan_rules.length,1);
  ok('新需求不继承',!project({...rewrite,requirement_hash:'b'}).structured);
  ok('手工修改不猜测',!project({...rewrite,source:'manual'}).structured);

  // 查证问题稳定短 ID：跨问法改写仍可确定性关联过滤
  const parsedV = parseVerificationOutput(JSON.stringify({
    facts: [], suggestions: [], unverified: [],
    questions: [
      { question: '一、历史数据是否参与本次汇总？', options: ['参与', '不参与'], impact: '影响总额' },
      { question: '未税还是含税展示？', options: ['含税', '未税'], impact: '影响财务对账' }
    ]
  }));
  const q1 = parsedV.findings.questions[0];
  const q2 = parsedV.findings.questions[1];
  ok('查证解析附带稳定 vq_ ID', /^vq_[a-f0-9]{8}$/.test(q1.id));
  eq('同问题去题号后 ID 一致', q1.id, verificationQuestionId('历史数据是否参与本次汇总?'));
  const previewWithId = buildMaterialPreview({ task: { title: '返利' }, role: 'review', verification: parsedV });
  ok('材料预览附带查证题 ID', previewWithId.body.includes('[' + q1.id + ']'));

  // 审阅引用 [vq_...] 时提取关联 ID 并展示干净题干；确认后换一种问法再引用同 ID 会被拦截进 must_fix
  const rFirst = routeReview({ must_fix: [], need_decision: [
    ask('[' + q1.id + '] 2025 年以前的旧返利记录还要算进来吗？', '汇总口径')
  ] }, []);
  eq('提取关联 vq_ ID', rFirst.need_decision[0].verification_question_id, q1.id);
  eq('展示题干去掉前缀', rFirst.need_decision[0].question, '2025 年以前的旧返利记录还要算进来吗？');
  const vqRules = mergeRules([], [{
    id: 'dec_vq1', key: rFirst.need_decision[0].rule_key,
    question: rFirst.need_decision[0].question, answer: '不参与', version: 1,
    verification_question_id: q1.id
  }]);
  const rAgain = routeReview({ must_fix: [], need_decision: [
    ask('[' + q1.id + '] 老年度返利明细是否一并计入？', '重复追问')
  ] }, vqRules);
  eq('同 vq_ ID 换问法转回 must_fix', rAgain.must_fix.length, 1);
  eq('同 vq_ ID 不再重复建决策', rAgain.need_decision.length, 0);

  const filtered = planInputs({ verification: { findings: parsedV.findings }, rules: vqRules });
  eq('按 vq_ ID 过滤改写后的查证题', filtered.verification.findings.questions.length, 1);
  eq('未关联的另一题保留', filtered.verification.findings.questions[0].id, q2.id);

  const baseContext={body:'共识',version:1,structured:{plan_rules:vqRules}};
  const linked=planInputs({context:baseContext,verification:parsedV,rules:vqRules});
  const linkedPreview=buildMaterialPreview({...linked,role:'review',planText:'方案'});
  ok('查证题移出待确认后仍可引用',linkedPreview.body.includes('['+q1.id+'] → [dec_vq1]'));
  ok('已解决题不再待确认',!linkedPreview.body.includes('待确认 ['+q1.id+']'));
  eq('引用不回写共识',baseContext.body,'共识');

  // 单条决策确认带 verification_question_id 时写入 plan_rules 且保留已有规则
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-vq-'));
  const core2 = createCore(tmp2); core2.init();
  const t2 = core2.add({ title: '查证关联任务', project: 'Cabinet' });
  const vRec = core2.ensureVerification({ taskId: t2.id, requirementHash: 'rh1', snapshotHash: 'sh1', sourceHash: 'sr1', authorizationHash: 'ah1' });
  core2.finishVerification(vRec.id, { state: 'done', findings: { facts: [], suggestions: [], unverified: [], questions: [{ question: '是否按渠道拆分？', options: ['是', '否'] }] } });
  const loadedV = core2.getVerification(vRec.id);
  const vqId = loadedV.findings.questions[0].id;
  ok('落库读取自动补齐 vq_ ID', /^vq_[a-f0-9]{8}$/.test(vqId));
  const dVq = core2.createDecision({
    taskId: t2.id, question: '页面要不要分渠道列示？', options: [{ id: 'a', label: '拆分' }, { id: 'b', label: '合并' }],
    evidence: { verification_id: vRec.id, verification_question_id: vqId }
  });
  const confirmed = core2.confirmDecision(dVq.id, { optionId: 'a', note: '按一级渠道' });
  eq('单条确认写入 verification_question_id 到 plan_rules', confirmed.context.structured.plan_rules[0].verification_question_id, vqId);
  const afterFiltered = planInputs({ verification: loadedV, rules: confirmed.context.structured.plan_rules });
  eq('确认单条查证决策后自动过滤原查证题', afterFiltered.verification.findings.questions.length, 0);
  core2.close(); fs.rmSync(tmp2, { recursive: true, force: true });
}

{
  const {reviewDiffExcerpt} = await import('./diff-material.mjs');
  const patch = (name, text) => 'diff --git a/' + name + ' b/' + name + '\n--- a/' + name
    + '\n+++ b/' + name + '\n@@ -1 +1 @@\n-old\n+' + text + '\n';
  const full = patch('first.js', 'DB_PASSWORD=secret-value\n+' + 'x'.repeat(30000))
    + patch('last.js', 'tail');
  const preview = reviewDiffExcerpt(full);
  assert.ok(preview.length <= 24000);
  assert.match(preview, /last\.js.*\+1/);
  assert.doesNotMatch(preview, /secret-value/);
  assert.equal(reviewDiffExcerpt('small'), 'small');
  assert.match(reviewDiffExcerpt(Array.from({length:400},(_,i)=>patch('src/'+i+'.js','x')).join('')), /另有 .* 个文件未列出/);
}

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
