import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentRunner } from './agent.mjs';
import { createCore } from './core.mjs';
import { readWorkspaceVersion, runProjectTest } from './project-tests.mjs';
import { resolveProjectTest } from './project-test-config.mjs';
import { decideReview, evaluateReview, reviewReadiness, setReviewAcceptance, startReview } from './review.mjs';
import { requirementHash } from './verification.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-project-tests-'));
const repo = path.join(root, 'repo');
const core = createCore(path.join(root, 'data'));
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
const write = (name, text) => fs.writeFileSync(path.join(repo, name), text);
const runner = createAgentRunner({
  core,
  adapters: [{
    kind: 'opencode',
    available: async () => true,
    ensureSession: async () => ({ externalSessionId: 'test', created: true }),
    async runTurn() {
      write('source.txt', 'updated\n');
      return { resultText: 'updated', exitCode: 0, finalReason: 'stop' };
    }
  }]
});

try {
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'feat/test');
  write('source.txt', 'original\n');
  write('probe.mjs', `import fs from 'node:fs';
    console.log(fs.readFileSync('source.txt', 'utf8').trim());
    if (process.env.TI_TEST_PROBE === 'modify') fs.appendFileSync('source.txt', 'concurrent');
    if (process.env.TI_TEST_PROBE === 'fail') process.exitCode = 7;
    if (process.env.TI_TEST_PROBE === 'hang') setInterval(() => {}, 1000);
    if (process.env.TI_TEST_PROBE === 'wait') setTimeout(() => {}, 300);`);
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  core.init();
  const command = 'node probe.mjs';
  const project = core.addProject('本地测试项目', { dirs: [{ path: repo, primary: true }], test_command: command });
  assert.equal(core.getProject(project.id).test_command, command);
  const card = core.add({ title: '工作区版本验证', project_id: project.id });
  core.conn().run('UPDATE tasks SET project_id = NULL WHERE id = ?', [card.id]);
  const task = core.getTask(card.id);
  core.saveTaskContext(task.id, { body: '更新 source.txt' });
  const session = core.createSession({ taskId: task.id, agent: 'opencode', role: 'dev', workingDirectory: repo });
  await runner.start({ sessionId: session.id, text: '修改源码' }).done;
  const [diff] = core.listArtifacts(task.id, { kind: 'diff' });
  const local = core.recordTestEvidence({
    taskId: task.id, command: 'node check-source.mjs', exitCode: 0, diffArtifactId: diff.id
  });
  const permissive = core.createReviewPolicy({ taskId: task.id, acceptance: '文件更新' });
  const manualReview = startReview(core, task.id).review;
  const manualReadiness = reviewReadiness(core, task, [manualReview], [permissive])[manualReview.id];
  assert.equal(manualReadiness.checks['evidence:test'].ok, true, '允许人工登记时可使用与项目配置不同的命令');
  assert.ok(manualReadiness.evidenceIds.includes(local.id));
  assert.equal(diff.meta.requirement_hash, requirementHash(task, project), '旧任务按项目名绑定需求版本');
  const run = (timeoutMs) => runProjectTest({ core, runner, task, project, diffId: diff.id, timeoutMs });
  const manual = core.recordTestEvidence({ taskId: task.id, command, exitCode: 0, diffArtifactId: diff.id });
  assert.equal(manual.meta.test_origin, 'manual');
  const policy = core.createReviewPolicy({ taskId: task.id, acceptance: '文件更新', requireCabinetTest: true });
  const review = startReview(core, task.id).review;
  setReviewAcceptance(core, review.id, { itemId: 'a1', mode: 'manual' });
  const ready = () => reviewReadiness(core, task, [core.getReviewCase(review.id)], [policy])[review.id];
  assert.equal(ready().checks['evidence:test'].ok, false, '人工结果不能冒充 Cabinet 结果');

  const passed = await run();
  assert.equal(passed.meta.exitCode, 0);
  assert.equal(passed.meta.test_origin, 'cabinet');
  assert.equal(passed.meta.execution.worktree, diff.meta.after_worktree);
  assert.match(fs.readFileSync(core.artifactPath(passed.id), 'utf8'), /updated/);
  assert.equal(ready().ok, true);
  core.updateProject(project.id, { test_command: 'node newer-probe.mjs' });
  const outdated = ready().checks['evidence:test'];
  assert.equal(outdated.ok, false, '旧命令生成的 Cabinet 结果不能满足当前配置');
  assert.match(outdated.reason, /由 Cabinet 执行/);
  core.updateProject(project.id, { test_command: command });

  process.env.TI_TEST_PROBE = 'fail';
  assert.equal((await run()).meta.exitCode, 7);
  assert.equal(ready().checks['evidence:test'].ok, false, '较早通过的结果不能覆盖本次失败');

  process.env.TI_TEST_PROBE = 'modify';
  const changed = await run();
  assert.equal(changed.meta.exitCode, 0);
  assert.equal(changed.meta.execution.status, 'workspace_changed');
  assert.equal(ready().checks['evidence:workspace'].ok, false);
  await assert.rejects(run(), /工作区已变化/);
  assert.throws(() => decideReview(core, review.id, { decision: 'approve' }), /工作区版本已变化/);

  write('source.txt', 'updated\n');
  process.env.TI_TEST_PROBE = 'hang';
  const timedOut = await run(300);
  assert.equal(timedOut.meta.execution.status, 'timeout');
  assert.equal(timedOut.meta.exitCode, 124);
  delete process.env.TI_TEST_PROBE;
  assert.equal((await run()).meta.exitCode, 0);
  assert.equal(decideReview(core, review.id, { decision: 'approve' }).status, 'closed');
  // 排队期间任务重新分配、暂停或需求变更，获得锁时不得执行旧命令。
  const otherProject = core.addProject('另一个项目', { dirs: [{ path: repo }], test_command: command });
  const savedTask = core.getTask(task.id);
  const queued = mutate => runProjectTest({
    core, task, project, diffId: diff.id,
    runner: { withWorkspaceTest: async (_root, fn) => {
      mutate();
      return fn(new AbortController().signal);
    }}
  });
  // 使用直接 SQL 模拟排队后已经提交的状态，保持原来 legacy 项目名关联。
  await assert.rejects(queued(() => core.conn().run('UPDATE tasks SET project_id = ? WHERE id = ?', [otherProject.id, task.id])), /所属项目已变化/);
  core.conn().run('UPDATE tasks SET project_id = NULL WHERE id = ?', [task.id]);
  await assert.rejects(queued(() => core.conn().run("UPDATE tasks SET runtime_state = 'paused' WHERE id = ?", [task.id])), /无法执行测试/);
  core.conn().run('UPDATE tasks SET runtime_state = ? WHERE id = ?', [savedTask.runtime_state, task.id]);
  await assert.rejects(queued(() => core.conn().run('UPDATE tasks SET title = ? WHERE id = ?', ['修改需求', task.id])), /需求、共识/);
  core.conn().run('UPDATE tasks SET title = ? WHERE id = ?', [savedTask.title, task.id]);
  // 执行期间配置变化，已经执行的命令保留日志，但不允许用作验收证据。
  process.env.TI_TEST_PROBE = 'wait';
  const preexisting = core.getProject(project.id);
  const obsolete = await runProjectTest({
    core, task, project: preexisting, diffId: diff.id,
    runner: { withWorkspaceTest: async (_root, fn) => {
      const running = fn(new AbortController().signal);
      setTimeout(() => core.updateProject(project.id, { test_command: 'node another.mjs' }), 50);
      return running;
    }}
  });
  assert.equal(obsolete.meta.execution.status, 'configuration_changed');
  assert.equal(obsolete.meta.exitCode, 0);
  core.updateProject(project.id, { test_command: command });
  delete process.env.TI_TEST_PROBE;
  const repeatedPolicy = core.createReviewPolicy({ taskId: task.id, acceptance: '再次验证', requireCabinetTest: true });
  const repeated = evaluateReview({
    task: core.getTask(task.id), policy: repeatedPolicy, project: core.getProject(project.id),
    context: core.getTaskContext(task.id), artifacts: core.listArtifacts(task.id),
    currentWorkspace: readWorkspaceVersion(diff.meta.workspace)
  });
  assert.equal(repeated.checks.find(c => c.name === 'evidence:test').ok, false, '配置切回也不能将执行中的过期结果用于验收');
  // 配置在父目录，测试按实际 Git 根目录隔离且选择对应命令。
  const second = path.join(root, 'repo2');
  fs.mkdirSync(second);
  execFileSync('git', ['-C', second, 'init', '-q']);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-outside-'));
  try {
    execFileSync('git', ['-C', outside, 'init', '-q']);
    const p = core.updateProject(project.id, {
      dirs: [{ path: root, primary: true }],
      verify_enabled: true, verify_dirs: [root],
      test_targets: [{ workspace: repo, command }, { workspace: second, command: 'node -e "console.log(2)"' }]
    });
    assert.equal(resolveProjectTest(p, fs.realpathSync(repo)).command, command);
    assert.equal(resolveProjectTest(p, fs.realpathSync(second)).command, 'node -e "console.log(2)"');
    assert.throws(() => resolveProjectTest(p, fs.realpathSync(outside)), /未配置该仓库/);
    assert.throws(() => core.updateProject(p.id, { test_targets: [{ workspace: outside, command }] }), /不在该项目/);
    const alias = path.join(root, 'alias');
    fs.symlinkSync(outside, alias);
    assert.throws(() => core.updateProject(p.id, { test_targets: [{ workspace: alias, command }] }), /测试仓库配置无效/);
    const subdir = path.join(repo, 'subdir');
    fs.mkdirSync(subdir);
    assert.throws(() => core.updateProject(p.id, { test_targets: [{ workspace: subdir, command }] }), /Git 根目录/);
    const changed = core.updateProject(p.id, { test_targets: [{ workspace: repo, command: 'node -e "console.log(3)"' }] });
    assert.deepEqual(changed.dirs, p.dirs);
    assert.deepEqual(changed.verify_dirs, p.verify_dirs);
    assert.equal(changed.verify_authorized_at, p.verify_authorized_at);
    assert.throws(() => resolveProjectTest(changed, fs.realpathSync(second)), /未配置该仓库/);
    // 排队后命令修改必须拒绝，不执行旧命令。
    await assert.rejects(runProjectTest({
      core, task, project: p, diffId: diff.id,
      runner: { withWorkspaceTest: async (_root, fn) => fn(new AbortController().signal) }
    }), /测试配置已变化/);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  console.log('✓ 本地项目测试、证据来源、版本校验、失败覆盖与超时已验证');
} finally {
  await runner.close();
  core.close();
  fs.rmSync(root, { force: true, recursive: true });
}
