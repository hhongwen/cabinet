// 启动一个隔离的 Cabinet Runtime 给 Playwright 用：
// 临时数据目录 + 关闭自动分类 + 假 Agent（确定性、不花钱、可中止）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const data = path.join(os.tmpdir(), 'cabinet-e2e');
fs.rmSync(data, { recursive: true, force: true });
fs.mkdirSync(data, { recursive: true });
fs.writeFileSync(path.join(data, 'settings.json'),
  JSON.stringify({ backend: 'auto', model: '', classify: false }) + '\n');
process.env.TASK_INBOX_DATA = data;

// 假 Adapter：普通消息 250ms 返回，带 slow 的消息 5 秒，可被中止。
const fake = {
  kind: 'opencode',
  async available() { return true; },
  async ensureSession({ session }) {
    return {
      externalSessionId: session.external_session_id || 'ses_e2e_1',
      created: !session.external_session_id
    };
  },
  runTurn({ text, onEvent, signal, session }) {
    const flow = session.role === 'dev' && path.basename(session.working_directory).startsWith('cabinet-e2e-flow-');
    const delay = /slow/.test(text) ? 5000 : flow ? 1400 : 250;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        onEvent({ type: 'step_start', part: {} });
        if(session.role==='dev'&&path.basename(session.working_directory).startsWith('cabinet-e2e-auto-multi-')){
          const rework=text.includes('修复已确认的交付问题');
          for(const name of (rework?['backend']:['backend','web'])){
            const cwd=path.join(session.working_directory,name);
            const filePath=path.join(cwd,rework?'fix.txt':'source.txt');
            fs.writeFileSync(filePath,rework?'fix':'updated');
            onEvent({type:'tool_use',part:{tool:'write',state:{status:'completed',input:{filePath}}}});
            if(name==='backend'){
              execFileSync('git',['-C',cwd,'add',path.basename(filePath)]);
              execFileSync('git',['-C',cwd,'-c','user.name=Test','-c','user.email=e2e@example.invalid','commit','-qm','agent change']);
            }
          }
        }
        if(session.role==='dev'&&path.basename(session.working_directory).startsWith('cabinet-recovered-e2e-')&&text.includes('修复已确认的交付问题')){
          const cwd=path.join(session.working_directory,'backend');
          fs.writeFileSync(path.join(cwd,'fix.txt'),'fix via shell');
          fs.writeFileSync(path.join(cwd,'notes-unrelated.txt'),'mixed dirty note');
          execFileSync('git',['-C',cwd,'add','fix.txt']);
          execFileSync('git',['-C',cwd,'-c','user.name=Test','-c','user.email=e2e@example.invalid','commit','-qm','shell fix']);
          onEvent({type:'tool_use',part:{tool:'shell',state:{status:'completed',input:{command:'fixture shell write then commit'}}}});
        }
        if (flow && !text.includes('无工作区变更')) {
          const filePath = path.join(session.working_directory, 'autopilot.txt');
          fs.appendFileSync(filePath, text.includes('修复已确认的交付问题') ? 'fixed\n' : 'developed\n');
          if (!text.includes('无归属记录')) {
            onEvent({ type: 'tool_use', part: { tool: 'edit', state: { status: 'completed', input: { filePath } } } });
          }
        }
        onEvent({ type: 'text', text: '假回复：' + text, part: {} });
        onEvent({ type: 'step_finish', part: { reason: 'stop' } });
        resolve({ usage: text.includes('CAB-EXP-002') ? {
          input_tokens: 345, output_tokens: 56, reasoning_tokens: 12,
          cache_read_tokens: 120, cache_write_tokens: 4, total_tokens: 413, cost: null
        } : null, externalRef: 'msg_e2e_1', resultText: '假回复：' + text, exitCode: 0, finalReason: 'stop' });
      }, delay);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('已中止'), { aborted: true }));
      }, { once: true });
    });
  },
  async exportSession() {
    return { outcome: 'succeeded', status: 'idle', lastText: '', messageCount: 0, messages: [] };
  }
};

const fakeCodex = {
  kind: 'codex',
  async available() { return true; },
  async ensureSession({ session }) {
    return { externalSessionId: session.external_session_id || 'thread_e2e_1', created: !session.external_session_id };
  },
  async runTurn({ onEvent, text, session }) {
    let resultText = '审阅完成';
    if (path.basename(session.working_directory).startsWith('cabinet-e2e-flow-')) {
      if (!session.read_only) throw new Error('自动审阅缺少只读约束');
      const contents = fs.readFileSync(path.join(session.working_directory, 'autopilot.txt'), 'utf8');
      resultText = JSON.stringify(text.includes('要求退回') && !contents.includes('fixed')
        ? { verdict: 'changes_requested', items: [{ severity: 'medium', file: 'autopilot.txt', summary: '请处理边界情况' }] }
        : { verdict: 'pass', items: [] });
    }
    if (text.includes('## 补录交付（必须覆盖全部仓库及跨仓库协作）')) {
      if (!session.read_only) throw new Error('补录审阅缺少只读约束');
      const summary = ['repo-1','repo-2'].map(name=>{
        const cwd=path.join(session.working_directory,name);
        if (fs.readFileSync(path.join(cwd,'source.txt'),'utf8')!=='updated') throw new Error('提交快照内容不一致');
        return name+':'+execFileSync('git',['-C',cwd,'rev-parse','HEAD'],{encoding:'utf8'}).trim()+' 核对通过';
      }).join('；');
      const auto=text.includes('自动双仓界面验收');
      const environment=text.includes('真实环境界面验收');
      const reject=environment?!text.includes('用户提供的真实环境验收证据'):auto?!fs.existsSync(path.join(session.working_directory,'repo-1','fix.txt')):text.includes('补录返工测试')&&!fs.existsSync(path.join(session.working_directory,'repo-1','fix.txt'));
      const missingConfig=environment && !text.includes('npm test --silent');
      resultText=JSON.stringify({verdict:reject?'changes_requested':'pass',items:reject?[...(missingConfig?[{severity:'blocker',file:'repo-1',summary:'[配置] 请补齐测试命令'}]:[]),{severity:'blocker',file:'repo-1/source.txt',summary:environment?'[环境] 需真实验证':(auto?'[代码] ':'')+'修复测试边界'}]:[],summary});
    }
    if (session.slot === 'design_review' && text.includes('五项汇总口径')) {
      const decided = text.includes('## 方案审阅决定');
      resultText = JSON.stringify({verdict:decided ? 'pass' : 'changes_requested', summary:'核对口径',
        must_fix:[], optional:[], need_decision:decided ? [] : ['草稿','作废','代收','实物','跨类型'].map(
          question => ({question, options:['计入','排除'], impact:'影响统计范围'}))});
    }
    onEvent({ type: 'thread.started', thread_id: 'thread_e2e_1' });
    onEvent({ type: 'item.completed', item: { type: 'agent_message', text: resultText } });
    onEvent({ type: 'turn.completed' });
    return { externalRef: 'thread_e2e_1', resultText, exitCode: 0, finalReason: 'completed' };
  },
  async exportSession() { throw new Error('no export'); }
};

const _classifyMod = { createClassifier: () => ({
  async classify({ text, title }) {
    const flow = text.startsWith('交付自测');
    return { title, category: '开发', priority: 'p2', kind: 'text', dev_ready: !flow,
      ...(flow ? { dev_gaps: ['使用哪种模式？'], gap_options: [{ gap: '使用哪种模式？', options: ['常规模式', '简化模式'] }] } : {}) };
  }
}) };

const { openRuntime } = await import('../../task-inbox/runtime.mjs');
await openRuntime({ port: 46300, startOptions: { ports: [46300], adapters: [fake, fakeCodex], _classifyMod, summarize: false }, log: () => {} });
