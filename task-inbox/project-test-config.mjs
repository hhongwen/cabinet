// 仓库测试配置独立于 Agent 工作目录和只读查证授权。
import fs from 'node:fs';
import path from 'node:path';
import { gitWorkspaceRoot } from './workspace-version.mjs';

export function normalizeTestCommand(value) {
  const command = String(value || '').trim();
  if (command.length > 2000 || /[\x00\r\n]/.test(command)) throw new Error('测试命令只能是一行，最多 2000 字符');
  return command;
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function validateRoot(dirs, value) {
  const raw = String(value || '').trim();
  if (!path.isAbsolute(raw) || fs.lstatSync(raw).isSymbolicLink()) throw new Error('测试仓库必须是实际 Git 根目录的绝对路径');
  const root = fs.realpathSync(raw);
  if (gitWorkspaceRoot(root) !== root) throw new Error('测试仓库必须是实际 Git 根目录');
  if (!(dirs || []).some(d => {
    try { return inside(fs.realpathSync(d.path), root); }
    catch { return false; }
  })) throw new Error('测试仓库不在该项目配置的目录内');
  return root;
}

export function normalizeTestTargets(value, dirs) {
  if (!Array.isArray(value) || value.length > 50) throw new Error('测试仓库配置必须是列表（最多 50 个）');
  const seen = new Set();
  return value.map(entry => {
    let workspace;
    try { workspace = validateRoot(dirs, entry?.workspace); }
    catch (err) { throw new Error('测试仓库配置无效：' + err.message); }
    const command = normalizeTestCommand(entry?.command);
    if (!command) throw new Error('测试仓库命令不能为空');
    if (seen.has(workspace)) throw new Error('测试仓库不能重复配置');
    seen.add(workspace);
    return { workspace, command };
  });
}

export const hasTestTargets = project => Array.isArray(project?.test_targets) && project.test_targets.length > 0;

export function resolveProjectTest(project, workspace) {
  if (!project || project.archived_at) return null;
  if (hasTestTargets(project)) {
    if (!workspace) throw new Error('尚未确定变更所属工作区');
    const target = project.test_targets.find(t => t.workspace === workspace);
    if (!target) throw new Error('未配置该仓库测试命令：' + workspace);
    // 每次执行和验收都重新检查目录边界、实际 Git 根，防止目录被移动/替换。
    if (validateRoot(project.dirs, target.workspace) !== workspace) throw new Error('测试仓库路径已变化');
    const command = normalizeTestCommand(target.command);
    if (!command) throw new Error('测试仓库命令不能为空');
    return { cwd: workspace, command };
  }
  if (!project.test_command) return null;
  const dirs = [...project.dirs].sort((a, b) => Number(b.primary) - Number(a.primary));
  for (const { path } of dirs) {
    try {
      if (gitWorkspaceRoot(path) === workspace) return { cwd: fs.realpathSync(path), command: project.test_command };
    } catch { /* 项目可同时登记其他目录 */ }
  }
  throw new Error('变更所属工作区不在该项目配置的目录内');
}

export function selectedTestCommand(project, workspace) {
  // 展示/规则不因非法路径抛错；真正的执行必须调用严格 resolver。
  if (!hasTestTargets(project)) return project?.test_command || '';
  try { return resolveProjectTest(project, workspace)?.command || ''; }
  catch { return ''; }
}
