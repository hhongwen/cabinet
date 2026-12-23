import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { openWorkspaceSnapshots } from './workspace-version.mjs';
import { resolveProjectTest } from './project-test-config.mjs';
import { requirementHash as computeRequirementHash } from './verification.mjs';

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

export function runCommand(command, cwd, signal, timeoutMs, env = process.env) {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve({ exitCode: 125, status: 'interrupted', log: '执行前已停止' });
      return;
    }
    const windows = process.platform === 'win32';
    const child = spawn(command, {
      cwd, env, shell: true, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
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

export async function runProjectTest({ core, runner, task, project, diffId, requirementHash, timeoutMs = TIMEOUT, signal: outerSignal }) {
  if (!project || project.archived_at) throw new Error('请先在项目设置中配置本地测试命令');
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
  const config = resolveProjectTest(project, workspace);
  if (!config) throw new Error('请先在项目设置中配置本地测试命令');
  const { command, cwd } = config;
  return runner.withWorkspaceTest(workspace, async signal => {
    const validateCurrent = () => {
      const currentTask = core.getTask(task.id);
      if (!currentTask || ['paused', 'taken_over'].includes(currentTask.runtime_state)
        || currentTask.archived_at || currentTask.merged_into) throw new Error('当前任务无法执行测试');
      const currentProject = currentTask.project_id
        ? core.getProject(currentTask.project_id) : core.findProject(currentTask.project);
      if (currentProject?.id !== project.id || currentProject.archived_at) {
        throw new Error('任务所属项目已变化');
      }
      const currentConfig = resolveProjectTest(currentProject, workspace);
      if (currentConfig?.command !== command || currentConfig?.cwd !== cwd) throw new Error('测试配置已变化');
      const latest = core.listArtifacts(task.id, { kind: 'diff', limit: 200 })
        .find(artifact => artifact.check_state === 'checked');
      const currentHash = computeRequirementHash(currentTask, currentProject, {
        filesDir: core.filesDir, imagesDir: core.imagesDir
      });
      if (latest?.id !== diff.id || latest.sha256 !== diff.sha256
        || diff.meta.context_version !== (core.getTaskContext(task.id)?.version || 0)
        || (diff.meta.requirement_hash && diff.meta.requirement_hash !== currentHash)
        || (requirementHash && currentHash !== requirementHash)) {
        throw new Error('需求、共识或本轮变更已更新，请先登记当前版本的变更');
      }
    };
    validateCurrent();
    const before = readWorkspaceVersion(workspace);
    if (!matchesDiffVersion(before, diff)) throw new Error('工作区已变化，请先登记当前版本的变更');
    const result = await runCommand(command, cwd, outerSignal ? AbortSignal.any([signal, outerSignal]) : signal, timeoutMs);
    let note = '';
    if (result.status === 'finished') {
      try {
        if (!matchesDiffVersion(readWorkspaceVersion(workspace), diff)) result.status = 'workspace_changed';
      } catch (e) {
        result.status = 'workspace_changed';
        note = e.message;
      }
    }
    if (result.status === 'finished') {
      try { validateCurrent(); }
      catch (e) {
        result.status = 'configuration_changed';
        note = '测试期间任务或配置发生变化，结果不能用于验收。' + e.message;
      }
    }
    if (result.status === 'workspace_changed') note = '测试期间工作区发生变化，结果不能用于验收。' + note;
    if (result.status === 'timeout') note = '测试超时';
    if (result.status === 'interrupted') note = '测试已停止';
    if (result.status === 'spawn_failed') note = '测试进程启动失败';
    return core.recordTestEvidence({
      taskId: task.id, command, diffArtifactId: diff.id,
      log: note ? note + '\n' + result.log : result.log,
      exitCode: result.exitCode, note, requirementHash,
      execution: { ...before, cwd, workspace, project_id: project.id, status: result.status }
    });
  });
}
