// skills.mjs —— 从本机技能目录读取 SKILL.md 正文
//
// OpenCode 与 Codex 对 /slash 的解析并不完全一致。Cabinet 统一读取
// ~/.agents/skills/<name>/SKILL.md（可用 CABINET_SKILLS_DIR 覆盖），
// 把正文注入派工材料，两端行为一致。
//
// 缺失或非法技能名都不抛错：返回 fallback=true，由调用方降级到内置角色提示。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL_NAME = /^[a-z0-9_-]{1,80}$/;
const MAX_BYTES = 16 * 1024;

export function skillsDir() {
  return process.env.CABINET_SKILLS_DIR
    || path.join(os.homedir(), '.agents', 'skills');
}

export function loadSkill(name, opts = {}) {
  const key = String(name || '').trim();
  if (!SKILL_NAME.test(key)) {
    return { name: key, text: '', found: false, fallback: true, path: '', error: '非法技能名' };
  }
  const dir = path.resolve(opts.dir || skillsDir());
  const file = path.resolve(dir, key, 'SKILL.md');
  if (file !== path.join(dir, key, 'SKILL.md') || !file.startsWith(dir + path.sep)) {
    return { name: key, text: '', found: false, fallback: true, path: '', error: '路径越界' };
  }
  try {
    const buf = fs.readFileSync(file);
    let text = buf.subarray(0, MAX_BYTES).toString('utf8');
    // 只剥离开头的 YAML frontmatter；正文里的 --- 分隔线不能误删。
    text = text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim();
    if (!text) {
      return { name: key, text: '', found: false, fallback: true, path: file, error: '技能正文为空' };
    }
    return { name: key, text, found: true, fallback: false, path: file, error: '' };
  } catch (e) {
    return {
      name: key, text: '', found: false, fallback: true, path: file,
      error: e && e.code === 'ENOENT' ? '技能文件不存在' : String(e?.message || e)
    };
  }
}

export function skillText(name, fallbackText = '', opts = {}) {
  const skill = loadSkill(name, opts);
  return {
    ...skill,
    text: skill.text || String(fallbackText || '')
  };
}
