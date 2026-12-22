// test-acceptance-status.mjs —— CAB-EXP-006 边界测试（纯内存，无 IO）。
import assert from 'node:assert/strict';
import { acceptanceStatus } from './acceptance-status.mjs';

let passed = 0;
function check(name, input, status, reason) {
  const result = acceptanceStatus(input);
  assert.deepEqual(Object.keys(result).sort(), ['reason', 'status'], name + ': 返回结构');
  assert.equal(result.status, status, name + ': status');
  assert.equal(typeof result.reason, 'string', name + ': reason 类型');
  if (reason instanceof RegExp) assert.match(result.reason, reason, name + ': reason');
  else if (reason !== undefined) assert.equal(result.reason, reason, name + ': reason');
  passed++;
}

const item = Object.freeze({ id: 'a1', text: '页面可用' });
const ctx = 3;
const diff = Object.freeze({
  id: 'diff_2', sha256: 'sha_diff_2', task_id: 'task_1', source_id: 'turn_7',
  kind: 'diff', check_state: 'checked', meta: { context_version: ctx }
});
const bound = Object.freeze({ diff_id: diff.id, diff_sha256: diff.sha256, context_version: ctx });
const artifact = (extra = {}) => ({
  id: 'art_1', task_id: 'task_1', kind: 'test', check_state: 'checked', sha256: 'sha_art_1', ...extra
});
const evidence = (kind, extra = {}, meta = {}, checkExtra = {}) => {
  const art = artifact({
    kind, meta: { command: 'npm test', exitCode: 0, diff_id: diff.id, diff_sha256: diff.sha256, ...meta }, ...extra
  });
  return {
    item, diff, contextVersion: ctx,
    check: {
      mode: 'evidence', artifact_id: art.id, artifact_sha256: art.sha256, ...bound, ...checkExtra
    },
    artifact: art
  };
};

// pending
check('无确认', { item, diff, contextVersion: ctx }, 'pending', '待验收：页面可用');
check('空确认', { item, check: {}, diff, contextVersion: ctx }, 'pending', /页面可用/);
check('无条目文案', { check: null }, 'pending', '待验收');

// manual
check('人工确认当前版本', { item, diff, contextVersion: ctx, check: { mode: 'manual', ...bound } }, 'manual', '');
check('人工确认旧版本', { item, diff, contextVersion: ctx + 1, check: { mode: 'manual', ...bound } }, 'stale', /版本/);
check('人工确认旧 Diff', { item, diff, contextVersion: ctx, check: { mode: 'manual', ...bound, diff_id: 'diff_1' } }, 'stale', /Diff/);
check('人工确认旧哈希', { item, diff, contextVersion: ctx, check: { mode: 'manual', ...bound, diff_sha256: 'old' } }, 'stale', /Diff/);
check('旧版无绑定不通过', { item, diff, contextVersion: ctx, check: { mode: 'manual', note: '以前确认过' } }, 'stale', /旧版|过期/);
check('无当前 Diff 不通过', { item, diff: null, contextVersion: ctx, check: { mode: 'manual', ...bound } }, 'stale', /Diff/);

// waived
check('豁免带原因', { item, diff, contextVersion: ctx, check: { mode: 'waived', ...bound, reason: '客户确认线下验收' } }, 'waived', '客户确认线下验收');
check('豁免原因在 note', { item, diff, contextVersion: ctx, check: { mode: 'waived', ...bound, note: '现场已确认' } }, 'waived', '现场已确认');
check('豁免缺原因', { item, diff, contextVersion: ctx, check: { mode: 'waived', ...bound } }, 'failed', /原因/);
check('豁免空白原因', { item, diff, contextVersion: ctx, check: { mode: 'waived', ...bound, reason: '  ', note: ' ' } }, 'failed', /原因/);
check('豁免未绑定不通过', { item, diff, contextVersion: ctx, check: { mode: 'waived', reason: '人工豁免' } }, 'stale', /过期|绑定/);

// verified：test / log / screenshot / diff / 通用文件
check('测试证据通过', evidence('test'), 'verified', '');
check('日志证据通过', evidence('log', { id: 'art_1' }, { exitCode: '0' }), 'verified', '');
check('截图同回合', evidence('screenshot', { source_id: diff.source_id }), 'verified', '');
check('当前 Diff 不是验证结果', evidence('diff', { id: 'diff_2' }), 'failed', /Diff/);
check('中断运行', evidence('test', {}, {execution:{status:'interrupted'}}),'failed',/未正常结束/);
check('不能用交付单证明自身通过',evidence('delivery'),'failed',/仅支持/);

// failed：证据与类型规则
check('缺证据', { item, diff, contextVersion: ctx, check: { mode: 'evidence', artifact_id: 'art_1', artifact_sha256: 'sha_art_1', ...bound } }, 'failed', /证据/);
check('未绑定证据', evidence('test', {}, {}, { artifact_id: '' }), 'failed', /证据/);
check('证据未核验', evidence('test', { check_state: 'unchecked' }), 'failed', /核验/);
check('证据跨任务', evidence('test', { task_id: 'task_2' }), 'failed', /任务/);
check('证据哈希不符', evidence('test', {}, {}, { artifact_sha256: 'sha_old' }), 'failed', /哈希/);
check('证据旧版本', evidence('file', { meta: { context_version: ctx - 1 } }, { command: '', exitCode: undefined }), 'failed', /版本/);
check('旧 Diff 证据', evidence('diff', { id: 'diff_1' }), 'failed', /Diff/);
check('测试未引用当前 Diff', evidence('test', {}, { diff_id: 'diff_1' }), 'failed', /Diff/);
check('测试旧 Diff 哈希', evidence('test', {}, { diff_sha256: 'sha_diff_1' }), 'failed', /Diff/);
check('测试缺 Diff 绑定', evidence('test', {}, { diff_id: undefined, diff_sha256: undefined }), 'failed', /Diff/);
check('测试失败', evidence('test', {}, { exitCode: 1 }), 'failed', /exitCode/);
check('测试缺退出码', evidence('test', {}, { exitCode: undefined }), 'failed', /exitCode/);
check('日志失败', evidence('log', {}, { exitCode: '1' }), 'failed', /exitCode/);
check('截图旧回合', evidence('screenshot', { source_id: 'turn_6' }), 'failed', /回合/);
check('截图缺回合', evidence('screenshot', { source_id: undefined }), 'failed', /回合/);
check('通用文件不得作为验收依据', evidence('file', { meta: {} }), 'failed', /仅支持/);
check('未知模式', { item, diff, contextVersion: ctx, check: { mode: 'auto', ...bound } }, 'failed', /验收方式/);

// 纯函数：输入冻结且多次调用结果一致
const frozen = evidence('test');
Object.freeze(frozen);
assert.equal(acceptanceStatus(frozen).status, 'verified');
assert.equal(acceptanceStatus(frozen).status, acceptanceStatus(frozen).status);

console.log('acceptance-status: ' + passed + ' checks OK');
