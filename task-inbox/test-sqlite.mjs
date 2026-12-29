// test-sqlite.mjs —— 存储层自测：迁移 + 核心行为
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createCore } from './core.mjs';
import { SCHEMA_VERSION, openSqlite } from './storage.mjs';
import { createSuite, mkTmp, rmDir, writeFiles } from './test-helpers.mjs';

const { ok, eq, throws, section, done } = createSuite();
const tmp = mkTmp('ti-test-');

const cols = (c, t) => c.conn().all(`PRAGMA table_info(${t})`).map((x) => x.name);
const tables = (c) => c.conn().all("SELECT name FROM sqlite_master WHERE type='table'").map((x) => x.name);
const schemaVer = (c) => c.conn().get("SELECT value FROM meta WHERE key='schema_version'").value;
const dropCols = (c, t, list) => {
  for (const col of list) { try { c.conn().exec(`ALTER TABLE ${t} DROP COLUMN ${col}`); } catch {} }
};
function testMigration(fromVer, downgrade, verify, { dir = tmp, checkVersionLabel = '版本升到当前版本' } = {}) {
  downgrade();
  const upgraded = createCore(dir);
  upgraded.init();
  if (checkVersionLabel) eq(checkVersionLabel, schemaVer(upgraded), String(SCHEMA_VERSION));
  verify(upgraded);
  upgraded.close();
}

const LEGACY = {
  version: 2,
  projects: [
    { id: 'p_a', name: '默认', aliases: [], dirs: [], created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' },
    { id: 'p_b', name: '诺华', aliases: ['novartis', 'NVRP'], dirs: [{ path: 'D:\\code\\novartis', note: '主后端', primary: true }], created_at: '2026-01-02T00:00:00.000Z', updated_at: '2026-01-02T00:00:00.000Z' },
    '知识库',
    {}
  ],
  tasks: [
    {
      id: 't_1', title: '第一条', kind: 'text',
      payload: { text: '原文', images: [], files: [], urls: ['http://example.com'], path: null },
      project: '诺华', project_id: 'p_b', category: '开发', status: 'todo', priority: 'p1',
      note: '备注', source: 'quick',
      messages: [
        { id: 'm_1', role: 'user', text: '改成 P0', patch: null, at: '2026-01-03T01:00:00.000Z' },
        { id: 'm_2', role: 'assistant', text: '好', patch: { priority: 'p0' }, at: '2026-01-03T01:00:05.000Z' }
      ],
      brief: '## 目标\n做点什么', brief_at: '2026-01-04T00:00:00.000Z',
      classify_state: 'done', classify_reason: '因为所以', classify_model: 'magpie:xxx',
      claimed_by: null,
      created_at: '2026-01-03T00:00:00.000Z', updated_at: '2026-01-04T00:00:00.000Z',
      doing_at: null, done_at: null
    },
    {
      id: 't_2', title: '第二条', kind: 'link',
      payload: { text: null, images: ['img_1.png'], files: [], urls: [], path: null },
      project: '知识库', category: '', status: 'done', priority: 'p3', note: '', source: 'chat',
      messages: [], brief: '', brief_at: null,
      classify_state: 'off', classify_reason: '', classify_model: '', claimed_by: 'agent-x',
      created_at: '2026-01-05T00:00:00.000Z', updated_at: '2026-01-05T00:00:00.000Z',
      doing_at: '2026-01-05T00:00:01.000Z', done_at: '2026-01-06T00:00:00.000Z'
    }
  ]
};

writeFiles(tmp, {
  'tasks.json': JSON.stringify(LEGACY, null, 2),
  'settings.json': JSON.stringify({ backend: 'magpie', model: 'auto/x', classify: false })
});

section('1. 从 tasks.json 迁移');
const core = createCore(tmp);
const mg = core.init().migration;
ok('迁移成功', mg.migrated === true, mg.reason);
eq('项目数（跳过脏项目）', mg.projects, 3);
eq('任务数', mg.tasks, 2);
eq('消息数', mg.messages, 2);
ok('tasks.json 改名留档', !!mg.backup && fs.existsSync(mg.backup));
ok('原位置已不存在', !fs.existsSync(path.join(tmp, 'tasks.json')));
ok('tasks.db 已创建', fs.existsSync(path.join(tmp, 'tasks.db')));
eq('字符串项目被升级成对象', core.findProject('知识库')?.name, '知识库');

section('2. 逐字段比对');
{
  const FIELDS = ['id', 'title', 'kind', 'project', 'category', 'status', 'priority',
    'note', 'source', 'brief', 'brief_at', 'classify_state', 'classify_reason', 'classify_model',
    'claimed_by', 'created_at', 'updated_at', 'doing_at', 'done_at'];
  const normMsgs = (ms) => ms.map((m) => ({
    id: m.id, role: m.role, text: m.text, patch: m.patch ?? null, attachments: m.attachments ?? null, at: m.at
  }));
  for (const orig of LEGACY.tasks) {
    const got = core.getTask(orig.id);
    if (!got) { ok('任务存在 ' + orig.id, false); continue; }
    const bad = FIELDS.filter((f) => String(orig[f] ?? null) !== String(got[f] ?? null))
      .map((f) => `${f}: ${JSON.stringify(orig[f] ?? null)}≠${JSON.stringify(got[f] ?? null)}`);
    ok(`字段全对 ${orig.id}（${orig.title}）`, bad.length === 0, bad.join('; '));
    eq('payload 一致 ' + orig.id, orig.payload, got.payload);
    eq('消息一致 ' + orig.id, normMsgs(orig.messages), normMsgs(core.listMessages(orig.id)));
    if (!orig.project_id) {
      ok('缺 project_id 的被补齐 ' + orig.id, !!got.project_id, 'project_id 仍为空');
      eq('补齐的 project_id 指向同名项目 ' + orig.id, core.getProject(got.project_id)?.name, orig.project);
    } else {
      eq('已有 project_id 保持不变 ' + orig.id, got.project_id, orig.project_id);
    }
  }
}

section('3. 设置');
{
  const s = core.loadSettings();
  eq('backend 从 settings.json 迁入', s.backend, 'magpie');
  eq('classify 从 settings.json 迁入', s.classify, false);
  core.saveSettings({ backend: 'opencode' });
  eq('saveSettings 生效', core.loadSettings().backend, 'opencode');
  throws('非法 backend 被拒', () => core.saveSettings({ backend: 'nope' }));
}

section('4. 增删改');
{
  const t = core.add({ title: '自测任务', project: '自测项目', priority: 'p1', text: '原始内容', source: 'test' });
  ok('add 返回 id', !!t.id);
  ok('add 自动建项目', core.listProjects().some((p) => p.name === '自测项目'));
  eq('新任务消息数为 0', t.message_count, 0);

  core.pushMessage(t.id, { role: 'user', text: '第一句' });
  core.pushMessage(t.id, { role: 'assistant', text: '回一句', patch: { priority: 'p0' } });
  eq('消息写入条数', core.listMessages(t.id).length, 2);
  eq('recentMessages 拿最近 1 条', core.recentMessages(t.id, 1).map((m) => m.text), ['回一句']);
  eq('空 patch 存成 null', core.listMessages(t.id)[0].patch, null);

  eq('状态改为 doing', core.patch(t.id, { status: 'doing' }).status, 'doing');
  ok('doing_at 已填', !!core.getTask(t.id).doing_at);
  eq('优先级改为 p0', core.patch(t.id, { priority: 'p0' }).priority, 'p0');
  const merged = core.patch(t.id, { payload: { urls: ['http://example.com'] } });
  eq('payload 合并保留原 text', merged.payload.text, '原始内容');
  eq('payload 合并新增 urls', merged.payload.urls, ['http://example.com']);
  throws('非法状态被拒', () => core.patch(t.id, { status: 'nonsense' }));

  const src = core.add({ title: '换项目样本', project: '项目甲' });
  const dst = core.add({ title: '另一条', project: '项目乙' });
  eq('换了项目名', core.patch(src.id, { project: '项目乙' }).project, '项目乙');
  eq('project_id 跟着换', core.getTask(src.id).project_id, core.getTask(dst.id).project_id);
  eq('只发 project_id', core.patch(src.id, { project_id: core.listProjects()[0].id }).project, core.listProjects()[0].name);

  const before = core.state().counts;
  core.move(t.id, 'done');
  const after = core.state().counts;
  eq('doing 计数 -1', after.doing, before.doing - 1);
  eq('done 计数 +1', after.done, before.done + 1);

  const legacy = core.add({ title: '有项目名但没有项目 ID', project: '旧项目' });
  const inbox = core.add({ title: '默认收件' });
  const draft = core.add({ title: '待澄清', project: '旧项目', dev_ready: false });
  core.conn().run('UPDATE tasks SET project_id = NULL WHERE id = ?', [legacy.id]);
  const snapshot = core.state({ include_archived: true });
  eq('空项目 ID 的卡仍属于看板', snapshot.tasks.find((x) => x.id === legacy.id).board_view, 'board');
  eq('默认项目属于收件筐', snapshot.tasks.find((x) => x.id === inbox.id).board_view, 'inbox');
  eq('待澄清不进看板', snapshot.tasks.find((x) => x.id === draft.id).board_view, 'clarify');
  eq('后端计数和看板归属一致', snapshot.counts.todo, snapshot.tasks.filter((x) => x.board_view === 'board' && x.status === 'todo').length);
  for (const row of [legacy, inbox, draft]) core.remove(row.id);

  ok('state 不含 messages 字段', core.state().tasks.every((x) => x.messages === undefined));
  ok('state 带 message_count', typeof core.getTask(t.id).message_count === 'number');

  core.setBrief(t.id, '## 目标\n测试');
  ok('setBrief 写入', core.getTask(t.id).brief.startsWith('## 目标'));
  ok('brief_at 已填', !!core.getTask(t.id).brief_at);
  eq('手改 Brief 标 user', core.getTask(t.id).brief_source, 'user');
  core.setBrief(t.id, '## 目标\n自动稿', { source: 'auto' });
  eq('自动 Brief 标 auto', core.getTask(t.id).brief_source, 'auto');
}

section('5. 项目操作');
{
  const proj = core.addProject('临时项目', { aliases: ['temp'], dirs: [{ path: 'D:\\x', note: 'n' }] });
  ok('addProject 成功', !!proj.id);
  eq('findProject 按别名', core.findProject('temp')?.name, '临时项目');
  eq('aliases 存成数组', core.findProject('temp')?.aliases, ['temp']);
  throws('重名项目被拒', () => core.addProject('临时项目'));
  eq('updateProject 改名', core.updateProject(proj.id, { name: '改名项目' }).name, '改名项目');
  eq('改名后任务上的冗余名同步', core.add({ title: '挂上去', project: '改名项目' }) && core.getProject(proj.id)?.name, '改名项目');

  const tp = core.add({ title: '挂到临时项目', project: '改名项目' });
  eq('deleteProject 返回被删项', core.deleteProject(proj.id).removed.id, proj.id);
  ok('原项目下的任务没被删', core.getTask(tp.id) !== null);
  ok('至少要留一个项目', (() => {
    const left = core.listProjects();
    let blocked = false;
    try { core.deleteProject(left[0].id); } catch { blocked = left.length === 1; }
    return left.length > 1 || blocked;
  })());
}

section('6. 删除任务级联清消息');
{
  const dt = core.add({ title: '待删除' });
  core.pushMessage(dt.id, { role: 'user', text: 'x' });
  eq('删前有消息', Number(core.conn().get('SELECT COUNT(*) AS c FROM messages WHERE task_id = ?', [dt.id]).c), 1);
  core.remove(dt.id);
  eq('删后无任务', core.getTask(dt.id), null);
  eq('删后消息级联清空', Number(core.conn().get('SELECT COUNT(*) AS c FROM messages WHERE task_id = ?', [dt.id]).c), 0);
}

section('7. init 幂等');
{
  const countBeforeInit = core.count();
  ok('第二次 init 不重复迁移', core.init().migration.migrated === false);
  eq('任务数不变', core.count(), countBeforeInit);
}

section('8. 排序与过滤');
{
  const ORDER = { p0: 0, p1: 1, p2: 2, p3: 3, p4: 4 };
  const all = core.list({}).tasks;
  ok('列表按优先级排序', all.every((t, i) => i === 0 || (ORDER[all[i - 1].priority] ?? 9) <= (ORDER[t.priority] ?? 9)));
  ok('status 过滤生效', core.list({ status: 'todo' }).tasks.every((x) => x.status === 'todo'));
  ok('project 过滤生效', core.list({ project: '诺华' }).tasks.every((x) => x.project === '诺华' || x.project_id === 'p_b'));
  ok('limit 生效', core.list({ limit: 1 }).tasks.length <= 1);
}

section('9. 批量写入不撞 id');
{
  const ids = new Set();
  let collide = false;
  try {
    core.conn().tx(() => {
      for (let i = 0; i < 500; i++) {
        const x = core.add({ title: 'bulk-' + i, project: '默认' });
        const m = core.pushMessage(x.id, { role: 'user', text: 'm' + i });
        if (ids.has(x.id) || ids.has(m.id)) { collide = true; break; }
        ids.add(x.id); ids.add(m.id);
      }
    });
  } catch (e) { collide = true; console.log('  批量写入异常: ' + e.message); }
  ok('500 任务 + 500 消息 id 全唯一', !collide && ids.size === 1000);
}

section('10. needs_project 往返（P0-2）');
{
  const np = core.add({ title: '判不出项目', project: '默认' });
  eq('新建默认 false', core.getTask(np.id).needs_project, false);
  eq('patch 成 true', core.patch(np.id, { needs_project: true }).needs_project, true);
  eq('重新读仍是 true', core.getTask(np.id).needs_project, true);
  eq('state 里带这个字段', core.state().tasks.find((x) => x.id === np.id).needs_project, true);
  eq('patch 回 false', core.patch(np.id, { needs_project: false }).needs_project, false);
}

section('11. 删任务清附件（P0-3）');
{
  const img = core.saveImage('data:image/png;base64,' + Buffer.from('png-bytes').toString('base64'));
  const fil = core.saveFile('data:application/pdf;base64,' + Buffer.from('pdf-bytes').toString('base64'), 'a.pdf');
  const withFiles = core.add({ title: '带附件', images: [img.path], files: [fil.path] });
  ok('附件已落盘', fs.existsSync(img.path) && fs.existsSync(fil.path));
  eq('清掉 2 个附件', core.remove(withFiles.id).removedFiles.length, 2);
  ok('附件真的没了', !fs.existsSync(img.path) && !fs.existsSync(fil.path));
  eq('任务确实删了', core.getTask(withFiles.id), null);

  const outside = path.join(tmp, 'outside.txt');
  fs.writeFileSync(outside, 'x');
  const dangerous = core.add({ title: '危险路径', files: ['../../../../etc/passwd', outside] });
  eq('目录外的文件不被删', core.remove(dangerous.id).removedFiles.length, 0);
  ok('外部文件还在', fs.existsSync(outside));
}

section('12. 卡死的 pending 会被收成 failed（P1-2）');
{
  const stuck = core.add({ title: '卡住的', classify_state: 'pending' });
  core.conn().run('UPDATE tasks SET updated_at = ? WHERE id = ?', ['2020-01-01T00:00:00.000Z', stuck.id]);
  const fresh = core.add({ title: '刚提交', classify_state: 'pending' });
  eq('只收了超时那条', core.init().revived, 1);
  eq('老任务变 failed', core.getTask(stuck.id).classify_state, 'failed');
  eq('新任务还是 pending', core.getTask(fresh.id).classify_state, 'pending');
  ok('reason 写清了原因', /中断/.test(core.getTask(stuck.id).classify_reason));
}

section('13. v1 → v2 schema 迁移（P1-5）');
testMigration(1, () => {
  dropCols(core, 'tasks', ['needs_project']);
  core.conn().run("UPDATE meta SET value='1' WHERE key='schema_version'");
  ok('降级成功（列已删）', !cols(core, 'tasks').includes('needs_project'));
}, (v2) => {
  ok('迁移后补回了列', cols(v2, 'tasks').includes('needs_project'));
  ok('老数据没丢', v2.count() > 0);
  ok('老任务 needs_project 默认 false', v2.state({ include_archived: true }).tasks.every((t) => t.needs_project === false));
}, { checkVersionLabel: '一路升到当前版本' });

section('13b. v2 → v3 schema 迁移（四个字段一次加完）');
testMigration(2, () => {
  dropCols(core, 'tasks', ['dev_ready', 'archived_at']);
  dropCols(core, 'messages', ['attachments']);
  dropCols(core, 'projects', ['sort_order']);
  core.conn().run("UPDATE meta SET value='2' WHERE key='schema_version'");
  ok('降级成功（四列都没了）',
    !cols(core, 'tasks').includes('dev_ready') && !cols(core, 'tasks').includes('archived_at')
    && !cols(core, 'messages').includes('attachments') && !cols(core, 'projects').includes('sort_order'));
}, (v3) => {
  ok('tasks.dev_ready 回来了', cols(v3, 'tasks').includes('dev_ready'));
  ok('tasks.archived_at 回来了', cols(v3, 'tasks').includes('archived_at'));
  ok('messages.attachments 回来了', cols(v3, 'messages').includes('attachments'));
  ok('projects.sort_order 回来了', cols(v3, 'projects').includes('sort_order'));
  const oldTasks = v3.state({ include_archived: true }).tasks;
  ok('老任务全部 dev_ready=1', oldTasks.length > 0 && oldTasks.every((t) => t.dev_ready === true));
  ok('老任务全部未归档', oldTasks.every((t) => t.archived_at === null));
  const projs = v3.listProjects();
  ok('sort_order 全部有值', projs.every((p) => Number.isFinite(p.sort_order)));
  eq('「默认」的 sort_order 是 0', projs.find((p) => p.name === '默认')?.sort_order, 0);
  eq('「默认」排在第一位', projs[0].name, '默认');
  ok('其它项目都排在「默认」之后', projs.slice(1).every((p) => p.sort_order > 0));
  ok('listProjects 带 isDefault', projs.filter((p) => p.isDefault).length === 1);
  ok('老对话还在', v3.listMessages('t_1').length === 2);
});

section('13b2. v3 → v4 schema 迁移（dev_gaps）');
testMigration(3, () => {
  dropCols(core, 'tasks', ['dev_gaps']);
  core.conn().run("UPDATE meta SET value='3' WHERE key='schema_version'");
  ok('降级成功（dev_gaps 没了）', !cols(core, 'tasks').includes('dev_gaps'));
}, (v4) => {
  ok('tasks.dev_gaps 回来了', cols(v4, 'tasks').includes('dev_gaps'));
  const all = v4.state({ include_archived: true }).tasks;
  ok('老任务的 dev_gaps 是空数组', all.length > 0 && all.every((t) => Array.isArray(t.dev_gaps) && t.dev_gaps.length === 0));
});

section('13b3. dev_gaps 的写读与清零');
{
  const t = core.add({ title: '缺信息的任务', dev_ready: false, dev_gaps: ['慢在哪一步', '目标响应时间', '谁来验收', '第四条该被截掉'] });
  eq('落库时截到 3 条', t.dev_gaps.length, 3);
  eq('内容原样', core.getTask(t.id).dev_gaps, ['慢在哪一步', '目标响应时间', '谁来验收']);
  core.patch(t.id, { dev_gaps: ['  有空白  ', '', 42, { a: 1 }, '正常'] });
  eq('非字符串和空串被过滤', core.getTask(t.id).dev_gaps, ['有空白', '正常']);
  core.patch(t.id, { dev_ready: true });
  eq('开工后 gaps 清零', core.getTask(t.id).dev_gaps, []);
  ok('dev_ready 也变成 true', core.getTask(t.id).dev_ready === true);
  core.patch(t.id, { dev_gaps: ['用户自己写的'] });
  eq('可以只改 gaps', core.getTask(t.id).dev_gaps, ['用户自己写的']);
}

section('13c. 「默认」不可删（DEF-1）');
{
  const def = core.listProjects().find((p) => p.name === '默认');
  const err = throws('deleteProject(默认) 被拒绝', () => core.deleteProject(def.id));
  ok('错误话说清了原因', /收件筐/.test(String(err?.message)));
  ok('「默认」还在', core.listProjects().some((p) => p.name === '默认'));

  const junk = core.addProject('待删项目');
  const stuckTask = core.add({ title: '挂在待删项目下', project: '待删项目' });
  const r = core.deleteProject(junk.id);
  eq('其它项目可删', r.removed.id, junk.id);
  eq('它的任务回到收件筐', r.movedTo, '默认');
  eq('任务本身没被删', core.getTask(stuckTask.id)?.project, '默认');
}

section('13d. 项目拖拽排序（SIDE-1）');
{
  const [a, b, c] = ['排序A', '排序B', '排序C'].map((n) => core.addProject(n));
  const def = core.listProjects().find((p) => p.isDefault);
  eq('新项目排在最后', core.listProjects().slice(-1)[0].id, c.id);

  const after = core.reorderProjects([c.id, def.id, a.id, b.id]);
  eq('传入的三个按顺序排在前面', after.slice(1, 4).map((p) => p.name), ['排序C', '排序A', '排序B']);
  eq('「默认」仍在第一位', after[0].name, '默认');
  eq('「默认」仍是 0', after[0].sort_order, 0);
  eq('其余从 1 开始', after.slice(1).map((p) => p.sort_order), after.slice(1).map((_, i) => i + 1));

  throws('未知 id 被拒', () => core.reorderProjects([a.id, 'p_not_exist']));
  eq('被拒时顺序没变', core.listProjects().map((p) => p.id).indexOf(a.id), 2);

  for (let i = 0; i < 5; i++) core.reorderProjects([b.id, c.id, a.id]);
  const orders = core.listProjects().map((p) => p.sort_order);
  eq('sort_order 无重复', orders.length, new Set(orders).size);

  core.reorderProjects([a.id, b.id]);
  const partial = core.listProjects().map((p) => p.sort_order);
  eq('部分提交也不重复', partial.length, new Set(partial).size);
}

section('13e. 已完成自动归档（LIFE-2）');
{
  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const oldDone = core.add({ title: '31 天前就做完了' });
  core.move(oldDone.id, 'done');
  core.conn().run('UPDATE tasks SET done_at = ? WHERE id = ?', [daysAgo(31), oldDone.id]);
  const freshDone = core.add({ title: '今天刚做完' });
  core.move(freshDone.id, 'done');

  eq('默认阈值是 30 天', core.loadSettings().archive_after_days, 30);
  const n = core.archiveStale(30);
  ok('归档了至少 1 条', n >= 1, `归档 ${n} 条`);
  const archived = core.getTask(oldDone.id);
  ok('超期的那条有 archived_at', !!archived.archived_at);
  ok('归档不动 status', archived.status === 'done');
  ok('刚做完的没被归档', core.getTask(freshDone.id).archived_at === null);
  ok('list() 默认不含归档', !core.list().tasks.some((t) => t.id === oldDone.id));
  ok('list({include_archived:1}) 含归档', core.list({ include_archived: 1 }).tasks.some((t) => t.id === oldDone.id));
  ok('state() 默认不含归档', !core.state().tasks.some((t) => t.id === oldDone.id));

  const withArchive = core.state({ include_archived: true });
  const noneArchive = core.state();
  ok('counts 不含已归档', noneArchive.counts.done <= withArchive.tasks.filter((t) => t.status === 'done' && !t.archived_at).length);
  eq('counts 仍然只有三个键', Object.keys(noneArchive.counts), ['todo', 'doing', 'done']);

  eq('取回后 archived_at 为 null', core.patch(oldDone.id, { archived_at: null }).archived_at, null);
  ok('取回后回到默认列表', core.list().tasks.some((t) => t.id === oldDone.id));
  core.conn().run('UPDATE tasks SET done_at = ? WHERE id = ?', [daysAgo(31), oldDone.id]);
  core.archiveStale(30);
}

section('13f. dev_ready（待澄清，LIFE-1）');
{
  const vague = core.add({ title: '那个页面有点慢', dev_ready: false });
  eq('库里存成布尔 false', core.getTask(vague.id).dev_ready, false);
  ok('默认任务是 1', core.getTask(core.add({ title: '默认可开工' }).id).dev_ready === true);

  const only0 = core.list({ dev_ready: 0 }).tasks;
  ok('dev_ready=0 只返回待澄清的', only0.length >= 1 && only0.every((t) => t.dev_ready === false));
  ok('待澄清那条在里面', only0.some((t) => t.id === vague.id));
  ok('dev_ready=1 排除了它', !core.list({ dev_ready: 1 }).tasks.some((t) => t.id === vague.id));
  ok('不传 dev_ready 时两种都返回', core.list().tasks.some((t) => t.id === vague.id));
  ok('字符串 "0" 生效', core.list({ dev_ready: '0' }).tasks.every((t) => t.dev_ready === false));
  ok('空值等于不传', core.list({ dev_ready: '' }).tasks.length >= only0.length);
  eq('确认可以开工 → 回到 1', core.patch(vague.id, { dev_ready: true }).dev_ready, true);
  ok('state 里也带这个字段', typeof core.state().tasks[0].dev_ready === 'boolean');
  ok('state 里也带 archived_at', core.state().tasks.every((t) => 'archived_at' in t));
}

section('13g. 对话附件（UI-3）');
{
  const img = core.saveImage('data:image/png;base64,' + Buffer.from('chat-png').toString('base64'));
  const fl = core.saveFile('data:text/markdown;base64,' + Buffer.from('# hi').toString('base64'), 'note.md');
  const t = core.add({ title: '对话里带附件' });
  core.pushMessage(t.id, { role: 'user', text: '', attachments: { images: [img.path], files: [fl.path] } });
  const m = core.listMessages(t.id)[0];
  eq('attachments.images 能读回来', m.attachments.images, [img.path]);
  eq('attachments.files 能读回来', m.attachments.files, [fl.path]);
  eq('空文字也允许（纯附件）', m.text, '');

  core.pushMessage(t.id, { role: 'user', text: '没带附件' });
  eq('没附件时存 null', core.listMessages(t.id)[1].attachments, null);
  core.pushMessage(t.id, { role: 'user', text: '空壳附件', attachments: { images: [], files: [] } });
  eq('两个数组都空也存 null', core.listMessages(t.id)[2].attachments, null);

  ok('图先落盘了', fs.existsSync(img.path) && fs.existsSync(fl.path));
  const removed = core.remove(t.id);
  ok('删任务把对话里的图一起清掉', !fs.existsSync(img.path));
  ok('删任务把对话里的文件一起清掉', !fs.existsSync(fl.path));
  eq('清掉的附件数一共 2 个', removed.removedFiles.length, 2);
  ok('删完任务就没了', core.getTask(t.id) === null);
}

section('14. revision 变更指纹（P1-1）');
{
  let prev = core.revision();
  ok('是短字符串', typeof prev === 'string' && prev.length > 0 && prev.length < 20, prev);
  eq('什么都不做时稳定', core.revision(), prev);

  let revTask;
  for (const [label, fn] of [
    ['新增任务会变', () => { revTask = core.add({ title: 'rev-test' }); }],
    ['改字段会变', () => core.patch(revTask.id, { note: '改个字段' })],
    ['加消息会变', () => core.pushMessage(revTask.id, { role: 'user', text: '一句话' })],
    ['改状态会变', () => core.move(revTask.id, 'done')],
    ['删除会变（COUNT 起作用）', () => core.remove(revTask.id)],
    ['改设置会变', () => core.saveSettings({ backend: 'opencode' })]
  ]) {
    fn();
    const cur = core.revision();
    ok(label, cur !== prev);
    prev = cur;
  }
  eq('连续两次调用一致', core.revision(), core.revision());
  const sA = core.revision('1|-'), sB = core.revision('0|0');
  ok('同一视图的指纹稳定（不因 scope 自我变化）', core.revision('1|-') === sA);
  ok('不同视图的指纹不同', sA !== sB, `${sA} / ${sB}`);
  ok('不带 scope 仍可用（老调用点）', typeof core.revision() === 'string');
}

section('15. 导出与备份（P1-4）');
{
  const before = core.count();
  const dump = core.exportAll();
  eq('导出格式是 version 3', dump.version, 3);
  eq('导出任务数一致（含归档）', dump.tasks.length, before);
  ok('导出里真有归档任务', dump.tasks.some((t) => t.archived_at));
  ok('导出带 schema 版本', typeof dump.schema_version === 'number');
  ok('导出带导出时间', !!dump.exported_at);
  ok('任务都带 messages 数组', dump.tasks.every((t) => Array.isArray(t.messages)));

  const jsonPath = path.join(tmp, 'roundtrip.json');
  fs.writeFileSync(jsonPath, JSON.stringify(dump), 'utf8');
  ok('回读后仍可解析', JSON.parse(fs.readFileSync(jsonPath, 'utf8')).tasks.length === dump.tasks.length);

  const bak = core.backupTo(path.join(tmp, 'bak.db'));
  ok('备份文件已生成', fs.existsSync(bak.file));
  ok('备份文件非空', bak.bytes > 0);
  const bdb = openSqlite(bak.file);
  eq('备份里的任务数一致', Number(bdb.get('SELECT COUNT(*) AS c FROM tasks').c), before);
  eq('备份里的消息数一致', Number(bdb.get('SELECT COUNT(*) AS c FROM messages').c), core.conn().get('SELECT COUNT(*) AS c FROM messages').c);
  bdb.close();
  throws('同名备份不会被覆盖', () => core.backupTo(bak.file));
  fs.unlinkSync(bak.file);
}

section('16. 卡片关系：v4 → v5 迁移');
testMigration(4, () => {
  core.conn().exec('DROP TABLE IF EXISTS links');
  dropCols(core, 'tasks', ['merged_into', 'split_state']);
  core.conn().run("UPDATE meta SET value='4' WHERE key='schema_version'");
  ok('降级成功（links 表没了）', !tables(core).includes('links'));
  ok('降级成功（merged_into 没了）', !cols(core, 'tasks').includes('merged_into'));
}, (v5) => {
  ok('links 表回来了', tables(v5).includes('links'));
  const c5 = cols(v5, 'tasks');
  ok('tasks.merged_into 回来了', c5.includes('merged_into'));
  ok('tasks.split_state 回来了', c5.includes('split_state'));
  ok('老任务 merged_into 全是 null', v5.state({ include_archived: true }).tasks.every((t) => t.merged_into === null));
});

section('17. 卡片关系：合并 / 拆分');
{
  const a = core.add({ title: '合并样本A', text: 'A 的原文' });
  const b = core.add({ title: '合并样本B', text: 'B 的原文' });
  const c = core.add({ title: '拆分样本', text: 'C 的原文' });
  core.pushMessage(a.id, { role: 'user', text: 'A 的对话' });
  core.pushMessage(b.id, { role: 'user', text: 'B 的对话' });

  const merged = core.mergeTasks([a.id, b.id], { title: '合并后的卡' });
  ok('合并生成新卡', !!merged && merged.id !== a.id && merged.id !== b.id);
  eq('新卡标题按 opts', merged.title, '合并后的卡');

  const a2 = core.getTask(a.id), b2 = core.getTask(b.id);
  eq('旧卡A 标了 merged_into', a2.merged_into, merged.id);
  eq('旧卡B 标了 merged_into', b2.merged_into, merged.id);
  ok('旧卡没被删', !!a2 && !!b2);
  ok('旧卡没被归档', !a2.archived_at && !b2.archived_at);
  eq('旧卡A 的对话还在', core.listMessages(a.id).length, 1);
  eq('旧卡B 的对话还在', core.listMessages(b.id).length, 1);
  eq('旧卡A 的原文还在', a2.payload.text, 'A 的原文');
  eq('新卡有 2 条 merge_parent 出边', core.listLinks(merged.id).asFrom.length, 2);
  ok('link_counts 反映了合并', merged.link_counts.merge_parent >= 2);
  ok('新卡 has_merge 为真', merged.has_merge === true);

  const roErr = throws('被合并的卡不能改字段', () => core.patch(a.id, { title: '想改历史' }));
  ok('错误话说清了原因', /合并|历史/.test(String(roErr?.message)));
  throws('已被合并的卡不能再合并', () => core.mergeTasks([a.id, c.id], {}));
  throws('单张卡合并被拒', () => core.mergeTasks([c.id], {}));

  const visible = core.state({}).tasks.map((t) => t.id);
  ok('被合并的卡不出现在看板', !visible.includes(a.id) && !visible.includes(b.id));
  ok('合并出来的卡在看板上', visible.includes(merged.id));

  eq('撤销还原了 2 张', core.revertMerge(merged.id).restored.length, 2);
  eq('旧卡A 不再指向任何人', core.getTask(a.id).merged_into, null);
  eq('旧卡B 不再指向任何人', core.getTask(b.id).merged_into, null);
  ok('旧卡A 恢复可编辑', (() => { try { core.patch(a.id, { title: '合并样本A（已恢复）' }); return true; } catch { return false; } })());
  ok('合并出来的卡被归档（不是删除）', !!core.getTask(merged.id).archived_at);
  eq('撤销后没有 merge_parent 边', core.listLinks(merged.id).asFrom.length, 0);

  const split = core.splitTask(c.id, [{ title: '子卡1' }, { title: '子卡2' }, { title: '子卡3' }]);
  eq('拆出 3 张子卡', split.children.length, 3);
  eq('原卡变成 done', split.source.status, 'done');
  ok('原卡备注里记了子项', /已拆分为 3 条/.test(split.source.note));
  eq('原卡有 3 条 split_of 出边', core.listLinks(c.id).asFrom.length, 3);
  ok('原卡 has_split 为真', core.getTask(c.id).has_split === true);
  ok('子卡都活着', split.children.every((x) => core.getTask(x.id)));
  eq('子卡继承原卡项目', split.children[0].project, c.project);

  const e1 = core.add({ title: '只读样本E1' }), e2 = core.add({ title: '只读样本E2' });
  core.mergeTasks([e1.id, e2.id], { title: '合并E' });
  const smErr = throws('拆一条已被合并的卡被拒', () => core.splitTask(e1.id, [{ title: 'x' }, { title: 'y' }]));
  ok('错误话说清了原因', /合并|历史/.test(String(smErr?.message)));

  const d1 = core.add({ title: '待合并D1' }), d2 = core.add({ title: '待合并D2' });
  const dm = core.mergeTasks([d1.id, d2.id], { title: '合并D' });
  core.remove(d1.id);
  ok('删旧卡后新卡还在', !!core.getTask(dm.id));
  eq('删旧卡后对应那条边被级联清掉', core.listLinks(dm.id).asFrom.length, 1);
  core.remove(dm.id);
  eq('删合并卡后旧卡D2 的 merged_into 被清空', core.getTask(d2.id).merged_into, null);
  ok('旧卡D2 恢复可编辑', (() => { try { core.patch(d2.id, { title: '待合并D2（已解锁）' }); return true; } catch { return false; } })());
}

section('20. 层级（parent / child）');
testMigration(6, () => {
  core.conn().exec('DROP INDEX IF EXISTS idx_tasks_parent');
  dropCols(core, 'tasks', ['parent_id']);
  core.conn().run("UPDATE meta SET value='6' WHERE key='schema_version'");
  ok('降级成功（parent_id 没了）', !cols(core, 'tasks').includes('parent_id'));
}, (v7) => {
  ok('tasks.parent_id 回来了', cols(v7, 'tasks').includes('parent_id'));
  ok('老任务 parent_id 都是 null', v7.state({ include_archived: true }).tasks.every((t) => t.parent_id === null));
});

{
  const p = core.add({ title: '父卡P', project: '层级样本' });
  const [c1, c2, c3] = ['子项C1', '子项C2', '子项C3'].map((title) => core.add({ title, project: '层级样本' }));
  for (const c of [c1, c2, c3]) core.linkTasks(c.id, p.id, 'parent');

  eq('子卡的 parent_id 指向父卡', core.getTask(c1.id).parent_id, p.id);
  eq('childrenOf 返回 3 个', core.childrenOf(p.id).length, 3);
  eq('父卡 child_count 是 3', core.getTask(p.id).child_count, 3);
  ok('父卡 has_children 为真', core.getTask(p.id).has_children === true);
  eq('子卡没有 has_children', core.getTask(c1.id).has_children, false);
  eq('subtree 初始全是 todo', core.getTask(p.id).subtree.todo, 3);

  core.move(c1.id, 'done'); core.move(c2.id, 'done');
  eq('2/3 完成时父卡还是 todo', core.getTask(p.id).status, 'todo');
  eq('subtree 反映 2 个 done', core.getTask(p.id).subtree.done, 2);

  core.move(c3.id, 'done');
  eq('子项全 done 后父卡自动 done', core.getTask(p.id).status, 'done');
  ok('派生 done 也写了 done_at（否则归档漏掉它）', !!core.getTask(p.id).done_at);

  const lockErr = throws('有子项的卡改 status 被拒', () => core.patch(p.id, { status: 'doing' }));
  ok('错误话说清了原因', /子项/.test(String(lockErr?.message)));

  core.move(c1.id, 'todo');
  eq('取消一个子项后父卡退回 todo', core.getTask(p.id).status, 'todo');
  eq('派生回退时清掉 done_at', core.getTask(p.id).done_at, null);

  const g = core.add({ title: '祖父G', project: '层级样本' });
  const mid = core.add({ title: '中间M', project: '层级样本' });
  const leaf = core.add({ title: '叶子L', project: '层级样本' });
  core.linkTasks(mid.id, g.id, 'parent'); core.linkTasks(leaf.id, mid.id, 'parent');
  ok('三层建得起来', core.getTask(leaf.id).parent_id === mid.id);
  core.move(leaf.id, 'done');
  eq('叶子 done → 中间 done', core.getTask(mid.id).status, 'done');
  eq('叶子 done → 祖父也 done', core.getTask(g.id).status, 'done');

  throws('父子成环被拒', () => core.linkTasks(g.id, leaf.id, 'parent'));

  let cur = core.add({ title: '深0', project: '层级样本' });
  const chain = [cur.id];
  for (let i = 1; i <= 4; i++) {
    const n = core.add({ title: '深' + i, project: '层级样本' });
    core.linkTasks(n.id, cur.id, 'parent');
    chain.push(n.id); cur = n;
  }
  eq('5 层能建起来', chain.length, 5);
  const deepErr = throws('第 6 层被拒', () => core.linkTasks(core.add({ title: '深5', project: '层级样本' }).id, cur.id, 'parent'));
  ok('错误信息提到了拆项目', /拆项目|5 层/.test(String(deepErr?.message)));

  core.unlinkTasks(c3.id, p.id, 'parent');
  eq('解除后子卡 parent_id 清空', core.getTask(c3.id).parent_id, null);
  eq('解除后父卡少一个子项', core.getTask(p.id).child_count, 2);
  throws('还剩 2 个子项时仍然只读', () => core.patch(p.id, { status: 'doing' }));

  core.unlinkTasks(c1.id, p.id, 'parent'); core.unlinkTasks(c2.id, p.id, 'parent');
  eq('全部解除后 child_count 归零', core.getTask(p.id).child_count, 0);
  ok('全部解除后父卡可以手改状态', (() => { try { core.patch(p.id, { status: 'todo' }); return true; } catch { return false; } })());

  const dp = core.add({ title: '待删父卡', project: '层级样本' });
  const dc = core.add({ title: '待删子卡', project: '层级样本' });
  core.linkTasks(dc.id, dp.id, 'parent');
  core.remove(dp.id);
  eq('删父卡后子卡 parent_id 清空', core.getTask(dc.id).parent_id, null);
  ok('删父卡后子卡还在', !!core.getTask(dc.id));
}

section('18. 重开后数据还在');
{
  const totalBefore = core.count();
  core.close();
  const core2 = createCore(tmp);
  eq('重开后任务数一致', core2.count(), totalBefore);
  ok('重开后数据非空', core2.count() > 0);
  core2.close();
}

section('19. 依赖关系');
{
  testMigration(5, () => {
    const c0 = createCore(tmp); c0.init();
    dropCols(c0, 'tasks', ['link_warn']);
    c0.conn().run("UPDATE meta SET value='5' WHERE key='schema_version'");
    ok('降级成功（link_warn 没了）', !cols(c0, 'tasks').includes('link_warn'));
    c0.close();
  }, (v6) => {
    ok('tasks.link_warn 回来了', cols(v6, 'tasks').includes('link_warn'));
    ok('SCHEMA_VERSION ≥ 6（v6 那批迁移必须已经存在）', SCHEMA_VERSION >= 6, String(SCHEMA_VERSION));
    ok('老任务的 link_warn 是空串', v6.state({ include_archived: true }).tasks.every((t) => t.link_warn === ''));
  });

  const dep = createCore(tmp); dep.init();
  const p = dep.add({ title: '前置：RIS 表对接' });
  const d = dep.add({ title: '通知：架构变更定时检查' });
  dep.linkTasks(d.id, p.id, 'depends_on');

  const b = dep.blockedBy(d.id);
  ok('建 depends_on 边后 blocked', b.blocked === true);
  eq('waiting 里就是那条前置', b.waiting.map((x) => x.id), [p.id]);
  eq('waiting 项带标题', b.waiting[0].title, '前置：RIS 表对接');
  ok('waiting 项带 status/project', b.waiting[0].status === 'todo' && typeof b.waiting[0].project === 'string');
  ok('前置自己不被阻塞', dep.blockedBy(p.id).blocked === false);

  dep.move(p.id, 'done');
  ok('前置 done 之后不再 blocked', dep.blockedBy(d.id).blocked === false);
  eq('waiting 清空', dep.blockedBy(d.id).waiting.length, 0);
  ok('done 之后可以进 doing', dep.move(d.id, 'doing').status === 'doing');

  const p2 = dep.add({ title: '前置：埋点上报' });
  const d2 = dep.add({ title: '通知：等埋点' });
  dep.linkTasks(d2.id, p2.id, 'depends_on');
  const errDoing = throws('前置没做完时进 doing 被拒', () => dep.move(d2.id, 'doing'));
  ok('错误信息里带前置标题', /前置：埋点上报/.test(String(errDoing?.message)), String(errDoing?.message));
  ok('错误信息里带条数', /还有 1 条前置没做完/.test(String(errDoing?.message)), String(errDoing?.message));
  throws('前置没做完时直接标 done 也被拒', () => dep.move(d2.id, 'done'));
  throws('patch 改状态同样被拦', () => dep.patch(d2.id, { status: 'doing' }));

  const d3 = dep.add({ title: '已经在做的卡' });
  dep.move(d3.id, 'doing');
  dep.linkTasks(d3.id, dep.add({ title: '后补的前置' }).id, 'depends_on');
  ok('补前置后立刻算 blocked', dep.getTask(d3.id).blocked === true);
  ok('blocked 的卡退回去不被拦', dep.move(d3.id, 'todo').status === 'todo');

  const p4 = dep.add({ title: '前置：会被合并的' }), p5 = dep.add({ title: '前置：合并的另一半' });
  const d4 = dep.add({ title: '下游：等一条会被合并的前置' });
  dep.linkTasks(d4.id, p4.id, 'depends_on');
  ok('合并前 blocked', dep.blockedBy(d4.id).blocked === true);
  dep.mergeTasks([p4.id, p5.id], { title: '合并出来的前置' });
  ok('被合并的前置不再算阻塞', dep.blockedBy(d4.id).blocked === false);
  eq('waiting 清空', dep.blockedBy(d4.id).waiting.length, 0);
  ok('下游卡因此可以进 doing', dep.move(d4.id, 'doing').status === 'doing');
  ok('前置被合并时下游留了提示', dep.getTask(d4.id).link_warn.trim().length > 0);
  ok('提示里说清是「合并」', /原来的前置「前置：会被合并的」被合并了/.test(dep.getTask(d4.id).link_warn), dep.getTask(d4.id).link_warn);

  const c1 = dep.add({ title: '环A' }), c2 = dep.add({ title: '环B' }), c3 = dep.add({ title: '环C' });
  dep.linkTasks(c1.id, c2.id, 'depends_on');
  const cyc = throws('反向再加一条被拒（成环）', () => dep.linkTasks(c2.id, c1.id, 'depends_on'));
  ok('错误信息说清了是依赖成环', /依赖关系会成环/.test(String(cyc?.message)), String(cyc?.message));
  eq('被拒之后边没写进去', dep.listLinks(c2.id).asFrom.length, 0);
  dep.linkTasks(c2.id, c3.id, 'depends_on');
  throws('间接环（三节点）也被拒', () => dep.linkTasks(c3.id, c1.id, 'depends_on'));
  throws('不能自己依赖自己', () => dep.linkTasks(c1.id, c1.id, 'depends_on'));

  const m1 = dep.add({ title: '混合样本M1' }), m2 = dep.add({ title: '混合样本M2' });
  const mm = dep.mergeTasks([m1.id, m2.id], { title: '混合合并M' });
  let crossKind = null;
  try { dep.linkTasks(m1.id, mm.id, 'depends_on'); } catch (e) { crossKind = e.message; }
  ok('merge 链不参与 depends_on 的环检测', crossKind === null, String(crossKind));
  dep.unlinkTasks(m1.id, mm.id, 'depends_on');

  const s1 = dep.add({ title: '派生：等的那个' }), s2 = dep.add({ title: '派生：前置一' }), s3 = dep.add({ title: '派生：前置二' });
  dep.linkTasks(s1.id, s2.id, 'depends_on'); dep.linkTasks(s1.id, s3.id, 'depends_on');
  const byId = new Map(dep.state({ include_archived: true }).tasks.map((t) => [t.id, t]));
  ok('state 里 s1 是 blocked', byId.get(s1.id).blocked === true);
  eq('s1 的 waiting_count', byId.get(s1.id).waiting_count, 2);
  eq('s1 的 blocking_count', byId.get(s1.id).blocking_count, 0);
  eq('s2 的 blocking_count', byId.get(s2.id).blocking_count, 1);
  eq('s3 的 blocking_count', byId.get(s3.id).blocking_count, 1);
  ok('s2 自己不被阻塞', byId.get(s2.id).blocked === false);
  eq('s2 的 waiting_count', byId.get(s2.id).waiting_count, 0);
  const one = dep.list({ include_archived: true }).tasks.find((t) => t.id === s1.id);
  ok('list() 里也有这些字段', one.blocked === true && one.waiting_count === 2 && one.blocking_count === 0);
  ok('getTask 也带上（抽屉读这一份）', dep.getTask(s1.id).blocked === true);
  eq('link_counts.depends_on 两个方向都算', dep.getTask(s1.id).link_counts.depends_on, 2);
  dep.move(s2.id, 'done');
  eq('一条前置做完后 waiting_count 降下来', dep.getTask(s1.id).waiting_count, 1);
  ok('还有一条没做完时仍然 blocked', dep.getTask(s1.id).blocked === true);

  const w1 = dep.add({ title: '下游：前置会被删' }), w2 = dep.add({ title: '前置：马上被删' });
  dep.linkTasks(w1.id, w2.id, 'depends_on');
  ok('删之前没有被删提示', dep.getTask(w1.id).link_warn === '');
  dep.remove(w2.id);
  const warned = dep.getTask(w1.id).link_warn;
  ok('删掉前置后下游有 link_warn', warned.trim().length > 0, JSON.stringify(warned));
  ok('提示里说清是「删除」并带标题', /原来的前置「前置：马上被删」被删除了/.test(warned), warned);
  ok('删完之后不再 blocked', dep.getTask(w1.id).blocked === false);
  eq('link_warn 能清空', dep.patch(w1.id, { link_warn: '' }).link_warn, '');
  ok('清提示不影响标题', dep.getTask(w1.id).title === '下游：前置会被删');
  dep.close();
}

section('21. 表格字段（v8：seq_no / plan_* / owner / *_hours）');
{
  const DROP8 = ['seq_no', 'plan_start_at', 'plan_end_at', 'owner', 'estimate_hours', 'actual_hours'];
  let totalBefore = 0;
  testMigration(7, () => {
    const v7 = createCore(tmp); v7.init();
    dropCols(v7, 'tasks', DROP8);
    v7.conn().run("UPDATE meta SET value='7' WHERE key='schema_version'");
    ok('降级成功（6 列都没了）', DROP8.every((c) => !cols(v7, 'tasks').includes(c)));
    totalBefore = Number(v7.conn().get('SELECT COUNT(*) AS c FROM tasks').c);
    ok('降级不会删数据', totalBefore > 0, String(totalBefore));
    v7.close();
  }, (v8) => {
    ok('tasks 的 6 个列回来了', DROP8.every((c) => cols(v8, 'tasks').includes(c)));
    eq('迁移不动任务条数', Number(v8.conn().get('SELECT COUNT(*) AS c FROM tasks').c), totalBefore);
    const seqs = v8.conn().all('SELECT seq_no FROM tasks ORDER BY seq_no').map((r) => Number(r.seq_no));
    eq('每条任务都有 seq_no', seqs.length, totalBefore);
    ok('seq_no 没有 null', seqs.every((n) => Number.isFinite(n) && n > 0));
    eq('seq_no 从 1 开始', seqs[0], 1);
    eq('seq_no 不重复', new Set(seqs).size, seqs.length);
    eq('最早的卡拿到 T-001', v8.conn().get('SELECT id, seq_no FROM tasks ORDER BY created_at, rowid LIMIT 1').seq_no, 1);
    ok('迁移后派生字段 no 也对得上', v8.state({ include_archived: true }).tasks.every((t) => t.no === 'T-' + String(t.seq_no).padStart(3, '0')));
    const snap = () => v8.conn().all('SELECT id, seq_no FROM tasks ORDER BY id').map((r) => `${r.id}:${r.seq_no}`);
    const before2 = snap();
    v8.init();
    eq('重跑 init 不动已有 seq_no', snap(), before2);
  });

  const tt = createCore(tmp); tt.init();
  const maxSeq = Number(tt.conn().get('SELECT MAX(seq_no) AS m FROM tasks').m);
  const n1 = tt.add({ title: '表格样本一', project: '表格样本' });
  eq('新任务 seq_no = MAX+1', n1.seq_no, maxSeq + 1);
  const n2 = tt.add({ title: '表格样本二', project: '表格样本' });
  eq('再建一条继续 +1', n2.seq_no, maxSeq + 2);
  eq('add 返回里带派生 no', n2.no, 'T-' + String(maxSeq + 2).padStart(3, '0'));
  eq('落库的 seq_no 也是这个', Number(tt.conn().get('SELECT seq_no FROM tasks WHERE id=?', [n2.id]).seq_no), maxSeq + 2);

  const t1 = tt.conn().get('SELECT id FROM tasks WHERE seq_no = 1');
  eq('seq_no=1 派生 T-001', tt.getTask(t1.id).no, 'T-001');
  ok('低于 100 的补零见到 3 位', /^T-\d{3,}$/.test(tt.getTask(t1.id).no), tt.getTask(t1.id).no);

  const p = tt.patch(n1.id, { owner: ' 韩宏文 ', estimate_hours: 3.5, actual_hours: '2', plan_start_at: '2026-03-05', plan_end_at: '2026-03-09' });
  eq('owner 写进去了（并去掉首尾空格）', p.owner, '韩宏文');
  eq('estimate_hours 写进去了', p.estimate_hours, 3.5);
  eq('actual_hours 字符串 "2" 存成数字 2', p.actual_hours, 2);
  eq('plan_start_at 写进去了', p.plan_start_at, '2026-03-05');
  eq('plan_end_at 写进去了', p.plan_end_at, '2026-03-09');

  const seqBefore = tt.getTask(n1.id).seq_no;
  eq('seq_no 不可改（patch 忽略它）', tt.patch(n1.id, { seq_no: 9999 }).seq_no, seqBefore);
  eq('库里 seq_no 也没变', Number(tt.conn().get('SELECT seq_no FROM tasks WHERE id=?', [n1.id]).seq_no), seqBefore);

  const cleared = tt.patch(n1.id, { owner: '', plan_end_at: null, estimate_hours: null });
  eq('owner 清空后是 null', cleared.owner, null);
  eq('plan_end_at 清空后是 null', cleared.plan_end_at, null);
  eq('estimate_hours 清空后是 null', cleared.estimate_hours, null);
  ok('库里存的也是 NULL 而不是空串', tt.conn().get('SELECT owner FROM tasks WHERE id=?', [n1.id]).owner === null);

  tt.patch(n1.id, { plan_start_at: '2026-04-01' });
  eq('只改 plan_start_at 时 actual_hours 原样保留', tt.getTask(n1.id).actual_hours, 2);
  eq('只改 plan_start_at 时 plan_start_at 变了', tt.getTask(n1.id).plan_start_at, '2026-04-01');

  for (const [label, v, exp] of [
    ["estimate_hours '' → null", '', null], ["estimate_hours '   ' → null", '   ', null],
    ["estimate_hours 'abc' → null", 'abc', null], ['estimate_hours -1 → null', -1, null],
    ['estimate_hours null → null', null, null], ['estimate_hours 0 是合法值', 0, 0]
  ]) eq(label, tt.patch(n1.id, { estimate_hours: v }).estimate_hours, exp);
  for (const [label, v] of [["actual_hours 'abc' → null", 'abc'], ['actual_hours -2.5 → null', -2.5]]) {
    eq(label, tt.patch(n1.id, { actual_hours: v }).actual_hours, null);
  }
  tt.patch(n1.id, { actual_hours: 'abc' });
  ok('库里的 actual_hours 是 NULL', tt.conn().get('SELECT actual_hours FROM tasks WHERE id=?', [n1.id]).actual_hours === null);

  const dErr = throws("'2026/03/05' 被拒", () => tt.patch(n1.id, { plan_start_at: '2026/03/05' }));
  ok('错误话说清了格式', /YYYY-MM-DD/.test(String(dErr?.message)));
  for (const [label, v] of [
    ["'20260305' 被拒", '20260305'], ["'2026-3-5' 被拒（要求两位）", '2026-3-5'],
    ["'2026-02-31' 被拒（那天不存在）", '2026-02-31'], ["'2026-13-01' 被拒（月份不存在）", '2026-13-01']
  ]) throws(label, () => tt.patch(n1.id, { plan_start_at: v }));
  eq('被拒之后原来的值没被改掉', tt.getTask(n1.id).plan_start_at, '2026-04-01');
  throws('plan_end_at 同样校验', () => tt.patch(n1.id, { plan_end_at: '明天' }));
  eq('空串仍然是合法的「清空」', tt.patch(n1.id, { plan_end_at: '' }).plan_end_at, null);

  const n3 = tt.add({ title: '带业务字段的新卡', project: '表格样本', owner: '  李四  ', estimate_hours: '-1', actual_hours: 'abd', plan_start_at: '2026-05-06' });
  eq('add 的 owner 也去空格', n3.owner, '李四');
  eq('add 的 estimate_hours 负数 → null', n3.estimate_hours, null);
  eq("add 的 actual_hours 'abd' → null", n3.actual_hours, null);
  eq('add 的 plan_start_at 正常写入', n3.plan_start_at, '2026-05-06');
  throws('add 的非法日期也抛错', () => tt.add({ title: '日期非法的新卡', plan_start_at: '2026/5/6' }));
  ok('add 被拒后没有留下半条任务', !tt.state({ include_archived: true }).tasks.some((x) => x.title === '日期非法的新卡'));

  const inState = tt.state({ include_archived: true }).tasks.find((x) => x.id === n1.id);
  ok('state 带表格字段', inState.seq_no === seqBefore && inState.no === tt.getTask(n1.id).no && 'estimate_hours' in inState && 'plan_start_at' in inState && 'owner' in inState);
  const inList = tt.list({ include_archived: true }).tasks.find((x) => x.id === n1.id);
  ok('list 带表格字段', inList.no === inState.no && inList.plan_start_at === inState.plan_start_at);
  const dumped = tt.exportAll().tasks.find((x) => x.id === n1.id);
  ok('导出里有 seq_no / owner / 工时', dumped.seq_no === seqBefore && dumped.owner === null && dumped.actual_hours === null && dumped.plan_start_at === '2026-04-01');
  ok('导出里没有派生的 no（由 seq_no 推得出来）', dumped.no === undefined);
  tt.close();
}

section('21b. 侧栏计数 = 看板可见数');
{
  const b = createCore(tmp);
  const before = b.state({ include_archived: true }).counts;
  const visible = b.add({ title: '看板可见', status: 'todo', dev_ready: true, project: '计数测试项目' });
  const draft = b.add({ title: '待澄清的', status: 'todo', dev_ready: false, project: '计数测试项目' });
  const inboxTask = b.add({ title: '筐里的', status: 'todo', project: '默认' });
  const arch = b.add({ title: '归档的', status: 'done', project: '计数测试项目' });
  b.patch(arch.id, { archived_at: '2026-01-01T00:00:00.000Z' });

  const after = b.state({ include_archived: true }).counts;
  eq('counts.todo 只 +1（待澄清和收件筐都不算）', after.todo - before.todo, 1);
  eq('counts.done 不 +（归档的不算）', after.done - before.done, 0);
  const st = b.state({ include_archived: true });
  const boardVisible = st.tasks.filter((t) => !t.archived_at && !t.merged_into && t.dev_ready !== false && t.project !== '默认');
  eq('counts.todo 等于看板可见的 todo 条数', st.counts.todo, boardVisible.filter((t) => t.status === 'todo').length);
  eq('counts.done 等于看板可见的 done 条数', st.counts.done, boardVisible.filter((t) => t.status === 'done').length);
  eq('total = 三列之和', st.total, st.counts.todo + st.counts.doing + st.counts.done);
  for (const t of [visible, draft, inboxTask, arch]) b.remove(t.id);
  b.close();
}

// 重新打开核心连接供 22-37 使用
const c2 = createCore(tmp); c2.init();

section('22. Agent Session（v9）');
{
  testMigration(8, () => {
    c2.conn().exec('DROP TABLE IF EXISTS session_turns; DROP TABLE IF EXISTS agent_sessions;');
    dropCols(c2, 'projects', ['default_agent', 'default_model', 'archived_at']);
    c2.conn().run("UPDATE meta SET value='8' WHERE key='schema_version'");
  }, (v9) => {
    ok('agent_sessions 表回来了', tables(v9).includes('agent_sessions'));
    ok('session_turns 表回来了', tables(v9).includes('session_turns'));
    ok('projects 三个列回来了', ['default_agent', 'default_model', 'archived_at'].every((c) => cols(v9, 'projects').includes(c)));
  }, { checkVersionLabel: null });

  const p = c2.addProject('临时归档项目');
  c2.updateProject(p.id, { default_agent: 'opencode', default_model: 'provider/model-a' });
  eq('默认 Agent 落库', c2.getProject(p.id).default_agent, 'opencode');
  eq('默认模型落库', c2.getProject(p.id).default_model, 'provider/model-a');

  const t = c2.add({ title: '归档项目里的任务', project: '临时归档项目' });
  throws('有活跃任务时拒绝归档', () => c2.updateProject(p.id, { archived_at: '2026-01-01T00:00:00.000Z' }));
  c2.patch(t.id, { status: 'done' });
  c2.patch(t.id, { archived_at: '2026-01-01T00:00:00.000Z' });
  c2.updateProject(p.id, { archived_at: '2026-01-01T00:00:00.000Z' });
  ok('默认列表看不到已归档项目', !c2.listProjects().some((x) => x.id === p.id));
  ok('include_archived 能看到', c2.listProjects({ include_archived: true }).some((x) => x.id === p.id));
  throws('已归档项目不能再接新任务', () => c2.add({ title: '不该落进归档项目', project: '临时归档项目' }));
  c2.updateProject(p.id, { archived_at: null });
  ok('恢复后重新出现在列表', c2.listProjects().some((x) => x.id === p.id));

  const host = c2.add({ title: '会话宿主', project: 'Cabinet' });
  const sess = c2.createSession({ taskId: host.id, role: 'dev', agent: 'opencode', workingDirectory: tmp, model: 'provider/model-a' });
  eq('外部 Session ID 先为空', sess.external_session_id, null);
  eq('会话初始 idle', sess.status, 'idle');
  eq('任务行带会话数', c2.getTask(host.id).agent_session_count, 1);

  eq('外部 Session ID 能绑定', c2.bindExternalSession(sess.id, 'ses_test_1').external_session_id, 'ses_test_1');
  throws('绑定后不允许换成另一个外部 ID', () => c2.bindExternalSession(sess.id, 'ses_other'));

  const turn = c2.startTurn(sess.id, '第一轮');
  eq('新 Turn 是 queued', turn.status, 'queued');
  throws('同一会话不能再开第二个未完成 Turn', () => c2.startTurn(sess.id, '并发第二条'));

  c2.markTurnRunning(turn.id, { externalRef: 'msg_1', eventsFile: `sessions/${turn.id}.jsonl` });
  eq('会话变 busy', c2.getSession(sess.id).status, 'busy');
  eq('事件文件落库', c2.getTurn(turn.id).events_file, `sessions/${turn.id}.jsonl`);
  c2.finishTurn(turn.id, { status: 'completed', resultText: '收到', exitCode: 0 });
  eq('会话回 idle', c2.getSession(sess.id).status, 'idle');
  eq('结果落库', c2.getTurn(turn.id).result_text, '收到');

  const turn2 = c2.startTurn(sess.id, '第二轮');
  eq('第二轮复用同一个 Session', turn2.session_id, sess.id);
  c2.finishTurn(turn2.id, { status: 'failed', error: '模拟失败', exitCode: 1 });
  eq('失败 Turn 记录错误', c2.getTurn(turn2.id).error, '模拟失败');
  eq('失败后会话仍是 idle', c2.getSession(sess.id).status, 'idle');

  const turn3 = c2.startTurn(sess.id, '第三轮');
  c2.markTurnRunning(turn3.id, { externalRef: 'msg_3', eventsFile: `sessions/${turn3.id}.jsonl` });
  eq('恢复只收未完成 Turn', c2.recoverOpenTurns(), 1);
  eq('未完成 Turn 变 unknown', c2.getTurn(turn3.id).status, 'unknown');
  eq('会话也变 unknown', c2.getSession(sess.id).status, 'unknown');

  const evFile = path.join(tmp, 'sessions', `${turn3.id}.jsonl`);
  writeFiles(tmp, { [`sessions/${turn3.id}.jsonl`]: '{"type":"step_start"}\n' });
  c2.remove(host.id);
  ok('删任务时事件文件一起清掉', !fs.existsSync(evFile));
  eq('会话跟着任务删掉', c2.getSession(sess.id), null);
}

section('23. 删除会话 / 运行中任务保护');
{
  const host = c2.add({ title: '删除保护', project: 'Cabinet' });
  const s = c2.createSession({ taskId: host.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  throws('updateSession 相对路径被拒', () => c2.updateSession(s.id, { working_directory: '.' }), /绝对路径/);

  const turn = c2.startTurn(s.id, '运行中');
  c2.markTurnRunning(turn.id, { externalRef: 'msg_guard', eventsFile: `sessions/${turn.id}.jsonl` });
  throws('运行中任务不能删', () => c2.remove(host.id), /还有 Agent 正在执行/);
  throws('运行中会话不能删', () => c2.deleteSession(s.id), /还有一轮/);

  c2.finishTurn(turn.id, { status: 'interrupted', error: '测试' });
  const ev = path.join(tmp, 'sessions', `${turn.id}.jsonl`);
  writeFiles(tmp, { [`sessions/${turn.id}.jsonl`]: '{"keep":true}\n' });
  const del = c2.deleteSession(s.id);
  ok('删除会话清事件文件', !fs.existsSync(ev));
  eq('删除会话返回 removed', del.removed.id, s.id);
  eq('会话已不存在', c2.getSession(s.id), null);
  c2.remove(host.id);
}

section('24. 任务上下文种子（v10）');
{
  testMigration(9, () => {
    dropCols(c2, 'agent_sessions', ['context_seeded_at']);
    c2.conn().run("UPDATE meta SET value='9' WHERE key='schema_version'");
  }, (v10) => ok('agent_sessions.context_seeded_at 回来了', cols(v10, 'agent_sessions').includes('context_seeded_at')));

  const host = c2.add({ title: '上下文种子任务', project: 'Cabinet' });
  c2.patch(host.id, { payload: { text: '原始描述：把 A 改成 B' } });
  c2.setBrief(host.id, '## 目标\n把 A 改成 B\n\n## 验收\n刷新后仍是 B');
  const sess = c2.createSession({ taskId: host.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  eq('context_seeded_at 初始为空', sess.context_seeded_at, null);
  const marked = c2.markContextSeeded(sess.id);
  ok('标记后有时间戳', !!marked.context_seeded_at);
  eq('getSession 带标记', c2.getSession(sess.id).context_seeded_at, marked.context_seeded_at);
  eq('listSessions 带标记', c2.listSessions(host.id)[0].context_seeded_at, marked.context_seeded_at);
  c2.remove(host.id);
}

section('25. 需求查证（v11）');
{
  testMigration(10, () => {
    c2.conn().exec('DROP TABLE IF EXISTS verifications');
    c2.conn().run("UPDATE meta SET value='10' WHERE key='schema_version'");
  }, (v11) => {
    ok('verifications 表回来了', tables(v11).includes('verifications'));
    ok('brief_source 回来了', cols(v11, 'tasks').includes('brief_source'));
  });

  const t = c2.add({ title: '查证测试任务', project: 'Cabinet', category: '开发' });
  const first = c2.ensureVerification({ taskId: t.id, requirementHash: 'hash-a' });
  eq('新建是 pending', first.state, 'pending');
  eq('findings 有四个空数组', Object.keys(first.findings).sort(), ['facts', 'questions', 'suggestions', 'unverified']);
  const running = c2.markVerificationRunning(first.id, { model: 'fake/model', sessionId: 'ses_fake', eventsFile: 'verifications/x/events.jsonl' });
  eq('状态 running', running.state, 'running');
  ok('started_at 已填', !!running.started_at);
  const fin = c2.finishVerification(first.id, {
    state: 'done', findings: { facts: [{ claim: '有调度', path: 'src/a.py', line: 12 }], suggestions: [], questions: [], unverified: [] },
    rawText: '{"facts":[]}', model: 'fake/model', sessionId: 'ses_fake', snapshotMeta: { files: 1 }
  });
  eq('状态 done', fin.state, 'done');
  eq('事实落库', fin.findings.facts[0].path, 'src/a.py');
  eq('latest 取到同一条', c2.latestVerification(t.id, 'hash-a').id, first.id);
  eq('同版本不重复排队', c2.ensureVerification({ taskId: t.id, requirementHash: 'hash-a' }).id, first.id);
  ok('force 产生新记录', c2.ensureVerification({ taskId: t.id, requirementHash: 'hash-a', force: true }).id !== first.id);
  eq('旧记录仍可查', c2.getVerification(first.id).state, 'done');
  eq('历史列表保留两条', c2.listVerifications(t.id, 10).length, 2);
  const open = c2.ensureVerification({ taskId: t.id, requirementHash: 'hash-open' });
  c2.markVerificationRunning(open.id);
  eq('重启前是 running', c2.getVerification(open.id).state, 'running');
  ok('恢复未完成查证（含未跑的 pending）', c2.recoverOpenVerifications() >= 1);
  eq('不能留成 running', c2.getVerification(open.id).state, 'failed');
  ok('恢复原因可读', /重启/.test(c2.getVerification(open.id).error));
  c2.remove(t.id);
}

section('26. 1B-0 查证门禁（v12）');
{
  testMigration(11, () => {
    dropCols(c2, 'projects', ['verify_enabled', 'verify_model', 'verify_dirs', 'verify_authorized_at']);
    dropCols(c2, 'tasks', ['dev_ready_source', 'dev_ready_at', 'verify_blocked']);
    dropCols(c2, 'verifications', ['snapshot_hash', 'source_hash', 'authorization_hash', 'authorization', 'requested_by', 'execution', 'checks', 'user_decision', 'decision_note', 'decided_at', 'superseded_at']);
    c2.conn().run("UPDATE meta SET value='11' WHERE key='schema_version'");
  }, (v12) => {
    for (const [tbl, col] of [
      ['projects', 'verify_enabled'], ['projects', 'verify_dirs'],
      ['tasks', 'verify_blocked'], ['tasks', 'dev_ready_source'],
      ['verifications', 'snapshot_hash'], ['verifications', 'authorization_hash'], ['verifications', 'user_decision']
    ]) ok(`${tbl}.${col} 回来了`, cols(v12, tbl).includes(col));
  });

  const p = c2.addProject('授权测试项目', { dirs: [{ path: tmp }] });
  eq('新项目默认不授权查证', c2.getProject(p.id).verify_enabled, false);
  const enabled = c2.updateProject(p.id, { verify_enabled: true });
  eq('开启后授权生效', enabled.verify_enabled, true);
  eq('默认授权全部源目录', enabled.verify_dirs, [tmp]);
  ok('授权时间已记录', !!enabled.verify_authorized_at);
  const authAt = enabled.verify_authorized_at;
  eq('只改项目名不动授权时间', c2.updateProject(p.id, { name: '授权测试项目改名' }).verify_authorized_at, authAt);
  await delay(10);
  ok('改查证模型刷新授权时间', c2.updateProject(p.id, { verify_model: 'other/model' }).verify_authorized_at !== authAt);
  throws('越界目录被拒', () => c2.updateProject(p.id, { verify_dirs: [path.join(tmp, 'x')] }), /子集/);
  const revoked = c2.updateProject(p.id, { verify_enabled: false });
  eq('撤销后关闭', revoked.verify_enabled, false);
  eq('撤销清授权时间', revoked.verify_authorized_at, null);
}

section('27. 1B-1 证据与版本化共识（v13）');
{
  testMigration(12, () => {
    c2.conn().exec('DROP TABLE IF EXISTS artifacts; DROP TABLE IF EXISTS task_context;');
    c2.conn().run("UPDATE meta SET value='12' WHERE key='schema_version'");
  }, (v13) => {
    ok('artifacts 表回来了', tables(v13).includes('artifacts'));
    ok('task_context 表回来了', tables(v13).includes('task_context'));
  });

  const t = c2.add({ title: '证据测试任务', project: 'Cabinet' });
  writeFiles(tmp, { 'sessions/ev.jsonl': '{"type":"text","text":"ok"}\n' });
  const a = c2.addArtifact({ taskId: t.id, sourceKind: 'turn', sourceId: 'turn_1', kind: 'events', path: 'sessions/ev.jsonl', mediaType: 'application/x-ndjson' });
  ok('证据有 id', !!a.id);
  ok('证据 hash 是 64 位', /^[0-9a-f]{64}$/.test(a.sha256));
  ok('证据大小正确', a.bytes > 0);
  eq('证据可列回', c2.listArtifacts(t.id)[0].id, a.id);
  eq('证据路径可解析', fs.readFileSync(c2.artifactPath(a.id), 'utf8').includes('ok'), true);
  throws('证据路径越界被拒', () => c2.addArtifact({ taskId: t.id, path: '../outside.txt' }));

  const ctx1 = c2.saveTaskContext(t.id, { body: '目标 A', structured: { goals: ['A'] }, expectedVersion: 0 });
  eq('共识 v1', ctx1.version, 1);
  const conflict = throws('旧版本 CAS 冲突', () => c2.saveTaskContext(t.id, { body: '旧窗口', expectedVersion: 0 }));
  ok('冲突错误码 ECONFLICT', conflict?.code === 'ECONFLICT');
  eq('共识 v2', c2.saveTaskContext(t.id, { body: '目标 B', expectedVersion: 1 }).version, 2);
  eq('当前共识是 v2', c2.getTaskContext(t.id).body, '目标 B');
  eq('历史保留 v1', c2.listTaskContext(t.id).find((x) => x.version === 1).body, '目标 A');
}

section('28. Turn 摘要与已发送共识版本（v14）');
{
  testMigration(13, () => {
    dropCols(c2, 'agent_sessions', ['context_version']);
    dropCols(c2, 'session_turns', ['summary', 'summary_state', 'summary_error', 'summary_model', 'summary_at']);
    c2.conn().run("UPDATE meta SET value='13' WHERE key='schema_version'");
  }, (v14) => {
    ok('agent_sessions.context_version 回来了', cols(v14, 'agent_sessions').includes('context_version'));
    ok('session_turns.summary 回来了', cols(v14, 'session_turns').includes('summary'));
    ok('session_turns.summary_state 回来了', cols(v14, 'session_turns').includes('summary_state'));
  });

  const t = c2.add({ title: '摘要 schema 任务', project: 'Cabinet' });
  const sess = c2.createSession({ taskId: t.id, role: 'dev', agent: 'opencode', workingDirectory: tmp });
  const turn = c2.startTurn(sess.id, '一轮');
  const s1 = c2.setTurnSummary(turn.id, { state: 'done', summary: '摘要内容', model: 'fake' });
  eq('摘要状态落库', s1.summary_state, 'done');
  eq('摘要内容落库', s1.summary, '摘要内容');
  ok('摘要时间已填', !!s1.summary_at);
  eq('已发送共识版本落库', c2.markContextSeeded(sess.id, 3).context_version, 3);
}

section('29. 协作意图与材料预览（v15）');
{
  testMigration(14, () => {
    c2.conn().exec('DROP TABLE IF EXISTS collaboration_intents; DROP TABLE IF EXISTS material_previews;');
    c2.conn().run("UPDATE meta SET value='14' WHERE key='schema_version'");
  }, (v15) => {
    ok('collaboration_intents 表回来了', tables(v15).includes('collaboration_intents'));
    ok('material_previews 表回来了', tables(v15).includes('material_previews'));
  });

  const t = c2.add({ title: '协作 schema 任务', project: 'Cabinet' });
  const i = c2.addCollaborationIntent({ taskId: t.id, turnId: 'turn_x', protocolVersion: 1, outcome: 'request_review', summary: '请审阅', artifactRefs: ['a1'], unresolved: ['u1'], state: 'valid', errors: [] });
  eq('意图 outcome 落库', i.outcome, 'request_review');
  eq('意图引用落库', i.artifact_refs, ['a1']);
  const m = c2.saveMaterialPreview({ taskId: t.id, role: 'review', body: '材料', refs: { a: 1 }, hash: 'hash1' });
  eq('材料 role 落库', m.role, 'review');
  eq('最新材料可取', c2.latestMaterialPreview(t.id, 'review').hash, 'hash1');
}

section('30. 能力登记与角色 Prompt 版本（v16）');
{
  testMigration(15, () => {
    c2.conn().exec('DROP TABLE IF EXISTS agent_capabilities; DROP TABLE IF EXISTS role_prompts;');
    c2.conn().run("UPDATE meta SET value='15' WHERE key='schema_version'");
  }, (v16) => {
    ok('agent_capabilities 表回来了', tables(v16).includes('agent_capabilities'));
    ok('role_prompts 表回来了', tables(v16).includes('role_prompts'));
  });

  const c = c2.saveAgentCapability({ adapter: 'opencode', version: '2.4.3', available: true, capabilities: { session_resume: true, stop: true, read_only: 'tested' } });
  eq('能力登记 adapter', c.adapter, 'opencode');
  eq('能力登记可读', c.capabilities.read_only, 'tested');
  eq('最新能力是刚登记的', c2.latestAgentCapabilities().find((x) => x.adapter === 'opencode').version, '2.4.3');
  eq('默认角色 Prompt v1', c2.latestRolePrompt('dev').version, 1);
  eq('角色 Prompt 新版本 v2', c2.saveRolePrompt('dev', '开发 v2：只做已确认范围').version, 2);
  eq('旧版本仍保留', c2.listRolePrompts('dev').some((x) => x.version === 1), true);
  throws('未知角色被拒', () => c2.saveRolePrompt('admin', 'x'), /未知角色/);
}

section('31. 固定材料交接（v17）');
{
  testMigration(16, () => {
    c2.conn().exec('DROP TABLE IF EXISTS handoffs;');
    c2.conn().run("UPDATE meta SET value='16' WHERE key='schema_version'");
  }, (v17) => ok('handoffs 表回来了', tables(v17).includes('handoffs')));

  const t = c2.add({ title: '交接 schema 任务', project: 'Cabinet' });
  const payload = { taskId: t.id, role: 'review', targetSessionId: 's1', targetAgent: 'codex', materialHash: 'h1', body: '固定材料', refs: { a: 1 }, idempotencyKey: 'key1' };
  const h = c2.createHandoff(payload);
  eq('交接创建', h.status, 'created');
  eq('幂等键命中同一条', c2.createHandoff(payload).id, h.id);
  const sent = c2.updateHandoff(h.id, { status: 'delivered', receipt: '{"turn_id":"turn_1"}', deliveredAt: new Date().toISOString() });
  eq('交接送达', sent.status, 'delivered');
  ok('交接回执保留', sent.receipt.includes('turn_1'));
  eq('交接可列回', c2.listHandoffs(t.id)[0].id, h.id);
}

section('32. 交接 turn_id / H4 恢复（v18）');
{
  testMigration(17, () => {
    dropCols(c2, 'handoffs', ['turn_id']);
    c2.conn().run("UPDATE meta SET value='17' WHERE key='schema_version'");
  }, (v18) => ok('handoffs.turn_id 回来了', cols(v18, 'handoffs').includes('turn_id')));

  const t = c2.add({ title: 'H4 schema 任务', project: 'Cabinet' });
  const s = c2.createSession({ taskId: t.id, role: 'review', agent: 'codex', workingDirectory: tmp });
  const h = c2.createHandoff({ taskId: t.id, role: 'review', targetSessionId: s.id, targetAgent: 'codex', materialHash: 'h', body: '材料', refs: {}, idempotencyKey: 'h4-key', status: 'sending' });
  ok('created/sending 有 turn_id 字段', c2.getHandoff(h.id).turn_id === null);
  c2.updateHandoff(h.id, { turnId: 'turn_missing' });
  eq('恢复 1 条不确定交接', c2.recoverHandoffs(), 1);
  eq('无 Turn 的 sending 变 unknown', c2.getHandoff(h.id).status, 'unknown');
}

section('33. 决策卡（v19）');
{
  testMigration(18, () => {
    c2.conn().exec('DROP TABLE IF EXISTS decisions;');
    c2.conn().run("UPDATE meta SET value='18' WHERE key='schema_version'");
  }, (v19) => ok('decisions 表回来了', tables(v19).includes('decisions')));

  const t = c2.add({ title: '决策 schema 任务', project: 'Cabinet' });
  const d = c2.createDecision({ taskId: t.id, question: 'A 还是 B？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], targetSessionId: null });
  eq('决策初始 pending', d.status, 'pending');
  eq('选项 JSON 可读', d.options[1].label, 'B');
  eq('转暂缓', c2.transitionDecision(d.id, 'defer', '等排期').status, 'deferred');
  eq('重开', c2.transitionDecision(d.id, 'reopen').status, 'pending');
  eq('确认', c2.resolveDecision(d.id, { optionId: 'a', note: '选 A' }).selected_option_id, 'a');
}

section('34. 受控审理授权与案例（v20）');
{
  testMigration(19, () => {
    c2.conn().exec('DROP TABLE IF EXISTS review_policies; DROP TABLE IF EXISTS review_cases;');
    c2.conn().run("UPDATE meta SET value='19' WHERE key='schema_version'");
  }, (v20) => {
    ok('review_policies 表回来了', tables(v20).includes('review_policies'));
    ok('review_cases 表回来了', tables(v20).includes('review_cases'));
  });

  const t = c2.add({ title: '审理 schema 任务', project: 'Cabinet' });
  const p = c2.createReviewPolicy({ taskId: t.id, acceptance: '测试通过', autoClose: true, maxRounds: 2 });
  eq('政策版本 1', p.version, 1);
  eq('政策 auto_close', p.auto_close, true);
  const c = c2.createReviewCase({ taskId: t.id, policyId: p.id, policyVersion: p.version, status: 'waiting_decision', checks: { a: { ok: true } }, acceptance: '测试通过' });
  eq('案例状态', c.status, 'waiting_decision');
  eq('案例检查 JSON', c.checks.a.ok, true);
  eq('案例可结案', c2.updateReviewCase(c.id, { status: 'closed', decision: 'approved' }).status, 'closed');
}

section('35. 2B 接管与上报字段（v21）');
{
  testMigration(20, () => {
    dropCols(c2, 'tasks', ['runtime_state', 'runtime_note', 'runtime_updated_at']);
    dropCols(c2, 'review_cases', ['usage', 'reported', 'report_note']);
    c2.conn().run("UPDATE meta SET value='20' WHERE key='schema_version'");
  }, (v21) => {
    ok('tasks.runtime_state 回来了', cols(v21, 'tasks').includes('runtime_state'));
    ok('review_cases.usage 回来了', cols(v21, 'review_cases').includes('usage'));
    ok('review_cases.reported 回来了', cols(v21, 'review_cases').includes('reported'));
  });

  const t = c2.add({ title: '2B schema 任务', project: 'Cabinet' });
  eq('新任务 active', c2.getTask(t.id).runtime_state, 'active');
  eq('暂停', c2.setTaskRuntimeState(t.id, 'paused', '等待人工').runtime_state, 'paused');
  eq('恢复', c2.setTaskRuntimeState(t.id, 'active').runtime_state, 'active');
}

section('36. 证据结构化元数据（v22）');
{
  testMigration(21, () => {
    dropCols(c2, 'artifacts', ['meta']);
    c2.conn().run("UPDATE meta SET value='21' WHERE key='schema_version'");
  }, (v22) => ok('artifacts.meta 回来了', cols(v22, 'artifacts').includes('meta')));

  const t = c2.add({ title: 'v22 证据任务', project: 'Cabinet' });
  writeFiles(tmp, { 'artifacts/meta.log': 'test passed\n' });
  const a = c2.addArtifact({ taskId: t.id, sourceKind: 'task', kind: 'test', path: 'artifacts/meta.log', checkState: 'checked', meta: { command: 'node test.js', exitCode: 0 } });
  eq('元数据可读', a.meta.exitCode, 0);
  ok('命令可读', a.meta.command === 'node test.js');
  const t2 = c2.add({ title: 'v22 证据任务 2', project: 'Cabinet' });
  const b = c2.addArtifact({ taskId: t2.id, sourceKind: 'task', kind: 'test', path: 'artifacts/meta.log', checkState: 'checked', meta: { command: 'node test.js', exitCode: 0 } });
  ok('同名证据按任务隔离', a.id !== b.id && b.task_id === t2.id);
}

section('37. 自动送审会话字段（v23）');
{
  testMigration(22, () => {
    dropCols(c2, 'tasks', ['auto_review_session_id']);
    c2.conn().run("UPDATE meta SET value='22' WHERE key='schema_version'");
  }, (v23) => ok('tasks.auto_review_session_id 回来了', cols(v23, 'tasks').includes('auto_review_session_id')));

  const t = c2.add({ title: 'v23 自动送审任务', project: 'Cabinet' });
  eq('默认关闭自动送审', c2.getTask(t.id).auto_review_session_id, null);
  const s = c2.createSession({ taskId: t.id, role: 'review', agent: 'codex', workingDirectory: tmp });
  eq('可保存自动送审目标', c2.patch(t.id, { auto_review_session_id: s.id }).auto_review_session_id, s.id);
  eq('可关闭自动送审', c2.patch(t.id, { auto_review_session_id: null }).auto_review_session_id, null);
}

section('38. 自动接力设置与只读会话迁移（v25 → v26）');
{
  const dir = path.join(tmp, 'autopilot-migration');
  let t, s;
  testMigration(25, () => {
    const before = createCore(dir); before.init();
    t = before.add({ title: '迁移前的待澄清任务', dev_ready: false, dev_gaps: ['选择运行模式'] });
    s = before.createSession({ taskId: t.id, role: 'review', agent: 'opencode', workingDirectory: tmp });
    dropCols(before, 'tasks', ['gap_options', 'autopilot']);
    dropCols(before, 'agent_sessions', ['read_only']);
    before.conn().run("UPDATE meta SET value='25' WHERE key='schema_version'");
    before.close();
  }, (after) => {
    const restored = after.getTask(t.id);
    eq('保留旧任务的澄清问题', restored.dev_gaps, ['选择运行模式']);
    eq('旧任务没有预填选项', restored.gap_options, []);
    eq('旧任务采用自动接力默认值', restored.autopilot, null);
    eq('旧 OpenCode 会话保留原有权限类型', after.getSession(s.id).read_only, false);
    const choices = [{ gap: '选择运行模式', options: ['常规', '简化'] }];
    eq('新选项可以独立保存', after.patch(t.id, { gap_options: choices }).gap_options, choices);
    const ro = after.createSession({ taskId: t.id, role: 'review', agent: 'opencode', workingDirectory: tmp, readOnly: true });
    eq('新只读会话权限标志可读回', after.getSession(ro.id).read_only, true);
  }, { dir, checkVersionLabel: 'v25 数据升级到当前版本' });
}

section('39. 派工槽位与推理档位迁移（v26 → v27）');
{
  const dir = path.join(tmp, 'multi-agent-migration');
  let t;
  testMigration(26, () => {
    const before = createCore(dir); before.init();
    t = before.add({ title: '迁移前的会话槽位', project: 'Cabinet' });
    before.createSession({ taskId: t.id, role: 'review', agent: 'codex', workingDirectory: tmp, effort: 'high', slot: 'design_review', readOnly: true });
    dropCols(before, 'agent_sessions', ['effort', 'slot']);
    before.conn().run("UPDATE meta SET value='26' WHERE key='schema_version'");
    before.close();
  }, (after) => {
    ok('agent_sessions.effort 回来了', cols(after, 'agent_sessions').includes('effort'));
    ok('agent_sessions.slot 回来了', cols(after, 'agent_sessions').includes('slot'));
    const saved = after.createSession({ taskId: t.id, role: 'review', agent: 'codex', workingDirectory: tmp, effort: 'max', slot: 'impl_review', readOnly: true });
    eq('推理档位可读回', after.getSession(saved.id).effort, 'max');
    eq('派工槽位可读回', after.getSession(saved.id).slot, 'impl_review');
  }, { dir, checkVersionLabel: 'v26 数据升级到当前版本' });
}

section('40. 仓库级测试配置迁移（v35 → v36）');
{
  const dir = path.join(tmp, 'test-targets-migration');
  let project, task, saved;
  testMigration(35, () => {
    const before = createCore(dir); before.init();
    project = before.addProject('迁移前的单仓库命令', { dirs: [{ path: tmp, primary: true }], test_command: 'npm test', verify_enabled: true, verify_dirs: [tmp] });
    task = before.add({ title: '保留任务', project_id: project.id });
    dropCols(before, 'projects', ['test_targets']);
    before.conn().run("UPDATE meta SET value='35' WHERE key='schema_version'");
    before.close();
  }, (after) => {
    saved = after.getProject(project.id);
    eq('单仓库旧命令保持不变', saved.test_command, project.test_command);
    eq('旧项目默认无仓库映射', saved.test_targets, []);
    eq('原项目目录完全保留', saved.dirs, project.dirs);
    eq('原查证授权目录完全保留', saved.verify_dirs, project.verify_dirs);
    eq('原查证授权时间完全保留', saved.verify_authorized_at, project.verify_authorized_at);
    eq('原任务项目关联完全保留', after.getTask(task.id).project_id, project.id);
  }, { dir, checkVersionLabel: 'v35 数据升级到当前版本' });

  const reopened = createCore(dir); reopened.init();
  eq('重开数据库不改变迁移结果', reopened.getProject(project.id), saved);
  reopened.close();
}

done(() => { c2.close(); rmDir(tmp); });
