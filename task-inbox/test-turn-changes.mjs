import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentRunner } from './agent.mjs';
import { createCore } from './core.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-turn-changes-'));
const repo = path.join(root, 'repo');
const core = createCore(path.join(root, 'data'));
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const write = (name, body) => fs.writeFileSync(path.join(repo, name), body + '\n');
let act;
const runner = createAgentRunner({
  core,
  adapters: [{
    kind: 'opencode',
    available: async () => true,
    ensureSession: async () => ({ externalSessionId: 'test', created: true }),
    async runTurn({ onEvent }) {
      await act(onEvent);
      return { resultText: '执行结束', exitCode: 0, finalReason: 'stop' };
    }
  }]
});

try {
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'feat/test');
  write('base.txt', 'base');
  write('user.txt', 'base');
  write('.gitignore', 'ignored.txt');
  git('add', '-A');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base');
  core.init();
  const task = core.add({ title: '测试变更采集' });
  const session = core.createSession({
    taskId: task.id, agent: 'opencode', role: 'dev', workingDirectory: repo
  });
  const secondSession = core.createSession({
    taskId: task.id, agent: 'opencode', role: 'test', workingDirectory: repo
  });
  let observed;
  const findDiff = id => core.listArtifacts(task.id).find(a => a.kind === 'diff' && a.source_id === id);
  core.onTurnFinished(({ turn }) => { observed = findDiff(turn.id); });
  const run = async action => {
    act = action;
    const turn = await runner.start({ sessionId: session.id, text: '执行一轮' }).done;
    assert.equal(turn.status, 'completed');
    const artifact = findDiff(turn.id);
    assert.equal(observed?.id, artifact?.id, '终态监听器能看到证据');
    return { turn, artifact, diff: artifact && fs.readFileSync(core.artifactPath(artifact.id), 'utf8') };
  };

  write('base.txt', 'existing change');
  const indexPath = git('rev-parse', '--path-format=absolute', '--git-path', 'index');
  const beforeIndex = fs.readFileSync(indexPath);
  assert.equal((await run(() => {})).artifact, undefined, '原有改动不会记到空操作');
  assert.deepEqual(fs.readFileSync(indexPath), beforeIndex, '采集不修改真实索引');
  assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'existing change\n');

  git('config', 'filter.cabinet-test.clean', 'node filter-probe.mjs');
  git('config', 'filter.cabinet-test.required', 'true');
  write('.gitattributes', 'base.txt filter=cabinet-test');
  write('filter-probe.mjs', "import fs from 'node:fs'; fs.writeFileSync('filter-invoked', 'unexpected');");
  assert.equal((await run(() => {})).artifact, undefined);
  assert.equal(fs.existsSync(path.join(repo, 'filter-invoked')), false, '快照不运行 Git clean 过滤器');
  fs.unlinkSync(path.join(repo, '.gitattributes'));
  fs.unlinkSync(path.join(repo, 'filter-probe.mjs'));
  git('config', '--remove-section', 'filter.cabinet-test');

  const staged = await run(() => git('add', 'base.txt'));
  assert.match(staged.diff, /\+existing change/);
  assert.equal(staged.artifact.meta.worktree_changed, false);
  assert.equal(staged.artifact.meta.index_changed, true);

  const mixed = await run(onEvent => {
    write('new.txt', 'new file');
    write('ignored.txt', 'excluded');
    write('user.txt', 'manual edit');
    onEvent({
      type: 'tool_use', part: { tool: 'write', state: { status: 'completed', input: {
        filePath: path.join(repo, 'new.txt')
      } } }
    });
  });
  assert.match(mixed.diff, /\+new file/);
  assert.doesNotMatch(mixed.diff, /ignored\.txt|existing change/);
  assert.deepEqual(mixed.artifact.meta.observed_paths, ['new.txt']);
  assert.deepEqual(mixed.artifact.meta.unattributed_paths, ['user.txt']);

  // OpenCode 2.3 使用 path / file_path 以及 apply_patch 的 patchText/metadata.files[].path
  const oc23 = await run(onEvent => {
    write('v23-write.txt', 'from path field');
    write('v23-patch.txt', 'from patchText');
    onEvent({
      type: 'tool_use', part: { tool: 'write', state: { status: 'completed', input: {
        path: 'v23-write.txt'
      } } }
    });
    onEvent({
      type: 'tool_use', part: { tool: 'apply_patch', state: { status: 'completed', input: {
        patchText: '*** Begin Patch\n*** Add File: v23-patch.txt\n+from patchText\n*** End Patch'
      } } }
    });
  });
  assert.deepEqual(oc23.artifact.meta.observed_paths, ['v23-patch.txt', 'v23-write.txt']);
  assert.deepEqual(oc23.artifact.meta.unattributed_paths, []);

  // Agent 通过 shell 命令删除/重定向写入的文件可正常归属，无关手动修改仍归属待确认
  const shellOp = await run(onEvent => {
    fs.unlinkSync(path.join(repo, 'v23-write.txt'));
    write('summary.diff', 'diff output');
    write('stray.txt', 'external manual edit');
    onEvent({
      type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', input: {
        command: 'rm -f v23-write.txt && git diff > summary.diff',
        workdir: repo
      } } }
    });
  });
  assert.deepEqual(shellOp.artifact.meta.observed_paths, ['summary.diff', 'v23-write.txt']);
  assert.deepEqual(shellOp.artifact.meta.unattributed_paths, ['stray.txt']);

  const committed = await run(() => {
    write('base.txt', 'committed by agent');
    git('add', '-A');
    git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'next');
  });
  assert.match(committed.diff, /\+committed by agent/);
  assert.notEqual(committed.artifact.meta.before_head, committed.artifact.meta.after_head);

  let release;
  act = () => new Promise(resolve => { release = resolve; });
  const running = runner.start({ sessionId: session.id, text: '占用工作区' });
  assert.throws(() => runner.start({ sessionId: secondSession.id, text: '另一个写入轮次' }), /工作区.*执行/);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  release();
  await running.done;
  const next = await run(() => {});
  assert.equal(next.artifact, undefined);

  const indexLock = indexPath + '.lock';
  const failedCapture = await run(() => fs.writeFileSync(indexLock, 'busy'));
  fs.unlinkSync(indexLock);
  assert.equal(failedCapture.artifact, undefined);
  assert.match(failedCapture.turn.error, /采集失败/);
  console.log('✓ 本轮变更、暂存、提交、并发和采集失败已验证');
} finally {
  await runner.close();
  core.close();
  fs.rmSync(root, { recursive: true, force: true });
}
