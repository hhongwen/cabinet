// test-skills.mjs —— 技能正文读取、frontmatter 剥离与安全降级
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSkill, skillText } from './skills.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-skills-'));
const dir = path.join(tmp, 'skills');
fs.mkdirSync(path.join(dir, 'design-review'), { recursive: true });
fs.writeFileSync(path.join(dir, 'design-review', 'SKILL.md'),
  '---\nname: design-review\ndescription: 测试\n---\n# 方案审阅\n先找硬伤。\n', 'utf8');
fs.mkdirSync(path.join(dir, 'big'), { recursive: true });
fs.writeFileSync(path.join(dir, 'big', 'SKILL.md'), 'x'.repeat(20000), 'utf8');

console.log('\n=== 1. 读取与剥离 ===');
{
  const skill = loadSkill('design-review', { dir });
  ok('找到技能', skill.found === true);
  ok('剥离 frontmatter', !skill.text.includes('description:') && skill.text.includes('先找硬伤'));
  ok('缺失安全降级', loadSkill('missing', { dir }).fallback === true);
  ok('路径穿越被拒', loadSkill('../etc', { dir }).fallback === true);
  ok('非法字符被拒', loadSkill('Design Review', { dir }).fallback === true);
  const big = loadSkill('big', { dir });
  ok('按 16KB 截断', Buffer.byteLength(big.text, 'utf8') <= 16 * 1024);
  const fallback = skillText('missing', '内置角色提示', { dir });
  ok('缺失时用兜底正文', fallback.text === '内置角色提示' && fallback.fallback === true);
}

console.log('\n=== 2. 环境变量覆盖 ===');
{
  const previous = process.env.CABINET_SKILLS_DIR;
  process.env.CABINET_SKILLS_DIR = dir;
  ok('CABINET_SKILLS_DIR 生效', loadSkill('design-review').found === true);
  if (previous === undefined) delete process.env.CABINET_SKILLS_DIR;
  else process.env.CABINET_SKILLS_DIR = previous;
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
