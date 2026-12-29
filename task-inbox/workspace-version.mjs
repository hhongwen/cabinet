import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GIT_OPTIONS = { timeout: 15000, maxBuffer: 32 * 1024 * 1024, windowsHide: true };
const REPO_ENV_KEYS = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];

function gitEnvironment() {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
  for (const key of REPO_ENV_KEYS) delete env[key];
  return env;
}

const git = (dir, args, env = gitEnvironment()) =>
  execFileSync('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], { ...GIT_OPTIONS, env, stdio: ['ignore', 'pipe', 'pipe'] });

const gitSpawn = (dir, args, env = gitEnvironment()) =>
  spawnSync('git', ['-C', dir, ...args], { ...GIT_OPTIONS, encoding: 'utf8', env });

export function gitWorkspaceRoot(dir) {
  const r = gitSpawn(dir, ['rev-parse', '--show-toplevel']);
  if (r.error) throw r.error;
  if (r.status === 0) return fs.realpathSync(r.stdout.trim());
  if (/not a git repository|must be run in a work tree/.test(r.stderr)) return null;
  throw new Error(r.stderr.trim() || 'Git 无法定位工作区');
}

export function gitCurrentBranch(dir) {
  const r = gitSpawn(dir, ['branch', '--show-current']);
  return !r.error && r.status === 0 ? String(r.stdout || '').trim() : '';
}

export function gitWorkspaceSummary(dir, maxChars = 4000) {
  if (!dir) return '';
  let root;
  try { root = gitWorkspaceRoot(dir); } catch { return ''; }
  if (!root) return '';
  const env = gitEnvironment();
  const runText = (args) => {
    const r = gitSpawn(root, ['-c', 'core.fsmonitor=false', ...args], env);
    return !r.error && r.status === 0 ? String(r.stdout || '').trim() : '';
  };
  const branch = gitCurrentBranch(root);
  const status = runText(['status', '--short']);
  const stat = readHead(root) ? runText(['diff', '--stat', 'HEAD']) : '';
  const parts = [
    branch && '当前分支：' + branch,
    status && '工作区状态（git status --short）：\n' + status,
    stat && '相对 HEAD 统计（git diff --stat HEAD）：\n' + stat
  ].filter(Boolean);
  const text = parts.join('\n\n').trim();
  if (!text) return '';
  return text.length > maxChars ? text.slice(0, maxChars) + '\n[变更清单已截断]' : text;
}

export function gitWorktreeStatus(dir) {
  if (!dir) return null;
  let root;
  try { root = gitWorkspaceRoot(dir); } catch { return null; }
  if (!root) return null;
  const branch = gitCurrentBranch(root);
  const r = gitSpawn(root, ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (r.error || r.status !== 0 || r.signal) {
    const reason = String(r.error?.message || '').trim() || String(r.stderr || '').trim()
      || (r.signal ? 'git 被 ' + r.signal + ' 终止' : 'git status 退出码 ' + r.status);
    return { branch, modified: [], untracked: [], dirtyCount: 0, failed: true, error: reason };
  }
  const modified = [];
  const untracked = [];
  const entries = r.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const line = entries[i];
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const file = line.slice(3);
    if (/[RC]/.test(code)) i++;
    if (!file) continue;
    (code === '??' ? untracked : modified).push(file);
  }
  return { branch, modified, untracked, dirtyCount: modified.length + untracked.length };
}

function readHead(root) {
  const r = gitSpawn(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (r.error) throw r.error;
  if (r.status === 0) return r.stdout.trim();
  if (r.status === 1 && !r.stderr) return '';
  throw new Error(r.stderr.trim() || 'Git 无法读取 HEAD');
}

function readIndex(indexPath) {
  if (fs.existsSync(indexPath + '.lock')) throw new Error('Git 索引正在更新');
  try { return fs.readFileSync(indexPath); }
  catch (e) { if (e.code === 'ENOENT') return Buffer.alloc(0); throw e; }
}

function gitFilterOverrides(root) {
  const r = gitSpawn(root, ['config', '-z', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$']);
  if (r.error) throw r.error;
  if (r.status === 1 && !r.stderr) return [];
  if (r.status !== 0) throw new Error(r.stderr.trim() || 'Git 无法读取文件过滤器配置');
  return [...new Set(r.stdout.split('\0').filter(Boolean))].flatMap((key) =>
    ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
}

export function openWorkspaceSnapshots(root) {
  const indexPath = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).toString().trim();
  const objects = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).toString().trim();
  const filterOverrides = gitFilterOverrides(root);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-workspace-'));
  const close = () => fs.rmSync(temp, { recursive: true, force: true });
  const tempIndex = path.join(temp, 'index');
  const tempObjects = path.join(temp, 'objects');
  try {
    fs.mkdirSync(path.join(tempObjects, 'info'), { recursive: true });
    fs.writeFileSync(path.join(tempObjects, 'info', 'alternates'), objects + '\n');
  } catch (e) { close(); throw e; }
  const env = { ...gitEnvironment(), GIT_INDEX_FILE: tempIndex, GIT_OBJECT_DIRECTORY: tempObjects };
  const run = (...args) => git(root, [...filterOverrides, ...args], env);

  function capture() {
    const head = readHead(root);
    const indexBytes = readIndex(indexPath);
    fs.rmSync(tempIndex, { force: true });
    if (indexBytes.length) fs.writeFileSync(tempIndex, indexBytes);
    const index = run('write-tree').toString().trim();
    run('add', '-A', '--', '.');
    const worktree = run('write-tree').toString().trim();
    if (head !== readHead(root) || !indexBytes.equals(readIndex(indexPath))) {
      throw new Error('采集时 Git 版本发生变化');
    }
    return { head, index, worktree };
  }

  function compare(before, after) {
    const worktree = before.worktree !== after.worktree;
    const index = before.index !== after.index;
    const pairs = [];
    if (worktree) pairs.push([before.worktree, after.worktree, '工作区内容']);
    if (index && (!worktree || before.index !== before.worktree || after.index !== after.worktree)) {
      pairs.push([before.index, after.index, '暂存区内容']);
    }
    const flags = ['--no-ext-diff', '--no-textconv', '--no-renames'];
    const paths = new Set();
    const patches = pairs.map(([from, to, label]) => {
      for (const name of run('diff', ...flags, '--name-only', '-z', from, to).toString().split('\0')) {
        if (name) paths.add(name);
      }
      const patch = run('-c', 'core.quotePath=true', 'diff', ...flags, '--binary', from, to);
      return pairs.length > 1 ? Buffer.concat([Buffer.from(`### ${label}\n`), patch]) : patch;
    });
    return { worktree, index, paths: [...paths].sort(), patch: Buffer.concat(patches) };
  }

  function worktreePatchFromHead(version, paths) {
    if (!version.head || !paths.length) return Buffer.alloc(0);
    return run('--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--binary', '--full-index', version.head, version.worktree, '--', ...paths);
  }
  return { capture, compare, close, worktreePatchFromHead };
}

function pathWithExistingParent(file) {
  const missing = [];
  let current = file;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return file;
    missing.unshift(path.basename(current));
    current = parent;
  }
  try { return path.join(fs.realpathSync(current), ...missing); }
  catch { return file; }
}

export function observedWritePaths(event, dir, root) {
  const names = [];
  if (event?.type === 'item.completed' && event.item?.type === 'file_change' && event.item.status === 'completed') {
    if (Array.isArray(event.item.changes)) names.push(...event.item.changes.map((c) => c?.path));
  } else if (event?.type === 'tool_use' && event.part?.state?.status === 'completed') {
    const { tool, state } = event.part;
    if (['edit', 'write', 'multiedit'].includes(tool)) {
      names.push(
        state.input?.filePath, state.input?.path, state.input?.file_path,
        state.metadata?.filePath, state.metadata?.path, state.metadata?.file_path,
        state.metadata?.filepath, state.metadata?.file, state.metadata?.filediff?.file
      );
      if (Array.isArray(state.input?.edits)) {
        for (const edit of state.input.edits) names.push(edit?.filePath, edit?.path, edit?.file_path);
      }
    }
    if (tool === 'apply_patch' || tool === 'patch') {
      if (Array.isArray(state.metadata?.files)) {
        names.push(...state.metadata.files.flatMap((f) => [
          f?.filePath, f?.path, f?.file_path, f?.relativePath, f?.movePath, f?.move_path, f?.to, f?.from
        ]));
      }
      const patch = typeof state.input?.patchText === 'string' ? state.input.patchText
        : (typeof state.input?.patch === 'string' ? state.input.patch : '');
      for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$|^\*\*\* Move to:\s*(.+)$/gm)) {
        names.push((m[1] || m[2] || '').trim());
      }
    }
  }
  return [...new Set(names.filter((n) => typeof n === 'string' && n.trim()).map((n) =>
    path.relative(root, pathWithExistingParent(path.resolve(dir, n.trim()))).split(path.sep).join('/')
  ).filter((n) => n && n !== '..' && !n.startsWith('../') && !path.isAbsolute(n)))];
}

export function observedShellCommand(event) {
  if (event?.type === 'tool_use' && event.part?.state?.status === 'completed') {
    const { tool, state } = event.part;
    if (tool === 'shell' || tool === 'bash') {
      const command = typeof state.input?.command === 'string' ? state.input.command
        : (typeof state.input?.cmd === 'string' ? state.input.cmd : '');
      const workdir = typeof state.input?.workdir === 'string' ? state.input.workdir
        : (typeof state.input?.cwd === 'string' ? state.input.cwd : '');
      if (command.trim()) return { command, workdir };
    }
  } else if (event?.type === 'item.completed' && event.item?.type === 'command_execution'
    && event.item.status === 'completed' && typeof event.item.command === 'string' && event.item.command.trim()) {
    return { command: event.item.command, workdir: '' };
  }
  return null;
}

export function commandMentionsPath(commands, relPath, dir, root) {
  if (!Array.isArray(commands) || !commands.length || !relPath) return false;
  const normalized = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  const abs = root ? path.resolve(root, normalized) : '';
  const candidates = new Set([normalized, ...(abs ? [abs] : [])]);
  if (dir && abs) {
    const fromDir = path.relative(dir, abs).split(path.sep).join('/');
    if (fromDir && !fromDir.startsWith('../')) candidates.add(fromDir);
  }
  const hasToken = (cmd, token) => {
    if (!token) return false;
    for (let idx = cmd.indexOf(token); idx !== -1; idx = cmd.indexOf(token, idx + 1)) {
      const before = idx === 0 ? '' : cmd[idx - 1];
      const after = idx + token.length >= cmd.length ? '' : cmd[idx + token.length];
      if ((!before || /[\s"'`=:><,;({[/]/.test(before)) && (!after || /[\s"'`=:><,;)}\]]/.test(after))) return true;
    }
    return false;
  };
  for (const item of commands) {
    const cmd = String(item?.command || '');
    if (!cmd) continue;
    for (const c of candidates) if (hasToken(cmd, c)) return true;
    if (item?.workdir && abs) {
      const fromWorkdir = path.relative(item.workdir, abs).split(path.sep).join('/');
      if (fromWorkdir && !fromWorkdir.startsWith('../') && hasToken(cmd, fromWorkdir)) return true;
    }
  }
  return false;
}

export function matchingCommit(diff) {
  if (!diff?.meta?.after_worktree || !diff.meta.workspace) return null;
  try {
    const [head, tree] = git(diff.meta.workspace, ['rev-parse', 'HEAD', 'HEAD^{tree}']).toString().trim().split('\n');
    return tree === diff.meta.after_worktree ? head : '';
  } catch { return null; }
}
