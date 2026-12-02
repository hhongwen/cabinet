#!/usr/bin/env node
// readonly-poc.mjs —— 手动跑一次只读仓库分析，用于验收和排查
//
// 用法：
//   node task-inbox/readonly-poc.mjs \
//     --dir /path/to/repo \
//     --prompt "找到定时扫描的入口、频率和通知发送位置，给出文件与行号" \
//     [--model magpie/auto/deepseek-v4.1-flash] [--keep] [--json]
//
// 默认只清理快照，保留 meta.json 和 events.jsonl；--keep 连快照也保留。

import path from 'node:path';
import process from 'node:process';

import { runReadOnlyAnalysis } from './readonly-analysis.mjs';

function parseArgs(argv) {
  const out = { dirs: [], prompt: '', model: '', keep: false, json: false, timeoutMs: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' || a === '-d') out.dirs.push(argv[++i]);
    else if (a === '--prompt' || a === '-p') out.prompt = argv[++i];
    else if (a === '--model' || a === '-m') out.model = argv[++i];
    else if (a === '--timeout-ms') out.timeoutMs = Number(argv[++i]);
    else if (a === '--keep') out.keep = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error('未知参数: ' + a);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.dirs.length || !args.prompt) {
  console.error('用法: node task-inbox/readonly-poc.mjs --dir <repo> [--dir <repo>] --prompt "..." [--model ...] [--keep] [--json]');
  process.exit(args.help ? 0 : 2);
}

try {
  const r = await runReadOnlyAnalysis({
    dirs: args.dirs.map((d) => path.resolve(d)),
    prompt: args.prompt,
    model: args.model || undefined,
    timeoutMs: args.timeoutMs || undefined,
    keep: args.keep,
    baseDir: path.join(process.cwd(), 'data', 'readonly')
  });

  if (args.json) {
    console.log(JSON.stringify({
      id: r.id,
      sessionId: r.sessionId,
      text: r.text,
      timedOut: r.timedOut,
      meta: r.meta,
      eventsFile: r.eventsFile,
      metaPath: r.metaPath
    }, null, 2));
  } else {
    console.log('运行: ' + r.id);
    console.log('会话: ' + r.sessionId);
    console.log('事件: ' + r.eventsFile);
    console.log('版本: ' + (r.meta.repos || []).map((x) => {
      const name = x.name === '.' ? 'repo' : x.name;
      return name + '=' + (x.head_short || 'non-git') + (x.dirty ? '(dirty)' : '');
    }).join(', '));
    console.log('文件: ' + r.meta.files + '，字节: ' + r.meta.bytes);
    console.log('\n--- 分析结果 ---\n');
    console.log(r.text || '(没有正文)');
    if (r.timedOut) console.error('\n[超时]');
  }
} catch (e) {
  console.error('只读分析失败: ' + String(e.message || e));
  if (e.output) {
    console.error('事件: ' + e.output.eventsFile);
    console.error('快照: ' + e.output.root);
  }
  process.exit(1);
}
