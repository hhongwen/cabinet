import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const safeExists = (p) => { try { return fs.existsSync(p); } catch { return false; } };

export function listRoots() {
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }];
  const roots = [];
  for (let i = 65; i <= 90; i++) {
    const letter = String.fromCharCode(i) + ':\\';
    try {
      fs.accessSync(letter, fs.constants.R_OK);
      roots.push({ name: letter.slice(0, 2), path: letter });
    } catch { /* ignore */ }
  }
  return roots;
}

export function listDir(target) {
  const dir = path.resolve(target || os.homedir());
  if (!fs.statSync(dir).isDirectory()) throw new Error('不是目录: ' + dir);

  const dirs = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || (!e.isDirectory() && !e.isSymbolicLink())) continue;
    try { if (!fs.statSync(path.join(dir, e.name)).isDirectory()) continue; } catch { continue; }
    dirs.push(e.name);
  }
  dirs.sort((a, b) => a.localeCompare(b, 'zh'));

  const parent = path.dirname(dir);
  const isGitRepo = safeExists(path.join(dir, '.git'));
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    dirs: dirs.map((name) => ({ name, path: path.join(dir, name) })),
    isGitRepo,
    isProject: isGitRepo || safeExists(path.join(dir, 'package.json')) || safeExists(path.join(dir, 'AGENTS.md')),
    counts: { dirs: dirs.length }
  };
}
