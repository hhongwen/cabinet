import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL_NAME = /^[a-z0-9_-]{1,80}$/;
const MAX_BYTES = 16 * 1024;

export const skillsDir = () => process.env.CABINET_SKILLS_DIR || path.join(os.homedir(), '.agents', 'skills');

export function loadSkill(name, opts = {}) {
  const key = String(name || '').trim();
  const miss = (error, file = '') => ({ name: key, text: '', found: false, fallback: true, path: file, error });
  if (!SKILL_NAME.test(key)) return miss('非法技能名');
  const dir = path.resolve(opts.dir || skillsDir());
  const file = path.resolve(dir, key, 'SKILL.md');
  if (file !== path.join(dir, key, 'SKILL.md') || !file.startsWith(dir + path.sep)) return miss('路径越界');
  try {
    const text = fs.readFileSync(file).subarray(0, MAX_BYTES).toString('utf8')
      .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim();
    if (!text) return miss('技能正文为空', file);
    return { name: key, text, found: true, fallback: false, path: file, error: '' };
  } catch (e) {
    return miss(e?.code === 'ENOENT' ? '技能文件不存在' : String(e?.message || e), file);
  }
}

export function skillText(name, fallbackText = '', opts = {}) {
  const skill = loadSkill(name, opts);
  return { ...skill, text: skill.text || String(fallbackText || '') };
}
