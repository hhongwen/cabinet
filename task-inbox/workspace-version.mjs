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

function git(dir, args, env = gitEnvironment()) {
  return execFileSync('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], {
    ...GIT_OPTIONS, env, stdio: ['ignore', 'pipe', 'pipe']
  });
}

export function gitWorkspaceRoot(dir) {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    ...GIT_OPTIONS, encoding: 'utf8', env: gitEnvironment()
  });
  if (result.error) throw result.error;
  if (result.status === 0) return fs.realpathSync(result.stdout.trim());
  if (/not a git repository|must be run in a work tree/.test(result.stderr)) return null;
  throw new Error(result.stderr.trim() || 'Git 无法定位工作区');
}

export function gitCurrentBranch(dir) {
  const result = spawnSync('git', ['-C', dir, 'branch', '--show-current'], {
    ...GIT_OPTIONS, encoding: 'utf8', env: gitEnvironment()
  });
  if (result.error || result.status !== 0) return '';
  return String(result.stdout || '').trim();
}

export function gitWorkspaceSummary(dir, maxChars = 4000) {
  if (!dir) return '';
  let root;
  try { root = gitWorkspaceRoot(dir); } catch { return ''; }
  if (!root) return '';
  const env = gitEnvironment();
  const runText = (args) => {
    const r = spawnSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
      ...GIT_OPTIONS, encoding: 'utf8', env
    });
    return !r.error && r.status === 0 ? String(r.stdout || '').trim() : '';
  };
  const branch = gitCurrentBranch(root);
  const status = runText(['status', '--short']);
  const stat = readHead(root) ? runText(['diff', '--stat', 'HEAD']) : '';
  const parts = [];
  if (branch) parts.push('当前分支：' + branch);
  if (status) parts.push('工作区状态（git status --short）：\n' + status);
  if (stat) parts.push('相对 HEAD 统计（git diff --stat HEAD）：\n' + stat);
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
  // -uall 把未跟踪目录逐文件列出（否则目录整体算 1 个，归属核对对不上）；
  // quotePath=false 让非 ASCII 文件名保持原样可读。
  const r = spawnSync('git', ['-C', root, '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false',
    'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    ...GIT_OPTIONS, encoding: 'utf8', env: gitEnvironment()
  });
  if (r.error || r.status !== 0 || r.signal) {
    // 失败必须显式标记：把「状态未知」伪装成 dirtyCount 0，会被展示层当成干净工作区。
    const reason = String(r.error?.message || '').trim()
      || String(r.stderr || '').trim()
      || (r.signal ? 'git 被 ' + r.signal + ' 终止' : 'git status 退出码 ' + r.status);
    return { branch, modified: [], untracked: [], dirtyCount: 0, failed: true, error: reason };
  }
  const modified = [];
  const untracked = [];
  // NUL separators preserve whitespace, quotes and non-ASCII names. With -z the
  // destination of a rename/copy comes first, then a separate source path.
  const entries = r.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const line = entries[i];
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const file = line.slice(3);
    if (/[RC]/.test(code)) i++;
    if (!file) continue;
    if (code === '??') untracked.push(file);
    else modified.push(file);
  }
  return { branch, modified, untracked, dirtyCount: modified.length + untracked.length };
}

function readHead(root) {
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
    ...GIT_OPTIONS, encoding: 'utf8', env: gitEnvironment()
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout.trim();
  if (result.status === 1 && !result.stderr) return '';
  throw new Error(result.stderr.trim() || 'Git 无法读取 HEAD');
}

function readIndex(indexPath) {
  if (fs.existsSync(indexPath + '.lock')) throw new Error('Git 索引正在更新');
  try { return fs.readFileSync(indexPath); }
  catch (e) { if (e.code === 'ENOENT') return Buffer.alloc(0); throw e; }
}

function gitFilterOverrides(root) {
  const result = spawnSync('git', ['-C', root, 'config', '-z', '--name-only', '--get-regexp',
    '^filter\\..*\\.(clean|process|required)$'], { ...GIT_OPTIONS, encoding: 'utf8', env: gitEnvironment() });
  if (result.error) throw result.error;
  if (result.status === 1 && !result.stderr) return [];
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Git 无法读取文件过滤器配置');
  return [...new Set(result.stdout.split('\0').filter(Boolean))].flatMap(key =>
    ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
}

export function openWorkspaceSnapshots(root) {
  const indexPath = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).toString().trim();
  const objects = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).toString().trim();
  // 快照与版本核对只采集内容，不触发项目配置的 clean/process 外部命令。
  const filterOverrides = gitFilterOverrides(root);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-workspace-'));
  const close = () => fs.rmSync(temp, { recursive: true, force: true });
  const tempIndex = path.join(temp, 'index');
  const tempObjects = path.join(temp, 'objects');
  try {
    fs.mkdirSync(path.join(tempObjects, 'info'), { recursive: true });
    fs.writeFileSync(path.join(tempObjects, 'info', 'alternates'), objects + '\n');
  } catch (e) {
    close();
    throw e;
  }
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
    // 工作区与暂存区是同一个变化时，保留一份补丁。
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
      return pairs.length > 1 ? Buffer.concat([Buffer.from('### ' + label + '\n'), patch]) : patch;
    });
    return { worktree, index, paths: [...paths].sort(), patch: Buffer.concat(patches) };
  }

  function worktreePatchFromHead(version, paths) {
    if (!version.head || !paths.length) return Buffer.alloc(0);
    return run('--literal-pathspecs','diff','--no-ext-diff','--no-textconv','--no-renames',
      '--binary','--full-index',version.head,version.worktree,'--',...paths);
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
    if (Array.isArray(event.item.changes)) names.push(...event.item.changes.map(change => change?.path));
  } else if (event?.type === 'tool_use' && event.part?.state?.status === 'completed') {
    const { tool, state } = event.part;
    if (tool === 'edit' || tool === 'write' || tool === 'multiedit') {
      names.push(
        state.input?.filePath, state.input?.path, state.input?.file_path,
        state.metadata?.filePath, state.metadata?.path, state.metadata?.file_path,
        state.metadata?.filepath, state.metadata?.file, state.metadata?.filediff?.file
      );
      if (Array.isArray(state.input?.edits)) {
        for (const edit of state.input.edits) {
          names.push(edit?.filePath, edit?.path, edit?.file_path);
        }
      }
    }
    if (tool === 'apply_patch' || tool === 'patch') {
      if (Array.isArray(state.metadata?.files)) {
        names.push(...state.metadata.files.flatMap(file => [
          file?.filePath, file?.path, file?.file_path, file?.relativePath,
          file?.movePath, file?.move_path, file?.to, file?.from
        ]));
      }
      const patch = typeof state.input?.patchText === 'string' ? state.input.patchText
        : typeof state.input?.patch === 'string' ? state.input.patch : '';
      if (patch) {
        for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$|^\*\*\* Move to:\s*(.+)$/gm)) {
          names.push((match[1] || match[2] || '').trim());
        }
      }
    }
  }
  return [...new Set(names.filter(name => typeof name === 'string' && name.trim()).map(name =>
    path.relative(root, pathWithExistingParent(path.resolve(dir, name.trim()))).split(path.sep).join('/')
  ).filter(name => name && name !== '..' && !name.startsWith('../') && !path.isAbsolute(name)))];
}

export function observedShellCommand(event) {
  if (event?.type === 'tool_use' && event.part?.state?.status === 'completed') {
    const { tool, state } = event.part;
    if (tool === 'shell' || tool === 'bash') {
      const command = typeof state.input?.command === 'string' ? state.input.command
        : typeof state.input?.cmd === 'string' ? state.input.cmd : '';
      const workdir = typeof state.input?.workdir === 'string' ? state.input.workdir
        : typeof state.input?.cwd === 'string' ? state.input.cwd : '';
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
  const candidates = new Set([normalized]);
  if (abs) candidates.add(abs);
  if (dir && abs) {
    const fromDir = path.relative(dir, abs).split(path.sep).join('/');
    if (fromDir && !fromDir.startsWith('../')) candidates.add(fromDir);
  }
  const hasToken = (cmd, token) => {
    if (!token) return false;
    let idx = cmd.indexOf(token);
    while (idx !== -1) {
      const before = idx === 0 ? '' : cmd[idx - 1];
      const after = idx + token.length >= cmd.length ? '' : cmd[idx + token.length];
      const okBefore = !before || /[\s"'`=:><,;({[/]/.test(before);
      const okAfter = !after || /[\s"'`=:><,;)}\]]/.test(after);
      if (okBefore && okAfter) return true;
      idx = cmd.indexOf(token, idx + 1);
    }
    return false;
  };
  for (const item of commands) {
    const cmd = String(item?.command || '');
    if (!cmd) continue;
    for (const c of candidates) {
      if (hasToken(cmd, c)) return true;
    }
    if (item?.workdir && abs) {
      const fromWorkdir = path.relative(item.workdir, abs).split(path.sep).join('/');
      if (fromWorkdir && !fromWorkdir.startsWith('../') && hasToken(cmd, fromWorkdir)) return true;
    }
  }
  return false;
}

// Dirty files alone do not tell us whether the reviewed tree was committed.
// Deliberately require an exact tree match, not just a new HEAD.
export function matchingCommit(diff) {
  if (!diff?.meta?.after_worktree || !diff.meta.workspace) return null;
  try {
    const [head,tree] = git(diff.meta.workspace,['rev-parse','HEAD','HEAD^{tree}']).toString().trim().split('\n');
    return tree === diff.meta.after_worktree ? head : '';
  } catch { return null; }
}
