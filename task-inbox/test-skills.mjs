// test-skills.mjs —— 技能正文读取、frontmatter 剥离与安全降级
import path from 'node:path';
import { loadSkill, skillText } from './skills.mjs';
import { createSuite, mkTmp, rmDir, writeFiles } from './test-helpers.mjs';

const { ok, section, done } = createSuite();
const tmp = mkTmp('cabinet-skills-');
const dir = path.join(tmp, 'skills');
writeFiles(dir, {
  'design-review/SKILL.md': '---\nname: design-review\ndescription: 测试\n---\n# 方案审阅\n先找硬伤。\n',
  'big/SKILL.md': 'x'.repeat(20000)
});

section('1. 读取与剥离');
const skill = loadSkill('design-review', { dir });
ok('找到技能', skill.found === true);
ok('剥离 frontmatter', !skill.text.includes('description:') && skill.text.includes('先找硬伤'));
for (const [label, name] of [['缺失安全降级', 'missing'], ['路径穿越被拒', '../etc'], ['非法字符被拒', 'Design Review']]) {
  ok(label, loadSkill(name, { dir }).fallback === true);
}
ok('按 16KB 截断', Buffer.byteLength(loadSkill('big', { dir }).text, 'utf8') <= 16 * 1024);
const fb = skillText('missing', '内置角色提示', { dir });
ok('缺失时用兜底正文', fb.text === '内置角色提示' && fb.fallback === true);

section('2. 环境变量覆盖');
const prev = process.env.CABINET_SKILLS_DIR;
process.env.CABINET_SKILLS_DIR = dir;
ok('CABINET_SKILLS_DIR 生效', loadSkill('design-review').found === true);
if (prev === undefined) delete process.env.CABINET_SKILLS_DIR;
else process.env.CABINET_SKILLS_DIR = prev;

done(() => rmDir(tmp));
