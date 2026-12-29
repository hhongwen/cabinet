// test-models.mjs —— 按通道探测模型清单 + 角色默认配置回退优先级
import { listModels, resetModelCache } from './models.mjs';
import { createSuite, openCore } from './test-helpers.mjs';

const { ok, eq, throws, section, done } = createSuite();

section('1. 分通道清单');
resetModelCache();
const out1 = await listModels({
  refresh: true,
  probeMagpie: async () => [{ id: 'auto/fast', name: 'Fast', vision: true }, { id: 'codex/gpt-6.2-sol', name: 'Sol' }],
  runOpencodeModels: () => [{ id: 'magpie/auto/fast', name: 'magpie/auto/fast' }]
});
eq('magpie 原样', out1.agents.magpie.map(m => m.id), ['auto/fast', 'codex/gpt-6.2-sol']);
eq('opencode 用 CLI 输出', out1.agents.opencode.map(m => m.id), ['magpie/auto/fast']);
ok('codex 有清单', out1.agents.codex.length > 0);
ok('codex 从 magpie 派生 gpt-6.2-sol', out1.agents.codex.some(m => m.id === 'gpt-6.2-sol'));
eq('data 仍是 magpie 清单', out1.data.map(m => m.id), ['auto/fast', 'codex/gpt-6.2-sol']);

section('2. opencode 离线时由 magpie 派生');
resetModelCache();
const out2 = await listModels({
  refresh: true,
  probeMagpie: async () => [{ id: 'auto/fast', name: 'Fast' }],
  runOpencodeModels: () => { throw new Error('offline'); }
});
eq('派生 magpie/ 前缀', out2.agents.opencode.map(m => m.id), ['magpie/auto/fast']);

section('3. 缓存与强制刷新');
resetModelCache();
let n = 0;
const probe = async () => { n++; return [{ id: 'auto/x' }]; };
await listModels({ refresh: true, probeMagpie: probe, runOpencodeModels: () => [] });
await listModels({ probeMagpie: probe, runOpencodeModels: () => [] });
eq('第二次命中缓存', n, 1);
await listModels({ refresh: true, probeMagpie: probe, runOpencodeModels: () => [] });
eq('refresh=1 重新探测', n, 2);

section('4. 角色默认回退优先级');
const { tmp, core, cleanup } = openCore('ti-models-');
const rd = (agent = '', model = '', effort = '', skill = '') => ({ agent, model, effort, skill });

eq('默认空配置', core.loadSettings().role_defaults.plan, rd());
eq('默认自动互搏轮数', core.loadSettings().auto_rework_rounds, 2);
eq('默认技术重试上限', core.loadSettings().auto_tech_retries, 2);
core.saveSettings({
  role_defaults: {
    plan: { agent: 'opencode', model: 'auto/plan' },
    dev: { agent: 'codex', model: 'gpt-6.2-sol' },
    verification: { agent: 'opencode', model: 'magpie/auto/verify' }
  }
});
eq('保存后读回', core.loadSettings().role_defaults.dev, rd('codex', 'gpt-6.2-sol', '', 'ponytail'));

const project = core.addProject('P-role', { dirs: [{ path: tmp, primary: true }] });
eq('全局角色默认生效', core.resolveRoleDefaults(project, 'plan'), rd('opencode', 'auto/plan'));
core.updateProject(project.id, { default_agent: 'opencode', default_model: 'auto/project' });
eq('项目默认优先于角色默认', core.resolveRoleDefaults(project, 'plan'), rd('opencode', 'auto/project'));
core.updateProject(project.id, { verify_model: 'magpie/auto/verify-model' });
eq('查证用 verify_model', core.resolveRoleDefaults(project, 'verification'), rd('opencode', 'magpie/auto/verify-model'));

const none = core.addProject('P-none', { dirs: [{ path: tmp }] });
eq('没有项目覆盖时用角色默认', core.resolveRoleDefaults(none, 'dev'), rd('codex', 'gpt-6.2-sol', '', 'ponytail'));
eq('未知角色回退空', core.resolveRoleDefaults(none, 'unknown'), rd());

core.saveSettings({ role_defaults: { plan: { agent: 'bogus', model: 'x' } } });
eq('非法 Agent 被清掉', core.loadSettings().role_defaults.plan.agent, '');

for (const [label, key, val] of [
  ['自动互搏可关闭', 'auto_rework_rounds', 0],
  ['自动互搏可设 5 轮', 'auto_rework_rounds', 5],
  ['技术重试可关闭', 'auto_tech_retries', 0],
  ['技术重试可设 3 次', 'auto_tech_retries', 3]
]) {
  core.saveSettings({ [key]: val });
  eq(label, core.loadSettings()[key], val);
}
throws('非法轮数被拒', () => core.saveSettings({ auto_rework_rounds: 6 }), /0\.\.5/);
throws('超限技术重试被拒', () => core.saveSettings({ auto_tech_retries: 4 }), /0\.\.3/);
core.saveSettings({
  auto_rework_rounds: 2, auto_tech_retries: 2,
  role_defaults: {
    review: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' },
    design_review: rd(),
    verification: { agent: 'opencode', model: 'magpie/auto/v' }
  }
});

const hetero = core.addProject('P-hetero', { dirs: [{ path: tmp, primary: true }] });
core.updateProject(hetero.id, { default_agent: 'opencode', default_model: 'magpie/auto/proj' });
for (const [label, role, explicit, expected] of [
  ['角色专用 Agent 压过项目默认', 'review', undefined, rd('codex', 'gpt-6.2-sol', 'low')],
  ['方案审阅未配置时回退 review', 'design_review', undefined, rd('codex', 'gpt-6.2-sol', 'low', 'design-review')],
  ['实现审阅未配置时回退 review', 'impl_review', undefined, rd('codex', 'gpt-6.2-sol', 'low', 'implementation-review')],
  ['显式 Codex 不拿项目的 magpie 模型', 'dev', 'codex', rd('codex', '', '', 'ponytail')],
  ['显式 OpenCode 才拿项目模型', 'dev', 'opencode', rd('opencode', 'magpie/auto/proj', '', 'ponytail')]
]) eq(label, core.resolveRoleDefaults(hetero, role, explicit), expected);

core.updateProject(hetero.id, { default_agent: 'codex', default_model: 'gpt-6.2-sol' });
eq('查证固定 OpenCode，不吃项目 Codex 模型', core.resolveRoleDefaults(hetero, 'verification'), rd('opencode', 'magpie/auto/v'));
core.updateProject(hetero.id, { verify_model: 'magpie/auto/vm' });
eq('项目 verify_model 仍优先', core.resolveRoleDefaults(hetero, 'verification'), rd('opencode', 'magpie/auto/vm'));

done(cleanup);
