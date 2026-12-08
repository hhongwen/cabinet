// test-chat.mjs —— 快捷澄清：注入缺口 / 查证问题，并回写剩余缺口
import { createChat } from './chat.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b),
  JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));

async function run() {
  let seen = null;
  const backend = {
    async chat(args) {
      seen = args;
      return {
        model: 'fake',
        text: JSON.stringify({
          reply: '好，按你说的来',
          patch: { priority: 'p1' },
          dev_gaps: ['还差上线时间'],
          clarify_points: ['需要确认发布窗口']
        })
      };
    }
  };
  const chat = createChat({ backend });
  const task = {
    id: 't1', title: '导出慢', status: 'todo', priority: 'p2',
    project: '默认', category: '开发',
    payload: { text: '导出太慢了' },
    dev_gaps: ['目标数据库是哪个？', '要优化到几秒？']
  };
  const verification = {
    findings: {
      facts: [{ claim: '导出走全表扫描', path: 'src/export.js', line: 42 }],
      questions: [{ question: '线上还是测试环境？' }]
    }
  };

  const r = await chat.reply({
    task, thread: [], userText: '线上，目标是 10 秒内', projects: [],
    verification
  });

  ok('提示词带当前缺口', seen.text.includes('目标数据库是哪个？'));
  ok('提示词带查证未决问题', seen.text.includes('线上还是测试环境？'));
  ok('提示词带用户这轮补充', seen.text.includes('目标是 10 秒内'));
  eq('改字段照常应用', r.patch, { priority: 'p1' });
  eq('返回剩余缺口', r.gaps, ['还差上线时间']);
  eq('返回澄清要点', r.clarify, ['需要确认发布窗口']);
  ok('回复可用', r.reply === '好，按你说的来');

  // 模型没给 JSON 时不能把缺口当成「已清空」
  const bad = createChat({ backend: { async chat() { return { text: '我不确定', model: 'fake' }; } } });
  const r2 = await bad.reply({ task, thread: [], userText: '随便', projects: [] });
  eq('没有 JSON 时 gaps=null', r2.gaps, null);
  eq('没有 JSON 时不误报澄清', r2.clarify, []);

  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
}

run();
