// test-models.mjs —— 按通道探测模型清单 + 角色默认配置回退优先级
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from './core.mjs';
import { listModels, resetModelCache } from './models.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

console.log('\n=== 1. 分通道清单 ===');
{
  resetModelCache();
  const out = await listModels({
    refresh: true,
    probeMagpie: async () => ([
      { id: 'auto/fast', name: 'Fast', vision: true },
      { id: 'codex/gpt-6.2-sol', name: 'Sol' }
    ]),
    runOpencodeModels: () => ([
      { id: 'magpie/auto/fast', name: 'magpie/auto/fast' }
    ])
  });
  eq('magpie 原样', out.agents.magpie.map((m) => m.id), ['auto/fast', 'codex/gpt-6.2-sol']);
  eq('opencode 用 CLI 输出', out.agents.opencode.map((m) => m.id), ['magpie/auto/fast']);
  ok('codex 有清单', out.agents.codex.length > 0);
  ok('codex 从 magpie 派生 gpt-6.2-sol',
    out.agents.codex.some((m) => m.id === 'gpt-6.2-sol'));
  eq('data 仍是 magpie 清单', out.data.map((m) => m.id), ['auto/fast', 'codex/gpt-6.2-sol']);
}

console.log('\n=== 2. opencode 离线时由 magpie 派生 ===');
{
  resetModelCache();
  const out = await listModels({
    refresh: true,
    probeMagpie: async () => ([{ id: 'auto/fast', name: 'Fast' }]),
    runOpencodeModels: () => { throw new Error('offline'); }
  });
  eq('派生 magpie/ 前缀', out.agents.opencode.map((m) => m.id), ['magpie/auto/fast']);
}

console.log('\n=== 3. 缓存与强制刷新 ===');
{
  resetModelCache();
  let n = 0;
  const probe = async () => { n++; return [{ id: 'auto/x' }]; };
  await listModels({ refresh: true, probeMagpie: probe, runOpencodeModels: () => [] });
  await listModels({ probeMagpie: probe, runOpencodeModels: () => [] });
  eq('第二次命中缓存', n, 1);
  await listModels({ refresh: true, probeMagpie: probe, runOpencodeModels: () => [] });
  eq('refresh=1 重新探测', n, 2);
}

console.log('\n=== 4. 角色默认回退优先级 ===');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-models-'));
  const core = createCore(tmp); core.init();

  eq('默认空配置', core.loadSettings().role_defaults.plan,
    { agent: '', model: '', effort: '', skill: '' });
  eq('默认自动互搏轮数', core.loadSettings().auto_rework_rounds, 2);
  eq('默认技术重试上限', core.loadSettings().auto_tech_retries, 2);
  core.saveSettings({ role_defaults: {
    plan: { agent: 'opencode', model: 'auto/plan' },
    dev: { agent: 'codex', model: 'gpt-6.2-sol' },
    verification: { agent: 'opencode', model: 'magpie/auto/verify' }
  } });
  eq('保存后读回', core.loadSettings().role_defaults.dev,
    { agent: 'codex', model: 'gpt-6.2-sol', effort: '', skill: 'ponytail' });

  const project = core.addProject('P-role', { dirs: [{ path: tmp, primary: true }] });
  eq('全局角色默认生效', core.resolveRoleDefaults(project, 'plan'),
    { agent: 'opencode', model: 'auto/plan', effort: '', skill: '' });

  core.updateProject(project.id, { default_agent: 'opencode', default_model: 'auto/project' });
  eq('项目默认优先于角色默认', core.resolveRoleDefaults(project, 'plan'),
    { agent: 'opencode', model: 'auto/project', effort: '', skill: '' });

  core.updateProject(project.id, { verify_model: 'magpie/auto/verify-model' });
  eq('查证用 verify_model', core.resolveRoleDefaults(project, 'verification'),
    { agent: 'opencode', model: 'magpie/auto/verify-model', effort: '', skill: '' });

  const none = core.addProject('P-none', { dirs: [{ path: tmp }] });
  eq('没有项目覆盖时用角色默认', core.resolveRoleDefaults(none, 'dev'),
    { agent: 'codex', model: 'gpt-6.2-sol', effort: '', skill: 'ponytail' });
  eq('未知角色回退空', core.resolveRoleDefaults(none, 'unknown'),
    { agent: '', model: '', effort: '', skill: '' });

  core.saveSettings({ role_defaults: { plan: { agent: 'bogus', model: 'x' } } });
  eq('非法 Agent 被清掉', core.loadSettings().role_defaults.plan.agent, '');

  core.saveSettings({ auto_rework_rounds: 0 });
  eq('自动互搏可关闭', core.loadSettings().auto_rework_rounds, 0);
  core.saveSettings({ auto_rework_rounds: 5 });
  eq('自动互搏可设 5 轮', core.loadSettings().auto_rework_rounds, 5);
  let badRounds = '';
  try { core.saveSettings({ auto_rework_rounds: 6 }); } catch (e) { badRounds = e.message; }
  ok('非法轮数被拒', /0\.\.5/.test(badRounds), badRounds);
  core.saveSettings({ auto_rework_rounds: 2 });
  core.saveSettings({ auto_tech_retries: 0 });
  eq('技术重试可关闭', core.loadSettings().auto_tech_retries, 0);
  core.saveSettings({ auto_tech_retries: 3 });
  eq('技术重试可设 3 次', core.loadSettings().auto_tech_retries, 3);
  let badRetries = '';
  try { core.saveSettings({ auto_tech_retries: 4 }); } catch (e) { badRetries = e.message; }
  ok('超限技术重试被拒', /0\.\.3/.test(badRetries), badRetries);
  core.saveSettings({ auto_tech_retries: 2 });

  // 异构 Agent：项目默认不能跨到别的角色 / 别的 Agent 上
  core.saveSettings({ role_defaults: {
    review: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' },
    design_review: { agent: '', model: '', effort: '', skill: '' },
    verification: { agent: 'opencode', model: 'magpie/auto/v' }
  } });
  const hetero = core.addProject('P-hetero', { dirs: [{ path: tmp, primary: true }] });
  core.updateProject(hetero.id, {
    default_agent: 'opencode', default_model: 'magpie/auto/proj'
  });
  eq('角色专用 Agent 压过项目默认', core.resolveRoleDefaults(hetero, 'review'),
    { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low', skill: '' });
  eq('方案审阅未配置时回退 review', core.resolveRoleDefaults(hetero, 'design_review'),
    { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low', skill: 'design-review' });
  eq('实现审阅未配置时回退 review', core.resolveRoleDefaults(hetero, 'impl_review'),
    { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low', skill: 'implementation-review' });
  eq('显式 Codex 不拿项目的 magpie 模型', core.resolveRoleDefaults(hetero, 'dev', 'codex'),
    { agent: 'codex', model: '', effort: '', skill: 'ponytail' });
  eq('显式 OpenCode 才拿项目模型', core.resolveRoleDefaults(hetero, 'dev', 'opencode'),
    { agent: 'opencode', model: 'magpie/auto/proj', effort: '', skill: 'ponytail' });
  core.updateProject(hetero.id, { default_agent: 'codex', default_model: 'gpt-6.2-sol' });
  eq('查证固定 OpenCode，不吃项目 Codex 模型', core.resolveRoleDefaults(hetero, 'verification'),
    { agent: 'opencode', model: 'magpie/auto/v', effort: '', skill: '' });
  core.updateProject(hetero.id, { verify_model: 'magpie/auto/vm' });
  eq('项目 verify_model 仍优先', core.resolveRoleDefaults(hetero, 'verification'),
    { agent: 'opencode', model: 'magpie/auto/vm', effort: '', skill: '' });

  core.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
