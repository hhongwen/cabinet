// brief.mjs —— 把随手记的一句话，整理成能直接干活的需求
//
// 为什么需要这一步：
//   「诺华报表导出太慢」是一句抱怨，不是一个能派的活。
//   派给 agent 之前，得先有目标、范围、验收标准、动哪个目录。
//
// 输出结构是固定的，因为后面的「派活」要按字段拼 prompt。

import fs from 'node:fs';
import path from 'node:path';
import { createBackend } from './backend.mjs';

const SYSTEM = `你是一个需求分析师。用户用一句话记下了一个任务，
你要把它整理成一份能直接交给工程师（或 AI agent）执行的需求说明。

按这个结构写，用 markdown，不要客套话：

## 目标
一句话说清要达成什么，可验证。

## 背景
从原文能看出的上下文。看不出来就写「原文没提」，不要编。

## 要做的事
2-5 条具体的动作，每条是一个可执行的步骤。

## 验收标准
2-4 条，每条都要能客观判断「做到了没有」。
不要写「体验良好」这种没法验证的。

## 风险 / 待确认
最多 3 条。如果信息够了就写「无明显风险」。
如果原文有歧义，把歧义点写在这里，不要自己拍板。

要求：
- 只用原文和给定信息，不要编造需求
- 有「仓库已回答」时，把它当作背景事实，保留文件与行号；「建议方案」不能写成已确认的验收目标
- 「仍需用户确认」里的业务取舍必须保留在「风险 / 待确认」，不要替用户选
- 原文没说的关键信息（比如具体指标、截止时间），在「待确认」里提问，不要假设
- 不要写"综上所述"之类的废话
- 中文，简洁`;

function readTextPreview(p, max = 1200) {
  try {
    const st = fs.statSync(p);
    if (st.size > 2 * 1024 * 1024) return null;
    const ext = path.extname(p).toLowerCase();
    const ok = ['.txt', '.md', '.json', '.csv', '.log', '.yml', '.yaml',
      '.js', '.mjs', '.ts', '.py', '.java', '.sql', '.html', '.css', '.xml'];
    if (!ok.includes(ext)) return null;
    return fs.readFileSync(p, 'utf8').slice(0, max);
  } catch { return null; }
}

export function createBriefWriter(opts = {}) {
  const backend = opts.backend || createBackend(opts);
  const imagesDir = opts.imagesDir || '';
  const filesDir = opts.filesDir || '';
  const imageBase = opts.imageBase || 'http://127.0.0.1:46001';

  function resolve(nameOrPath, dir) {
    const s = String(nameOrPath || '');
    if (!s) return null;
    if (s.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(s)) return s;
    if (dir) {
      const g = path.join(dir, path.basename(s));
      if (fs.existsSync(g)) return g;
    }
    return fs.existsSync(s) ? path.resolve(s) : null;
  }

  function formatVerification(v) {
    if (!v || !['done', 'partial'].includes(v.state)) return '';
    const f = v.findings || {};
    const lines = [];
    if (f.facts?.length) {
      lines.push('仓库已回答（有出处，可直接作为背景）：');
      for (const x of f.facts) {
        const at = x.path ? '（' + x.path + (x.line ? ':' + x.line : '') + '）' : '';
        lines.push('- ' + x.claim + at + (x.quote ? ' 原文：' + x.quote : ''));
      }
    }
    if (f.suggestions?.length) {
      lines.push('\n建议方案（未确认，不能写成验收目标）：');
      for (const x of f.suggestions) lines.push('- ' + x.text + (x.basis ? '（依据：' + x.basis + '）' : ''));
    }
    if (f.questions?.length) {
      lines.push('\n仍需用户确认的业务取舍：');
      for (const x of f.questions) {
        lines.push('- ' + x.question);
        if (x.options?.length) lines.push('  选项：' + x.options.join('；'));
        if (x.impact) lines.push('  影响：' + x.impact);
      }
    }
    if (f.unverified?.length) {
      lines.push('\n运行环境未核实：');
      for (const x of f.unverified) lines.push('- ' + x);
    }
    if (v.session_id) lines.push('\n查证来源会话：' + v.session_id);
    return lines.join('\n');
  }

  async function write({ task, project, verification, clarifications = [] }) {
    const lines = [];

    lines.push('原始记录：\n' + String(task.payload?.text || task.title || '').slice(0, 3000));

    if (task.payload?.urls?.length) {
      lines.push('相关链接：\n' + task.payload.urls.join('\n'));
    }

    // 快捷澄清里用户已经拍板的补充。它比原文更新，冲突时以它为准。
    const notes = (Array.isArray(clarifications) ? clarifications : [])
      .map((x) => String(x || '').trim()).filter(Boolean);
    if (notes.length) {
      lines.push('澄清记录（用户已补充 / 已确认，优先于原文）：\n'
        + notes.map((x) => '- ' + x.slice(0, 1200)).join('\n'));
    }
    if ((task.dev_gaps || []).length) {
      lines.push('仍未澄清的缺口（必须写进「风险 / 待确认」）：\n'
        + task.dev_gaps.map((x) => '- ' + x).join('\n'));
    }

    if (task.payload?.files?.length) {
      const desc = task.payload.files.map((f) => {
        const p = resolve(f, filesDir);
        const name = path.basename(String(f));
        let size = 0;
        try { size = fs.statSync(p).size; } catch { /* 忽略 */ }
        const preview = p ? readTextPreview(p) : null;
        const head = '- ' + name + '（' + Math.round(size / 1024) + 'KB）';
        return preview ? head + '\n  内容：' + preview.replace(/\s+/g, ' ').slice(0, 600) : head;
      }).join('\n');
      lines.push('附件：\n' + desc);
    }

    // 项目上下文：目录就是「动哪儿」的答案
    if (project) {
      const parts = ['项目：' + project.name];
      if (project.dirs?.length) {
        parts.push('涉及的目录：\n' + project.dirs.map((d) => {
          return '- ' + d.path + (d.note ? '（' + d.note + '）' : '') + (d.primary ? ' [主要]' : '');
        }).join('\n'));
      }
      lines.push(parts.join('\n'));
    }

    // 1B：仓库查证结果。事实有出处，建议和待确认分开，避免把推测写成目标。
    const verified = formatVerification(verification);
    if (verified) lines.push('仓库查证结果：\n' + verified);

    // 已有的对话也带上，里面可能有补充信息
    if (task.messages?.length) {
      const recent = task.messages.slice(-6)
        .map((m) => (m.role === 'user' ? '用户：' : '你：') + String(m.text || '').slice(0, 200))
        .join('\n');
      lines.push('之前的讨论：\n' + recent);
    }

    lines.push('请按格式输出需求说明。');

    const text = lines.join('\n\n');

    // 图片单独传，让模型能看图
    const images = [];
    for (const img of (task.payload?.images || []).slice(0, 3)) {
      const p = resolve(img, imagesDir);
      if (p) images.push(p);
    }

    const r = await backend.chat({ system: SYSTEM, text, images });

    return {
      brief: String(r.text || '').trim().slice(0, 6000),
      backend: r.model || ''
    };
  }

  return { write };
}
