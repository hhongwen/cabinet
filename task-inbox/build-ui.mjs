// build-ui.mjs — 零依赖拼接脚本：把 task-inbox/ui/ 源码模块按顺序拼回单文件 board.html。
// 用法：
//   node task-inbox/build-ui.mjs          生成 / 覆盖 task-inbox/board.html
//   node task-inbox/build-ui.mjs --check  校验磁盘 board.html 与 ui/ 源码完全一致

import { notedGaps } from './acceptance-report.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(HERE, 'ui');
const TARGET = path.join(HERE, 'board.html');

const CSS_PARTS = [
  'styles/01-tokens.css',
  'styles/02-shell-controls.css',
  'styles/03-board-table-dock.css',
  'styles/04-drawer-a11y.css'
];

const JS_PARTS = [
  'scripts/01-core-nav.js',
  'scripts/02-controls-combo.js',
  'scripts/03-board-workspace-table.js',
  'scripts/04-settings-feishu.js',
  'scripts/05-drawer-core.js',
  'scripts/06-drawer-flow-decisions.js',
  'scripts/07-drawer-agents-detail.js',
  'scripts/08-relations-projects-boot.js'
];

const readPart = (rel) => fs.readFileSync(path.join(UI_DIR, rel), 'utf8');

export function assembleBoardHtml() {
  const template = readPart('template.html');
  const css = CSS_PARTS.map(readPart).join('');
  const js = JS_PARTS.map(readPart).join('') + '\n' + notedGaps.toString() + '\n';
  const out = template
    .replace('/* @INJECT_CSS */\n', () => css)
    .replace('/* @INJECT_JS */\n', () => js);
  if (out.includes('/* @INJECT_CSS */') || out.includes('/* @INJECT_JS */')) {
    throw new Error('ui/template.html 缺少或未能替换注入占位符');
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const built = assembleBoardHtml();
  if (check) {
    const current = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, 'utf8') : '';
    if (current !== built) {
      console.error('✗ task-inbox/board.html 与 task-inbox/ui/ 源码不一致，请运行 npm run build:ui');
      process.exit(1);
    }
    console.log('✓ UI 构建产物与 task-inbox/ui/ 一致');
  } else {
    fs.writeFileSync(TARGET, built, 'utf8');
    console.log('✓ 已生成 task-inbox/board.html (' + Buffer.byteLength(built, 'utf8') + ' bytes)');
  }
}
