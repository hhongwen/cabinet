// CAB-EXP-008：Autopilot 异常三分类与有限技术重试工具。
// 原则：只有明确属于瞬时技术性故障（超时/断连/限流/5xx）才允许自动重试；
// 认证、配置、保护分支、归属冲突、业务取舍、未知状态一律归为 human，绝不盲目重试。

export const DEFAULT_REWORK_ROUNDS = 2;
export const DEFAULT_TECH_RETRIES = 2;

export const FAILURE_CATEGORY_LABEL = {
  technical: '技术性异常',
  verifiable: '可验证开发问题',
  human: '需人工决策'
};

const HUMAN_OVERRIDE_RE = new RegExp([
  'abort', 'cancel', '已停止', '已取消', '已关闭自动接力', '不能继续执行',
  '\\b401\\b', '\\b403\\b', 'unauthorized', 'forbidden', 'invalid api key', 'api key',
  'variant unavailable', 'model not found', '未配置', '未启用', '请先',
  '保护分支', '受保护', '归属', '待拍板', '待决定', '未处理',
  '共识已变化', '需求.*已变化', '工作区已变化', '验收依据已变化', '方案原文',
  '时间预算', '自审', '回执无法解析', 'parse_failed', 'unknown', '待核对该会话'
].join('|'), 'i');

const TECHNICAL_RE = new RegExp([
  'timeout', 'timed\\s*out', 'etimedout', 'deadline\\s*exceeded', '超时',
  'econnreset', 'econnrefused', 'enotfound', 'epipe', 'eai_again',
  'socket\\s*hang\\s*up', 'fetch\\s*failed', 'network\\s*error', 'stream\\s*interrupted',
  'connection\\s*(?:reset|closed|refused|dropped)', '连接中断', '网络错误', '服务中断', '临时失败',
  '\\b429\\b', '\\b502\\b', '\\b503\\b', '\\b504\\b',
  'rate\\s*limit', 'too\\s*many\\s*requests', 'overloaded',
  'service\\s*unavailable', 'temporarily\\s*unavailable', 'bad\\s*gateway', 'gateway\\s*timeout',
  '限流', '过载', '服务暂不可用'
].join('|'), 'i');

const VERIFIABLE_RE = /测试失败|测试未通过|必改项|changes_requested|test_failed/i;

export function classifyAutopilotFailure(errOrText) {
  if (errOrText && typeof errOrText === 'object' && errOrText.name === 'AbortError') {
    return 'human';
  }
  const text = typeof errOrText === 'string'
    ? errOrText
    : String(errOrText?.message || errOrText || '');
  if (!text.trim()) return 'human';
  if (HUMAN_OVERRIDE_RE.test(text)) return 'human';
  if (TECHNICAL_RE.test(text)) return 'technical';
  if (VERIFIABLE_RE.test(text)) return 'verifiable';
  return 'human';
}

export function waitWithSignal(ms, signal) {
  const delay = Number(ms);
  if (!Number.isFinite(delay) || delay <= 0) {
    signal?.throwIfAborted?.();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
