// test-parsers.mjs —— classify / chat 的解析层自测
import fs from 'node:fs';
import path from 'node:path';

import { createClassifier } from './classify.mjs';
import { createChat, FIELD_LABEL } from './chat.mjs';
import { createSuite, mkTmp, rmDir, openCore, writeFiles } from './test-helpers.mjs';

const { ok, eq, section, done } = createSuite();

function fakeBackend(...replies) {
  let i = 0;
  return {
    name: 'fake',
    calls: [],
    async chat(args) {
      this.calls.push(args);
      const r = replies[Math.min(i++, replies.length - 1)];
      if (r instanceof Error) throw r;
      return { text: r, model: 'fake/model' };
    }
  };
}

const tmp = mkTmp('ti-parsers-');
const classifyWith = async (reply, item = { title: 'x', text: 'y' }, ctx, opts = {}) => {
  const be = fakeBackend(reply);
  const res = await createClassifier({ backend: be, ...opts }).classify(item, ctx);
  return { res, be };
};

section('1. classify：正常 JSON');
{
  const { res: r } = await classifyWith(
    '{"kind":"text","priority":"p1","title":"修复登录崩溃","category":"开发","project":"诺华","reason":"影响核心流程"}',
    { title: '登录崩了', text: '线上登录一点就崩' },
    { projects: [{ name: '诺华', aliases: ['NVRP'], dirs: [] }] }
  );
  for (const [k, v] of [['priority', 'p1'], ['kind', 'text'], ['title', '修复登录崩溃'], ['category', '开发'], ['project', '诺华'], ['reason', '影响核心流程']]) {
    eq(k, r[k], v);
  }
  ok('带上 backend 名字', !!r.backend);
}

section('2. classify：模型不规矩的输出');
{
  const { res: r1 } = await classifyWith('```json\n{"kind":"link","priority":"p2","title":"看这篇文档"}\n```', { title: 't', text: 'x' });
  eq('code fence 也能解析', r1.title, '看这篇文档');
  eq('kind link', r1.kind, 'link');

  const { res: r2 } = await classifyWith('好的，我判断如下：\n{"priority":"p0","title":"磁盘满了"}\n以上。');
  eq('前后夹杂文字也能取到 JSON', r2.title, '磁盘满了');
  eq('priority p0', r2.priority, 'p0');

  const { res: r3 } = await classifyWith('{"kind":"video","priority":"p9","title":"随便","category":"未知类别"}', { title: 'x', kind: 'image', text: 'y' });
  eq('非法 priority 退回 p3', r3.priority, 'p3');
  eq('非法 kind 退回任务自己的 kind', r3.kind, 'image');

  let threw = null;
  try { await classifyWith('我无法判断这条内容。'); } catch (e) { threw = e; }
  ok('无 JSON 时抛错（不能静默吞）', threw !== null);
  ok('错误信息里带原文片段', !!threw && threw.message.includes('我无法判断'));

  eq('没 title 时用原任务标题', (await classifyWith('{"priority":"p2","reason":"这是一条关于报表优化的记录"}', { title: '优化报表', text: '报表太慢' })).res.title, '优化报表');
  eq('无信息量标题被替换', (await classifyWith('{"priority":"p2","title":"截图","reason":"一张报错截图"}', { title: '截图', text: '订单超时报错' })).res.title, '订单超时报错');
  eq('project null 保留', (await classifyWith('{"priority":"p3","title":"随便看看","project":null}')).res.project, null);
}

section('2b. classify：dev_ready / dev_gaps');
{
  const { res: r1, be } = await classifyWith(
    '{"priority":"p2","title":"优化那个页面","dev_ready":false,"dev_gaps":["慢在哪一步","目标响应时间","谁来验收"]}',
    { title: '那个页面有点慢', text: '那个页面有点慢' }
  );
  eq('dev_ready 是布尔 false', r1.dev_ready, false);
  eq('dev_gaps 逐条带出', r1.dev_gaps, ['慢在哪一步', '目标响应时间', '谁来验收']);
  ok('system prompt 里写了 dev_ready', be.calls[0].system.includes('dev_ready'));
  ok('system prompt 里写了「宁可判 false」', be.calls[0].system.includes('宁可判 false'));

  const { res: r2 } = await classifyWith('{"priority":"p2","title":"挪筛选条","dev_ready":true,"dev_gaps":[]}', { title: '把筛选条挪到标题行右侧', text: '把筛选条挪到标题行右侧' });
  eq('dev_ready 是布尔 true', r2.dev_ready, true);
  eq('信息足够时 gaps 为空', r2.dev_gaps, []);

  for (const raw of ['"true"', '1', '"是"', 'null']) {
    const { res } = await classifyWith(`{"priority":"p2","title":"t","dev_ready":${raw}}`);
    eq(`dev_ready=${raw} → undefined`, res.dev_ready, undefined);
  }

  eq('空格被裁掉、空串被滤、最多 3 条', (await classifyWith('{"priority":"p2","title":"t","dev_ready":false,"dev_gaps":["  a  ","","b","c","d"]}')).res.dev_gaps, ['a', 'b', 'c']);
  eq('gaps 不是数组时给空数组', (await classifyWith('{"priority":"p2","title":"t","dev_ready":false,"dev_gaps":"缺对象"}')).res.dev_gaps, []);

  const { res: r3 } = await classifyWith('{"priority":"p2","title":"t"}');
  eq('没给 dev_ready 时是 undefined', r3.dev_ready, undefined);
  eq('没给 dev_gaps 时是空数组', r3.dev_gaps, []);
}

section('3. classify：prompt 拼装');
{
  const { be } = await classifyWith(
    '{"priority":"p3","title":"t"}',
    { title: '标题甲', text: '原文乙', urls: ['https://example.com'], images: [], files: [] },
    { projects: [{ name: '诺华', aliases: ['NVRP', 'novartis'], dirs: [{ path: 'D:\\code\\novartis', note: '主后端' }] }] }
  );
  const sent = be.calls[0].text;
  for (const [label, needle] of [
    ['prompt 带原文', '原文乙'], ['prompt 带链接', 'https://example.com'],
    ['prompt 带项目名', '诺华'], ['prompt 带目录名', 'novartis']
  ]) ok(label, sent.includes(needle));
  ok('prompt 带别名', sent.includes('NVRP') && sent.includes('novartis'));
  ok('system prompt 非空', !!be.calls[0].system && be.calls[0].system.length > 100);

  writeFiles(tmp, { 'notes.md': '# 会议记录\n讨论报表导出性能', 'blob.bin': Buffer.from([0, 1, 2, 3, 255]) });
  const { be: beMd } = await classifyWith('{"priority":"p2","title":"t"}', { title: 'x', files: [path.join(tmp, 'notes.md')] }, undefined, { filesDir: tmp });
  ok('附件文件名进 prompt', beMd.calls[0].text.includes('notes.md'));
  ok('附件文本片段进 prompt', beMd.calls[0].text.includes('讨论报表导出性能'));

  const { be: beBin } = await classifyWith('{"priority":"p2","title":"t"}', { title: 'x', files: [path.join(tmp, 'blob.bin')] }, undefined, { filesDir: tmp });
  ok('非文本附件不塞内容', !beBin.calls[0].text.includes('内容片段'));
}

section('4. chat：patch 白名单');
const task = {
  id: 't_1', title: '优化报表', status: 'todo', priority: 'p2',
  project: '诺华', category: '开发', note: '', payload: { text: '报表太慢' }
};
const chatWith = async (reply, overrides = {}, opts = {}) => {
  const be = fakeBackend(reply);
  const res = await createChat({ backend: be, ...opts }).reply({ task, thread: [], userText: 'x', projects: [], ...overrides });
  return { res, be };
};

{
  const { res: r1 } = await chatWith('{"reply":"改成 P1 了","patch":{"priority":"p1"}}', { userText: '改成 P1' });
  eq('reply', r1.reply, '改成 P1 了');
  eq('patch', r1.patch, { priority: 'p1' });

  const { res: r2 } = await chatWith('{"reply":"好","patch":{"priority":"p0","id":"hacked","claimed_by":"evil","created_at":"2000-01-01"}}', { userText: '改一下' });
  eq('只保留白名单字段', Object.keys(r2.patch), ['priority']);
  for (const field of ['id', 'claimed_by', 'created_at']) ok(`${field} 没被改`, !(field in r2.patch));

  for (const [label, raw] of [
    ['空对象', '{"reply":"知道了","patch":{}}'],
    ['null', '{"reply":"知道了","patch":null}'],
    ['字符串', '{"reply":"知道了","patch":"p1"}'],
    ['数组', '{"reply":"知道了","patch":["p1"]}']
  ]) eq(label + ' → patch 为空', (await chatWith(raw, { userText: '嗯' })).res.patch, {});

  const { res: r3 } = await chatWith('{"reply":"好","patch":{"note":"   ","title":null,"priority":"p2"}}');
  eq('空白值和 null 被过滤', Object.keys(r3.patch), ['priority']);
}

section('5. chat：不返回 JSON 的兜底');
{
  const { res: r1 } = await chatWith('我觉得应该先看日志，再定位是查询慢还是渲染慢。', { userText: '你觉得该怎么修' });
  ok('原文当回复', r1.reply.includes('先看日志'));
  eq('patch 为空', r1.patch, {});

  const { res: r2 } = await chatWith('{"patch":{"priority":"p1"}}');
  ok('reply 缺失给默认值', r2.reply.length > 0);
  eq('patch 仍然生效', r2.patch, { priority: 'p1' });

  const { res: r3 } = await chatWith('{"reply":"' + '啊'.repeat(3000) + '","patch":{}}');
  ok('超长 reply 被截断', r3.reply.length <= 800, '实际 ' + r3.reply.length);
}

section('6. chat：prompt 拼装');
{
  const { be } = await chatWith('{"reply":"好","patch":{}}', {
    task: { ...task, note: '客户催过两次' },
    thread: [{ role: 'user', text: '这个是诺华的问题' }, { role: 'assistant', text: '好的，我改成诺华' }],
    userText: '顺便把优先级提到 P1',
    projects: [{ name: '诺华' }, { name: '欧加隆' }]
  });
  const sent = be.calls[0].text;
  for (const [label, cond] of [
    ['带任务标题', sent.includes('优化报表')],
    ['带状态和优先级', sent.includes('todo') && sent.includes('p2')],
    ['带备注', sent.includes('客户催过两次')],
    ['带历史对话', sent.includes('这个是诺华的问题')],
    ['带用户刚说的话', sent.includes('顺便把优先级提到 P1')],
    ['带可选项目', sent.includes('诺华') && sent.includes('欧加隆')],
    ['带原文', sent.includes('报表太慢')]
  ]) ok(label, cond);

  const thread = Array.from({ length: 30 }, (_, i) => ({ role: 'user', text: '第' + i + '句' }));
  const { be: beLong } = await chatWith('{"reply":"好","patch":{}}', { thread });
  ok('最早的对话被截掉', !beLong.calls[0].text.includes('第0句') && !beLong.calls[0].text.includes('第1句'));
  ok('最近的对话还在', beLong.calls[0].text.includes('第29句'));
}

section('6b. chat：图片和文件（UI-3）');
{
  writeFiles(tmp, { 'shot.png': Buffer.from('png'), 'chat-notes.md': '# 标题\n这一段是文件内容', 'shot2.png': Buffer.from('png') });
  const { be: beImg } = await chatWith('{"reply":"看到了","patch":{}}', { userText: '看这张图', images: ['shot.png'] }, { imagesDir: tmp });
  eq('图片传给了 backend.chat', beImg.calls[0].images, [path.join(tmp, 'shot.png')]);
  ok('用户的话也在 prompt 里', beImg.calls[0].text.includes('看这张图'));

  const { be: beFile } = await chatWith('{"reply":"好的","patch":{}}', { userText: '', files: ['chat-notes.md'] }, { filesDir: tmp });
  const sent = beFile.calls[0].text;
  ok('文件名进 prompt', sent.includes('chat-notes.md'));
  ok('文件文本片段进 prompt', sent.includes('这一段是文件内容'));
  ok('没有文字时有占位说明', sent.includes('只有附件'));
  eq('没有图片时 images 是空数组', beFile.calls[0].images, []);

  const errBe = { name: 'codex', async chat() { throw new Error('codex 通道不支持图片，请用 magpie'); } };
  let threw = null;
  try { await createChat({ backend: errBe, imagesDir: tmp }).reply({ task, thread: [], userText: '看图', images: ['shot2.png'], projects: [] }); }
  catch (e) { threw = e; }
  ok('不支持图片的通道错误原样抛出', threw !== null && /不支持图片/.test(threw.message));
}

section('7. FIELD_LABEL 与 core 实际能改的字段一致');
{
  const { core, cleanup } = openCore('ti-fields-');
  const samples = { title: '新标题', priority: 'p1', category: '开发', project: '默认', status: 'done', note: '新备注' };
  const chatFields = Object.keys(FIELD_LABEL);
  eq('FIELD_LABEL 覆盖了 samples 里的所有字段', chatFields.filter((f) => !(f in samples)), []);

  const missing = [];
  for (const f of chatFields) {
    const t = core.add({ title: 'scratch' });
    try {
      const after = core.patch(t.id, { [f]: samples[f] });
      if (String(after[f]) !== String(samples[f])) missing.push(f + '(值没变)');
    } catch (e) { missing.push(`${f}(${e.message})`); }
  }
  eq('每个字段都能真的写进去', missing, []);

  const st = core.add({ title: '状态测试' });
  core.patch(st.id, { status: 'doing' });
  ok('doing 会写 doing_at', !!core.getTask(st.id).doing_at);
  core.patch(st.id, { status: 'done' });
  ok('done 会写 done_at', !!core.getTask(st.id).done_at);
  core.patch(st.id, { status: 'todo' });
  ok('退回 todo 会清掉两个时间戳', !core.getTask(st.id).doing_at && !core.getTask(st.id).done_at);
  cleanup();
}

const serverSrc = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');

section('8. 分类队列（P2-5）');
for (const [label, cond] of [
  ['没有 setInterval 轮询空位', !/setInterval\(\(\) => \{\s*if \(running < MAX\)/.test(serverSrc)],
  ['有显式等待队列', serverSrc.includes('const waiting = []')],
  ['有 pump()', serverSrc.includes('function pump()')],
  ['暴露排队水位给 /api/backend', serverSrc.includes('queue: { running: queue.runningCount, waiting: queue.pendingCount() }')]
]) ok(label, cond);

section('9. 任务路由（P2-4）');
for (const [label, cond] of [
  ['PATCH 会剥掉 classify_state', /for \(const k of \['classify_state', 'classify_reason', 'classify_model'\]\) delete body\[k\]/.test(serverSrc)],
  ['路由正则认 reclassify', serverSrc.includes('(?:move|reclassify)')],
  ['/move 只在 POST 时生效', /if \(action === '\/move'\) \{[\s\S]{0,80}req\.method !== 'POST'/.test(serverSrc)],
  ['/reclassify 防止重复排队', /already running/.test(serverSrc)]
]) ok(label, cond);

done(() => rmDir(tmp));
