import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { gitWorkspaceRoot, openWorkspaceSnapshots } from './workspace-version.mjs';

const TIMEOUT = 5 * 60 * 1000;
const LOG_LIMIT = 95_000;

export function matchesDiffVersion(version, diff) {
  return version.worktree === diff.meta.after_worktree
    && version.index === diff.meta.after_index && version.head === diff.meta.after_head;
}

export function readWorkspaceVersion(root) {
  const snapshots = openWorkspaceSnapshots(root);
  try { return snapshots.capture(); }
  finally { snapshots.close(); }
}

function runCommand(command, cwd, signal, timeoutMs) {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve({ exitCode: 125, status: 'interrupted', log: '执行前已停止' });
      return;
    }
    const windows = process.platform === 'win32';
    const child = spawn(command, {
      cwd, shell: true, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let status = 'finished';
    let log = '';
    let truncated = false;
    const append = chunk => {
      if (log.length + chunk.length > LOG_LIMIT) truncated = true;
      log = (log + chunk).slice(-LOG_LIMIT);
    };
    const stop = reason => {
      if (status !== 'finished') return;
      status = reason;
      if (!child.pid) return;
      if (windows) {
        const kill = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true, stdio: 'ignore'
        });
        kill.on('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程已退出 */ }
      }
    };
    const abort = () => stop('interrupted');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', append);
    child.on('error', e => {
      status = 'spawn_failed';
      append(e.message);
    });
    child.on('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      const exitCode = status === 'timeout' ? 124 : (Number.isInteger(code) ? code : 125);
      resolve({ exitCode, status, log: (truncated ? '[日志开头已截断]\n' : '') + log });
    });
  });
}

function projectTestDirectory(project, workspace) {
  const dirs = [...project.dirs].sort((a, b) => Number(b.primary) - Number(a.primary));
  for (const { path } of dirs) {
    try {
      if (gitWorkspaceRoot(path) === workspace) return fs.realpathSync(path);
    } catch { /* 项目可同时登记其他目录 */ }
  }
  throw new Error('变更所属工作区不在该项目配置的目录内');
}

export async function runProjectTest({ core, runner, task, project, diffId, requirementHash, timeoutMs = TIMEOUT, signal: outerSignal }) {
  if (!project?.test_command || project.archived_at) throw new Error('请先在项目设置中配置本地测试命令');
  if (['paused', 'taken_over'].includes(task.runtime_state) || task.archived_at || task.merged_into) {
    throw new Error('当前任务无法执行测试');
  }
  const diff = core.listArtifacts(task.id, { kind: 'diff', limit: 200 })
    .find(artifact => artifact.check_state === 'checked');
  if (!diff || diff.id !== diffId || !diff.meta?.workspace || !diff.meta?.after_worktree) {
    throw new Error('请针对最新的本轮变更运行测试');
  }
  const context = core.getTaskContext(task.id);
  if (diff.meta.context_version !== (context?.version || 0)
    || (diff.meta.requirement_hash && requirementHash && diff.meta.requirement_hash !== requirementHash)) {
    throw new Error('需求或共识已更新，请先登记当前版本的变更');
  }
  const workspace = diff.meta.workspace;
  const cwd = projectTestDirectory(project, workspace);
  return runner.withWorkspaceTest(workspace, async signal => {
    const before = readWorkspaceVersion(workspace);
    if (!matchesDiffVersion(before, diff)) throw new Error('工作区已变化，请先登记当前版本的变更');
    const currentProject = core.getProject(project.id);
    if (currentProject?.test_command !== project.test_command || projectTestDirectory(currentProject, workspace) !== cwd) {
      throw new Error('测试配置已变化');
    }
    const result = await runCommand(project.test_command, cwd, outerSignal ? AbortSignal.any([signal, outerSignal]) : signal, timeoutMs);
    let note = '';
    if (result.status === 'finished') {
      try {
        if (!matchesDiffVersion(readWorkspaceVersion(workspace), diff)) result.status = 'workspace_changed';
      } catch (e) {
        result.status = 'workspace_changed';
        note = e.message;
      }
    }
    if (result.status === 'workspace_changed') note = '测试期间工作区发生变化，结果不能用于验收。' + note;
    if (result.status === 'timeout') note = '测试超时';
    if (result.status === 'interrupted') note = '测试已停止';
    if (result.status === 'spawn_failed') note = '测试进程启动失败';
    return core.recordTestEvidence({
      taskId: task.id, command: project.test_command, diffArtifactId: diff.id,
      log: note ? note + '\n' + result.log : result.log,
      exitCode: result.exitCode, note, requirementHash,
      execution: { ...before, cwd, workspace, project_id: project.id, status: result.status }
    });
  });
}
