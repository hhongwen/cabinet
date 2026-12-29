import { createBackend } from './backend.mjs';
import { attachmentName, resolveAttachment, describeAttachments } from './attachment-paths.mjs';

const SYSTEM = `你在帮用户维护一条任务。用户会在下面这条任务的对话里说话，
你要做两件事：

1. 回一句话（简短，说人话，不要客套）
2. 如果用户的话意味着要改任务，给出要改的字段

可改字段：
- title     任务标题（动词开头，20 字内）
- priority  p0 阻塞 / p1 紧急 / p2 常规 / p3 低 / p4 待定
- category  工作、学习、生活、开发、运维、沟通、研究、杂事
- project   项目名（必须是给定清单里的名字，或用户明确要求新建）
- status    todo / doing / done
- note      短备注

除了改字段，你还要维护「待澄清缺口」（dev_gaps）：
- 输入里会给出当前缺口和查证仍未决的问题；用户补充后，把已经澄清的去掉
- 只剩真正还需要用户拍板的点；都清楚了就给空数组
- 不要把「按建议推进」这种能被合理默认的事项留着

判断规则：
- 用户说「改成 P1」「这个不急」→ 改 priority
- 用户说「这不是诺华的，是欧加隆的」→ 改 project
- 用户说「做完了」→ status 改 done
- 用户只是在问问题、讨论方案 → patch 为空，只回话
- 用户说的信息适合补充进去 → 写进 note
- 不要为了改而改。用户没提的就别动

如果用户给了新信息能推断出更准确的标题，可以顺手改 title。
如果用户在讨论具体做法、问技术问题，就正常讨论，不要硬塞 patch。

输出 JSON：
{"reply": "一句话回复", "patch": {"priority": "p1"}, "dev_gaps": ["还缺的点"], "clarify_points": ["需要用户确认的要点"] }

dev_gaps / clarify_points 没有就都给 []。不要输出任何别的文字、不要 markdown 代码块。`;

export const FIELD_LABEL = {
  title: '标题', priority: '优先级', category: '类别',
  project: '项目', status: '状态', note: '备注'
};

function jsonBlock(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

export function createChat(opts = {}) {
  const backend = opts.backend || createBackend(opts);
  const imagesDir = opts.imagesDir || '';
  const filesDir = opts.filesDir || '';

  async function reply({ task, thread, userText, projects, images = [], files = [], verification = null }) {
    const lines = [
      `当前任务：\n- 标题：${task.title}\n- 状态：${task.status}\n- 优先级：${task.priority}\n- 项目：${task.project || '默认'}\n- 类别：${task.category || '未分类'}`
    ];
    if (task.payload?.text && task.payload.text !== task.title) lines.push('原文：\n' + String(task.payload.text).slice(0, 1500));
    if (task.note) lines.push('备注：' + task.note);

    const gaps = Array.isArray(task.dev_gaps) ? task.dev_gaps.filter(Boolean) : [];
    if (gaps.length) lines.push('当前待澄清缺口：\n' + gaps.map((g) => '- ' + g).join('\n'));
    const questions = (verification?.findings?.questions || []).map((q) => q.question).filter(Boolean);
    if (questions.length) lines.push('仓库查证仍需用户确认：\n' + questions.map((q) => '- ' + q).join('\n'));
    if (projects?.length) lines.push('可选项目：' + projects.map((p) => p.name).join('、'));

    const recent = (thread || []).slice(-10);
    if (recent.length) {
      lines.push('对话记录：\n' + recent.map((m) => `${m.role === 'user' ? '用户' : '你'}：${String(m.text || '').slice(0, 400)}`).join('\n'));
    }

    lines.push('用户刚说：' + (userText || '（没有文字，只有附件）'));
    if (files.length) lines.push('用户这次附带的文件：\n' + describeAttachments(files, filesDir));

    const imgPaths = [];
    for (const img of images.filter(Boolean).slice(0, 3)) {
      const local = resolveAttachment(img, imagesDir);
      if (local) imgPaths.push(local);
      else lines.push(`（一张图找不到：${attachmentName(img)}）`);
    }

    const r = await backend.chat({ system: SYSTEM, text: lines.join('\n\n'), images: imgPaths });
    const parsed = jsonBlock(r.text);
    if (!parsed) {
      return { reply: String(r.text || '').trim().slice(0, 600), patch: {}, gaps: null, clarify: [], model: r.model };
    }

    const patch = {};
    const raw = parsed.patch && typeof parsed.patch === 'object' ? parsed.patch : {};
    for (const k of Object.keys(FIELD_LABEL)) {
      if (raw[k] != null && String(raw[k]).trim() !== '') patch[k] = String(raw[k]).trim();
    }
    const cleanList = (v) => (Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20) : null);

    return {
      reply: String(parsed.reply || '').trim().slice(0, 800) || '好',
      patch,
      gaps: cleanList(parsed.dev_gaps),
      clarify: cleanList(parsed.clarify_points) || [],
      model: r.model
    };
  }

  return { reply };
}
