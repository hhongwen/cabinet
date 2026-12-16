// server.mjs —— 独立跑的 HTTP 服务
//
// 这就是主程序：`node server.mjs` 起来之后，浏览器打开 http://127.0.0.1:46001/
// 就能用。不依赖任何外部应用，也不再有「宿主进程」这一层 ——
// 早先它同时被当成 Alma 插件的内嵌服务，插件一开就抢走端口，
// 于是「改了代码要重启宿主」变成常态。现在没有宿主了。
//
// 端口被占时不报错，直接退出（说明已经有一个在跑了）。

import { collaborationReport } from './collaboration-report.mjs';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

// 把入口带上的 ?t= 继续往下传给子模块，否则 static import 会被 ESM 缓存住，
// 改了 core/classify 也不生效（踩过的坑）。
const RELOAD_TAG = new URL(import.meta.url).search || '';
const loadLocal = (rel) => import(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), rel)).href + RELOAD_TAG);

const { createCore, AGENT_ROLES, FEISHU_DM_DEFAULT, publicFeishuSettings } = await loadLocal('core.mjs');
const { createAgentRunner } = await loadLocal('agent.mjs');
const { createClassifier } = await loadLocal('classify.mjs');
const { listRoots, listDir } = await loadLocal('browse.mjs');
const { createChat } = await loadLocal('chat.mjs');
const { createBriefWriter } = await loadLocal('brief.mjs');
const {
  createVerificationQueue, shouldVerify, requirementHash, authorizationSnapshot
} = await loadLocal('verification.mjs');
const { sourceVersionHash } = await loadLocal('readonly-workspace.mjs');
const { createTurnSummarizer } = await loadLocal('summary.mjs');
const { listModels } = await loadLocal('models.mjs');
const { runProjectTest } = await loadLocal('project-tests.mjs');
const { createAutopilot } = await loadLocal('autopilot.mjs');
const { createFeishuBridge } = await loadLocal('feishu-bridge.mjs');
const { startReview, decideReview, reviewReadiness, setReviewAcceptance } = await loadLocal('review.mjs');
const {
  parseCollaborationProtocol, buildMaterialPreview, buildCollaborationTimeline,
  buildDecisionMaterial, buildDecisionInbox
} = await loadLocal('collaboration.mjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* 数据目录。以前挂在 ~/.config/alma/ 下面 —— 那只是因为它当初是个插件，
   借了宿主的目录。现在它自己的东西放自己的地方。
   TASK_INBOX_DATA 环境变量可以整个覆盖（换机器 / 放到同步盘都用它）。 */
export const DEFAULT_DATA_DIR = path.join(os.homedir(), '.config', 'cabinet');
export const DEFAULT_PORT = 46001;
export const FALLBACK_PORTS = [46002, 46003, 46004, 46005];

// ---------- 运行时身份 ----------
//
// 为什么要这个：改完代码忘了重启，是最容易踩的坑。表现是「代码明明改了却没生效」，
// 而且没有任何提示 —— 排查方向会被带到完全错的地方（实测踩过一次：
// 中文分片修复写好了，线上跑的还是旧进程，是测数据损坏才发现的）。
//
// 做法：进程启动时记一份「磁盘上这几个文件长什么样」，请求时再算一遍。
// 两份不一样 = 磁盘代码比正在跑的进程新 = 需要重启。
// 只 stat 不读内容，4 个文件的成本可以忽略。

const WATCH_FILES = [
  'core.mjs', 'core-feishu.mjs', 'core-sessions.mjs', 'core-decisions.mjs',
  'plan-rules.mjs', 'plan-material.mjs', 'collaboration-report.mjs',
  'storage.mjs', 'server.mjs', 'board.html', 'classify.mjs', 'chat.mjs', 'brief.mjs', 'backend.mjs',
  'feishu-bridge.mjs', 'feishu-transport.mjs',
  'verification.mjs', 'readonly-analysis.mjs', 'readonly-workspace.mjs', 'opencode-agent.mjs',
  'agent.mjs', 'workspace-version.mjs', 'project-tests.mjs', 'review.mjs', 'backup.mjs',
  'models.mjs', 'autopilot.mjs'
];

function codeFingerprint() {
  const parts = [];
  for (const rel of WATCH_FILES) {
    try {
      const st = fs.statSync(path.join(HERE, rel));
      // 只要 100ms 精度就够：同一秒内改两次本来就分不出来，而这里只需要判断「变没变」
      parts.push(rel + ':' + st.size + ':' + Math.floor(st.mtimeMs / 100));
    } catch {
      parts.push(rel + ':-');
    }
  }
  return parts.join('|');
}

function readVersion() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
    return String(m.version || '0');
  } catch { return '0'; }
}

const BOOTED_AT = new Date().toISOString();
const BOOT_FINGERPRINT = codeFingerprint();
const VERSION = readVersion();

/** /api/ping 和 /api/state 都会带上它，前端据此提示「需要重启」 */
export function buildInfo() {
  const now = codeFingerprint();
  return {
    version: VERSION,
    pid: process.pid,
    started_at: BOOTED_AT,
    // true = 磁盘上的代码比这个进程新，得重启才生效
    stale: now !== BOOT_FINGERPRINT,
    node: process.version
  };
}

function json(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(obj));
}

// 开放列表的显式全量分页：首请求不带参数返回首页 + 全量指纹，
// 后续带 offset&snapshot 逐页取。指纹变化说明数据已变，返回 409 让前端从头重试。
const OPEN_LIST_PAGE_SIZE = 200;

function openListPage(res, key, items, url) {
  const snapshot = crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex');
  const rawOffset = url.searchParams.get('offset');
  const rawSnapshot = url.searchParams.get('snapshot');
  let offset = 0;
  if (rawOffset !== null && rawOffset !== '') {
    offset = Number(rawOffset);
    if (!Number.isInteger(offset) || offset < 0) {
      return json(res, 400, { error: 'offset 必须是非负整数' });
    }
  }
  if (rawSnapshot && rawSnapshot !== snapshot) {
    return json(res, 409, { error: '数据已变化，请从头重新加载', snapshot });
  }
  if (offset > 0 && !rawSnapshot) {
    return json(res, 409, { error: '分页需要 snapshot，请从头重新加载', snapshot });
  }
  const nextOffset = offset + OPEN_LIST_PAGE_SIZE < items.length ? offset + OPEN_LIST_PAGE_SIZE : null;
  return json(res, 200, {
    [key]: items.slice(offset, offset + OPEN_LIST_PAGE_SIZE),
    total: items.length,
    nextOffset,
    snapshot
  });
}

// ---------- 单实例锁 ----------
//
// 端口只是「第一个进程占了 46001」的信号；第二份代码在 46002 起来时，
// 两个实例共享同一个 tasks.db，一个实例的启动恢复会把另一个正在跑的
// Turn 标成 unknown，随后同一个外部 Session 就可能被两条 Turn 同时用。
// 锁按数据目录而不是端口：不同数据目录可以并行，同一目录只允许一个服务。

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM 说明进程还在，只是没权限发信号；ESRCH 才是真没了
    return e && e.code === 'EPERM';
  }
}

export function acquireDataLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'server.lock');
  const id = crypto.randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    id,
    started_at: new Date().toISOString()
  }) + '\n';

  // 先检查再写会有窗口：两个进程可能同时看到「没有锁」然后都写。
  // 直接 write(..., {flag:'wx'}) 虽然能原子地「创建」，但文件内容是分两步
  // 写进去的；竞争者可能读到刚创建的空文件，把它当成坏锁抢走。
  // 因此先把完整内容写进临时文件，再用 link 原子发布到 server.lock：
  // link 成功时目标一定已有完整 JSON。
  const tmpFile = file + '.tmp-' + process.pid + '-' + id;
  fs.writeFileSync(tmpFile, payload, { flag: 'wx' });
  for (let attempt = 0; attempt < 8; attempt++) {
    let linked = false;
    try {
      fs.linkSync(tmpFile, file);
      linked = true;
    } catch (e) {
      if (e.code !== 'EEXIST') { try { fs.unlinkSync(tmpFile); } catch {} throw e; }
    }
    if (linked) {
      try { fs.unlinkSync(tmpFile); } catch { /* 临时文件清不掉不影响锁 */ }
      let released = false;
      return {
        file,
        id,
        release() {
          if (released) return;
          released = true;
          // 只删自己的锁：如果这里已经被别的实例接管，删了就是删别人的锁。
          try {
            const now = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (now && now.id === id) fs.unlinkSync(file);
          } catch { /* 文件没了或读不懂，不动它 */ }
        }
      };
    }

    let info = null;
    try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 坏锁当过期 */ }
    if (info && info.pid && pidAlive(info.pid)) {
      try { fs.unlinkSync(tmpFile); } catch { /* 清理临时锁 */ }
      const err = new Error('这个数据目录已经有一个 Cabinet 在跑（pid ' + info.pid + '）');
      err.code = 'ELOCKED';
      throw err;
    }

    // 过期锁：用 rename 抢占而不是直接 unlink。rename 只有一个进程能成功，
    // 输的那个会拿到 ENOENT 再重试，不会把别人的新锁误删。
    const stale = file + '.stale-' + process.pid + '-' + id;
    try {
      fs.renameSync(file, stale);
      try { fs.unlinkSync(stale); } catch { /* 删不掉也不影响抢锁 */ }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }

  try { fs.unlinkSync(tmpFile); } catch { /* 清理临时锁 */ }
  const err = new Error('抢数据目录锁失败：多次重试仍被占用');
  err.code = 'ELOCK_FAILED';
  throw err;
}

// 请求体上限。要跟 core.mjs 里 saveFile 的 25MB 对得上：
// 附件是 base64 传的，膨胀 4/3，25MB 二进制 = 33.3MB 文本，再留点 JSON 包装的余量 → 40MB。
const MAX_BODY_BYTES = 40 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HttpError(413,
      '内容太大：请求体超过 ' + (MAX_BODY_BYTES / 1024 / 1024) + 'MB。'
      + '考虑到 base64 会膨胀约 1/3，单个附件上限约 25MB、图片约 12MB。');

    // 有 content-length 就先看，超了立刻拒 —— 不用白读几十 MB
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BODY_BYTES) {
      req.resume();               // 把 body 读完丢掉，让响应能干净地送出去
      return reject(tooLarge());
    }

    // 必须先把 Buffer 收齐再解码：直接 `str += chunk` 会对每个分片单独调
    // toString()，一个中文字符被切在两个 TCP 分片之间就会变成 U+FFFD，
    // 实测能造出「Ĭ��」这种烂项目名，还写进了库。
    const chunks = [];
    let size = 0;
    let overflow = false;

    req.on('data', (c) => {
      size += c.length;

      if (overflow) return;       // 已超限：剩下的继续读、直接丢，见下

      if (size > MAX_BODY_BYTES) {
        // 三件事都不能做错，否则 413 送不到前端手上（实测踩过两次）：
        //   destroy() → 连接被掐，前端只看到「fetch failed」，以为是网络问题
        //   pause()   → body 卡在 TCP 缓冲里，响应发完 Node 会 RST，客户端 ECONNRESET
        //   立刻 reject → 响应在 body 还没读完时就写，同样被 RST
        // 正确做法是继续把剩余数据读完丢弃，等 'end' 之后再 reject。
        overflow = true;
        chunks.length = 0;
        // 极端情况（比如有人传 1GB）不能一直读：超过两倍上限就直接掐，
        // 这时候保护进程比给一句好错误重要。
        if (size > MAX_BODY_BYTES * 2) {
          req.destroy();
          reject(tooLarge());
        }
        return;
      }

      chunks.push(c);
    });

    req.on('end', () => {
      if (overflow) return reject(tooLarge());
      if (!chunks.length) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(JSON.parse(raw)); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function serveFile(res, file, type) {
  try {
    const body = fs.readFileSync(file);
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif'
};

// ---------- 自动分类 ----------

export function createClassifyQueue(core, opts = {}) {
  const onDone = opts.onDone || (() => {});
  let running = 0;
  const MAX = 2;

  // 分类器要能随设置变化重建 —— 用户在页面上换模型，不用重启服务。
  // 用 createClassifier 每次现建，切换时只换这一个对象。
  let classifier = null;
  let classifierKey = '';

  function buildClassifier() {
    const st = core.loadSettings();
    const key = st.backend + '|' + st.model;
    if (classifier && key === classifierKey) return classifier;
    // 测试可以注入假分类器；没注入时用 classify.mjs 的真实现。
    const make = (opts._classifyMod && opts._classifyMod.createClassifier) || createClassifier;
    classifier = make({
      ...opts,
      imagesDir: core.imagesDir,
      filesDir: core.filesDir,
      mode: st.backend,
      model: st.model
    });
    classifierKey = key;
    return classifier;
  }

  function resetClassifier() { classifier = null; classifierKey = ''; }

  async function runOne(id, { keepProject = false, keepPriority = false } = {}) {
    const t = core.getTask(id);
    if (!t) return null;

    core.patch(id, { classify_state: 'pending' });
    try {
      const projects = core.listProjects();
      const r = await buildClassifier().classify({
        text: t.payload?.text || t.title,
        title: t.title,
        urls: t.payload?.urls || [],
        images: t.payload?.images || [],
        files: t.payload?.files || []
      }, { projects });

      // 模型给的是项目名，这里对回 id。对不上就保持原样，标 needs_project
      let projectId = null;
      let projectName = null;
      if (r.project) {
        const hit = core.findProject(r.project);
        if (hit) { projectId = hit.id; projectName = hit.name; }
      }

      const patch = {
        ...(keepPriority ? {} : { priority: r.priority }),
        kind: r.kind,
        title: r.title || t.title,
        category: t.category || r.category,
        classify_state: 'done',
        classify_reason: r.reason || '',
        classify_model: (r.backend ? r.backend + ':' : '') + (r.model || '')
      };

      // 初判只负责「先把它挡在待澄清里」：模型明确说不够开发就落 0。
      // undefined（模型没给这个字段）时不要覆盖 —— 老任务默认是 1，
      // 覆盖成 0 会让一条已经在看板上的任务凭空消失。
      //
      // dev_gaps 必须和 dev_ready 一起落：只落 0 不落原因，待澄清页签里
      // 就只能显示「缺东西」而说不出缺什么，用户还得自己再问一遍模型。
      if (r.dev_ready !== undefined) {
        patch.dev_ready = r.dev_ready ? 1 : 0;
        patch.dev_gaps = r.dev_ready ? [] : (r.dev_gaps || []);
        patch.gap_options = r.dev_ready ? [] : (r.gap_options || []);
        patch.dev_ready_source = 'classify';
        patch.dev_ready_at = new Date().toISOString();
      }
      if (!keepProject && projectId && projectId !== t.project_id) {
        patch.project_id = projectId;
        patch.project = projectName;
      }
      // 没判出项目：保留用户手选的，没有就留在「默认」并打标记
      patch.needs_project = !projectId && (!t.project_id || t.project === '默认');

      const updated = core.patch(id, patch);
      if (updated && !updated.dev_ready && updated.dev_gaps.length) {
        core.emitTaskActivity({ type: 'classifyDone', taskId: id });
      }
      onDone(updated);
      return updated;
    } catch (e) {
      core.patch(id, {
        classify_state: 'failed',
        classify_reason: String(e.message || e).slice(0, 200)
      });
      return null;
    }
  }

  // 收下就先返回，分类在后台跑 —— 入口不能等 3 秒。
  //
  // 排队用显式的等待队列，不用 setInterval 轮询空位：
  // 旧写法每个排队请求都留一个 200ms 的定时器，一次贴 50 条就是 50 个定时器
  // 每 200ms 空转一次；而且 clearInterval 只在「抢到位」那条路径上，
  // 万一 runOne 抛错前就没人清。队列版本是零定时器，跑满就 wake 下一个。
  const waiting = [];
  const pending = new Map();

  function pump() {
    while (running < MAX && waiting.length) {
      const job = waiting.shift();
      running++;
      runOne(job.id, job.options)
        .then(job.resolve, job.reject)
        .finally(() => { running--; pump(); });
    }
  }

  function enqueue(id, options) {
    if (pending.has(id)) return pending.get(id);
    const done = new Promise((resolve, reject) => {
      waiting.push({ id, options, resolve, reject });
    }).finally(() => pending.delete(id));
    pending.set(id, done);
    pump();
    return done;
  }

  /** 排队里还有多少条。给 /api/backend 和排查用。 */
  function pendingCount() {
    return waiting.length;
  }

  return {
    enqueue, runOne, resetClassifier, pendingCount, pendingTask: id => pending.get(id),
    get runningCount() { return running; },
    get classifier() { return buildClassifier(); }
  };
}

// 弹系统原生的选择文件夹对话框。浏览器做不到这件事，只有进程能调。
//   Windows → PowerShell 的 IFileOpenDialog（pickdir.ps1）
//   macOS   → osascript 的 choose folder
// 其它平台直接 reject，前端会退回 /api/browse 逐层点 —— 那不是错误，是降级。
function pickDir(initial) {
  if (process.platform === 'win32') return pickDirWindows(initial);
  if (process.platform === 'darwin') return pickDirMac(initial);
  return Promise.reject(new Error('这个系统没有原生目录对话框，用 /api/browse 逐层选'));
}

function pickDirWindows(initial) {
  return new Promise((resolve, reject) => {
    const script = path.join(HERE, 'pickdir.ps1');
    if (!fs.existsSync(script)) return reject(new Error('缺 pickdir.ps1'));

    const args = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script];
    if (initial) args.push('-Initial', initial);

    // windowsHide: false 会先弹一个控制台窗口再弹对话框，用户看到的是黑框闪一下。
    // pickdir.ps1 自己负责显示文件对话框，不需要宿主窗口。
    const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });

    // 用户可能开着对话框很久，给 5 分钟
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('对话框超时')); }, 5 * 60 * 1000);

    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(err.trim() || ('退出码 ' + code)));
      resolve(out.trim());
    });
  });
}

// macOS：osascript 的 choose folder。
// 用户点取消时 AppleScript 抛 error number -128，这里当成「没选」返回 null ——
// 前端对 null 和抛错的处理不一样（null 什么都不做，抛错才降级到页面浏览）。
// 初始目录通过 argv 传进去，不拼进脚本，免掉引号和反斜杠的转义问题。
function pickDirMac(initial) {
  // default location 指到一个不存在/无权限的路径会让 choose folder 直接抛错，
  // 用户看到的就是「打不开对话框」。所以先自己验一遍，不合格就不传。
  let valid = '';
  try {
    if (initial && fs.statSync(initial).isDirectory()) valid = initial;
  } catch { /* 路径不存在，不传初始目录 */ }

  const script = [
    'on run argv',
    '  set init to item 1 of argv',
    '  try',
    '    if init is "" then',
    '      set p to POSIX path of (choose folder with prompt "选择项目目录")',
    '    else',
    '      set p to POSIX path of (choose folder with prompt "选择项目目录" default location (POSIX file init))',
    '    end if',
    '    return p',
    '  on error number -128',
    '    return ""',
    '  end try',
    'end run'
  ].join('\n');

  return new Promise((resolve, reject) => {
    const child = spawn('osascript', ['-e', script, valid],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });

    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('对话框超时')); }, 5 * 60 * 1000);

    child.on('error', (e) => {
      clearTimeout(timer);
      // 没有 GUI 会话（ssh / launchd 里跑）时 osascript 直接起不来
      reject(new Error('osascript 起不来：' + e.message + '（换成 /api/browse 逐层选）'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(err.trim() || ('osascript 退出码 ' + code)));
      let p = out.trim();
      if (!p) return resolve(null);                 // 用户取消
      if (p.length > 1) p = p.replace(/\/+$/, '');  // choose folder 带尾斜杠
      resolve(p);
    });
  });
}

// 模型清单：按通道探测在 models.mjs，这里只转发（便于测试注入）。
// 兼容老调用方：返回体仍带 data/from，新增 agents 分通道清单。

function authSnapshotFor(core, project) {
  // 查证模型可能来自全局 role_defaults.verification；授权 hash 必须和
  // 查证队列用同一个模型算，否则每次都会判「依据已变化」。
  const model = project ? core.resolveRoleDefaults(project, 'verification').model : '';
  return authorizationSnapshot(project, { model });
}

function currentVerificationFor(core, task) {
  if (!task) return { verification: null, current: false };
  const project = task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
  if (!project) return { verification: core.latestVerification(task.id), current: false };
  const auth = authSnapshotFor(core, project);
  const hash = requirementHash(task, project, { filesDir: core.filesDir, imagesDir: core.imagesDir });
  const source = auth.enabled ? sourceVersionHash(auth.dirs) : '';
  const v = core.latestValidVerification(task.id, {
    requirementHash: hash, authorizationHash: auth.hash, sourceHash: source
  });
  return { verification: core.latestVerification(task.id), current: !!v, valid: v };
}

function taskTurnsFor(core, taskId) {
  const out = [];
  for (const s of core.listSessions(taskId)) {
    for (const t of core.listTurns(s.id, 50)) out.push({ ...t, session_role: s.role });
  }
  return out.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

function materialForTask(core, task, role, sourceTurnId) {
  const turns = taskTurnsFor(core, task.id);
  const sourceDiff = sourceTurnId && core.listArtifacts(task.id, { kind: 'diff', sourceId: sourceTurnId, limit: 1 })[0];
  // 材料给审阅时，不能把审阅自己的上一轮算进「开发交付」；否则每发一次，
  // 材料 hash 就变，幂等键也跟着失效。
  const sourceTurns = turns.filter((x) => x.session_role !== role);
  const targetSessions = core.listSessions(task.id).filter((s) => s.role === role);
  const targetSessionIds = new Set(targetSessions.map((s) => s.id));
  const targetTurnIds = new Set(turns.filter((x) => x.session_role === role).map((x) => x.id));
  const cv = currentVerificationFor(core, task);
  const rp = core.latestRolePrompt(role);
  return buildMaterialPreview({
    task, role,
    rolePrompt: rp ? rp.prompt : undefined,
    rolePromptVersion: rp ? rp.version : 0,
    context: core.getTaskContext(task.id),
    verification: cv.valid || null,
    artifacts: core.listArtifacts(task.id, { limit: 200 })
      .filter((a) => !(a.source_kind === 'turn' && targetTurnIds.has(a.source_id)))
      .filter(a => !sourceTurnId || a.kind !== 'diff' || a.source_id === sourceTurnId)
      .filter(a => !sourceTurnId || a.kind !== 'test' || a.meta?.diff_id === sourceDiff?.id)
      .map((a) => {
        if (a.kind === 'test') {
          return { ...a, excerpt: '测试命令 ' + a.meta.command + '\n退出码 ' + a.meta.exitCode };
        }
        if (a.kind !== 'diff' && a.kind !== 'log') return a;
        try {
          return { ...a, excerpt: fs.readFileSync(core.artifactPath(a.id), 'utf8').slice(0, 12000) };
        } catch { return a; }
      }),
    lastTurn: sourceTurnId ? core.getTurn(sourceTurnId) : sourceTurns.at(-1),
    intents: core.listCollaborationIntents(task.id, 10)
      .filter((i) => !targetSessionIds.has(i.session_id))
  });
}

function handoffDeliveryFor(turn) {
  if (!turn) return { status: 'unknown', receipt: '{}' };
  const receipt = JSON.stringify({
    turn_id: turn.id,
    status: turn.status,
    external_ref: turn.external_ref || null,
    delivery: turn.external_ref ? 'external_accepted' : 'completed'
  });
  if (turn.status === 'completed' || turn.external_ref) {
    return { status: 'delivered', receipt };
  }
  if (turn.status === 'unknown') return { status: 'unknown', receipt };
  return { status: 'failed', receipt };
}

export function createTaskServices(core, { queue, runner, autopilot, chatFactory = createChat, ...opts }) {
  const response = (status, body) => ({ status, body });

  async function replyToTask(b, { source, projectId, isActive = () => true } = {}) {
    if (!queue) return response(400, { error: '模型未启用' });
    const t = core.getTask(b.taskId);
    if (!t) return response(404, { error: '任务不存在' });

    const userText = String(b.text || '').trim();
    // 附件形状跟 /api/tasks 一致（上传完的 {path,url,name} / {path,name,original,size}）
    const images = Array.isArray(b.images) ? b.images.filter(Boolean) : [];
    const files = Array.isArray(b.files) ? b.files.filter(Boolean) : [];
    // 纯文件、纯图片没有文字也要能发。三者全空才算「什么都没说」。
    if (!userText && !images.length && !files.length) {
      return response(400, { error: '说点什么，或者贴张图/加个文件' });
    }

    // 先取旧对话当上下文（不含这条新消息，和改造前一致），再写库
    const thread = core.listMessages(t.id);

    // 先把用户这句存进去，再调模型
    core.pushMessage(t.id, {
      role: 'user',
      text: userText,
      attachments: { images, files },
      source
    });

    const chat = chatFactory({
      ...opts,
      imagesDir: core.imagesDir,
      filesDir: core.filesDir,
      mode: core.loadSettings().backend,
      model: core.loadSettings().model
    });

    let result;
    try {
      result = await chat.reply({
        task: t,
        thread,
        userText,
        images,
        files,
        projects: core.listProjects().filter(project => !projectId || project.id === projectId),
        verification: currentVerificationFor(core, t).valid || null
      });
    } catch (e) {
      if (!isActive()) return response(409, { error: '飞书连接已关闭' });
      // CLI 通道不支持图片时 backend 直接抛错 —— 原样显示给用户，
      // 不要在这里吞掉改写成「调用失败」，否则用户不知道该换通道。
      const msg = core.pushMessage(t.id, {
        role: 'assistant',
        text: '模型调用失败：' + String(e.message || e).slice(0, 200)
      });
      return response(200, { reply: msg.text, patch: {}, failed: true });
    }

    if (!isActive()) return response(409, { error: '飞书连接已关闭' });

    // 应用补丁（模型说要改的字段）
    if (result.patch && Object.keys(result.patch).length) {
      const patch = { ...result.patch };
      // 项目名要对回 id
      if (projectId) {
        delete patch.project;
        delete patch.project_id;
      } else if (patch.project) {
        const hit = core.findProject(patch.project);
        if (hit) { patch.project_id = hit.id; patch.project = hit.name; }
      }
      patch.needs_project = false;
      try { core.patch(t.id, patch); } catch { /* 字段非法就跳过 */ }
    }
    // 模型判断哪些澄清点已经消除：只更新缺口，不替用户放行 dev_ready。
    if (Array.isArray(result.gaps)) {
      try { core.patch(t.id, { dev_gaps: result.gaps }); } catch { /* 跳过 */ }
    }

    const msg = core.pushMessage(t.id, {
      role: 'assistant',
      text: result.reply,
      patch: result.patch
    });

    return response(200, {
      reply: result.reply,
      patch: result.patch,
      clarify_points: result.clarify || [],
      dev_gaps: core.getTask(t.id).dev_gaps,
      message: msg,
      task: core.getTask(t.id)
    });
  }

  function resolveDecision(id, b, expected) {
    const d = core.getDecision(id);
    if (!d) return response(404, { error: '决策不存在' });
    const task = core.getTask(d.task_id);
    if (!task) return response(404, { error: '任务不存在' });
    if (task.status === 'done') {
      return response(409, {
        error: '任务已完成，不能确认或续办旧决策；如需继续，请先重新打开任务',
        decision: d
      });
    }
    const project = task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
    const currentHash = project ? requirementHash(task, project, {
      filesDir: core.filesDir, imagesDir: core.imagesDir
    }) : '';
    if (expected) {
      const contextVersion = core.getTaskContext(task.id)?.version || 0;
      const outdatedCard = expected.contextVersion !== contextVersion || expected.requirementVersion !== currentHash;
      const outdatedDecision = d.context_version !== contextVersion
        || (currentHash && d.requirement_hash && d.requirement_hash !== currentHash);
      // 过期决策照常由 core 拒绝并收口。单张旧卡无需作废当前仍有效的决策。
      if (outdatedCard && !outdatedDecision) {
        return response(409, { error: '卡片依据已变化，请在 Cabinet 中核对。', decision: d });
      }
    }
    let result;
    try {
      result = core.confirmDecision(id, {
        optionId: b.optionId, note: b.note || '',
        requirementHash: currentHash,
        targetSessionId: b.targetSessionId
      });
    } catch (e) {
      if (e.code === 'ETASKDONE') {
        return response(409, { error: e.message, decision: core.getDecision(id) });
      }
      if (e.code === 'ECONFLICT') {
        const cur = core.getDecision(id);
        if (cur && !['resolved', 'superseded', 'cancelled'].includes(cur.status)) {
          try { core.transitionDecision(id, 'supersede', e.message); } catch { /* 已结束 */ }
        }
        return response(409, { error: e.message, decision: core.getDecision(id) });
      }
      if (e.code === 'EUNCERTAIN') {
        return response(409, {
          error: e.message, decision: d, handoff: e.handoff || null
        });
      }
      return response(400, { error: e.message, decision: core.getDecision(id) });
    }
    let handoff = result.handoff;
    if (handoff && handoff.status === 'delivered') {
      return response(200, { decision: result.decision, handoff, queued: false });
    }
    if (handoff && ['sending', 'unknown'].includes(handoff.status)) {
      return response(409, {
        error: '续办投递状态不确定，不能重复发送；请人工核对目标 Session',
        decision: result.decision, handoff
      });
    }
    if (!handoff) {
      return response(200, { decision: result.decision, handoff: null, queued: false });
    }
    if (!core.claimHandoff(handoff.id)) {
      return response(409, {
        error: '续办正在发送或状态不确定，不能重复发送',
        decision: result.decision, handoff: core.getHandoff(handoff.id)
      });
    }
    // 允许确认时才选定去向。旧记录可能只有交接记录保存了实际目标。
    const target = core.getSession(String(handoff.target_session_id || ''));
    if (!target) {
      core.releaseHandoff(handoff.id);
      return response(409, {
        error: '决策创建时的目标 Session 已不存在，待发送记录已保留',
        decision: result.decision, handoff: core.getHandoff(handoff.id)
      });
    }
    try {
      const started = runner.start({ sessionId: target.id, text: handoff.body, raw: true });
      core.updateHandoff(handoff.id, { turnId: started.turn.id });
      Promise.resolve(started.done).then((turn) => {
        const delivery = handoffDeliveryFor(turn);
        core.updateHandoff(handoff.id, {
          status: delivery.status,
          externalRef: turn && turn.external_ref || null,
          receipt: delivery.receipt,
          deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null
        });
      }).catch((e) => core.updateHandoff(handoff.id, {
        status: 'unknown', error: String(e.message || e).slice(0, 2000)
      }));
      return response(202, {
        decision: core.getDecision(id), handoff: core.getHandoff(handoff.id), queued: true
      });
    } catch (e) {
      // 决策、共识和待发送记录已经原子落盘；只回收尚未创建 Turn 的抢占，
      // 让用户可以对同一决策重试，而不是重新建卡。
      core.releaseHandoff(handoff.id);
      return response(502, {
        error: '已确认并记录待发送，但启动目标 Session 失败，可重试同一决策',
        detail: String(e.message || e).slice(0, 2000),
        decision: core.getDecision(id), handoff: core.getHandoff(handoff.id)
      });
    }
  }

  function sendToSession(session, text) {
    const sessionId = session.id;
    if (core.openTurn(sessionId)) {
      throw new HttpError(409, '这个会话还有一轮没结束');
    }
    if (autopilot?.busy(session.task_id)) throw new HttpError(409, '请等待当前自动接力完成，或先停止');
    let started;
    try {
      if (!runner) throw new HttpError(400, 'Agent 未启用');
      started = runner.start({ sessionId, text });
    } catch (e) {
      // 检查与插入之间有窗口：startTurn 的部分唯一索引才是最后一道闸，
      // 这里把数据库错误翻成 409，别让前端看到「UNIQUE constraint」。
      if (/还有一轮|工作区已有一轮/.test(String(e.message || ''))) throw new HttpError(409, e.message);
      throw e;
    }
    started.done.catch((e) => {
      console.warn('[task-inbox] Agent Turn 收尾失败：' + e.message);
    });
    return started.turn;
  }

  return { replyToTask, resolveDecision, sendToSession };
}

export function createHandler(core, opts = {}) {
  const webDir = opts.webDir || HERE;
  const queue = opts.queue || null;
  const verifyQueue = opts.verifyQueue || null;
  const summarizer = opts.summarizer || null;
  const runner = opts.runner || null;
  const autopilot = opts.autopilot || null;
  const services = opts.services || createTaskServices(core, opts);
  const feishuBridge = opts.feishuBridge;
  const authToken = opts.authToken || '';
  let listenPort = Number(opts.port) || 0;
  const BROWSER_COOKIE = 'cabinet_sid';
  // Cookie 里放的是由 token 派生的会话标识，不是 token 本身。
  const BROWSER_SID = authToken
    ? crypto.createHash('sha256').update('cabinet-cookie:' + authToken).digest('hex').slice(0, 32)
    : '';
  const readCookie = (req, name) => {
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return '';
  };

  // 桌面模式才有凭据。独立 Node 模式不传 authToken，行为与现在完全一样。
  // 页面本身（/ 与 /quick）不含数据，允许匿名加载；数据与文件必须带凭据。
  const tokenOk = (got) => {
    if (!authToken) return true;
    const s = String(got || '');
    if (s.length !== authToken.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(s), Buffer.from(authToken));
    } catch { return false; }
  };

  const needRunner = () => {
    if (!runner) throw new HttpError(400, 'Agent 未启用');
    return runner;
  };

  // 归档的两个触发点：进程启动 + 每次收下一条新记录。
  // 刻意不起定时器 —— 单机自用，多一个看不见的循环就多一条故障线。
  // 阈值来自 settings，懒得读库就退回默认 30 天。
  const runArchive = () => {
    try {
      return core.archiveStale(core.loadSettings().archive_after_days);
    } catch (e) {
      // 归档失败不该让「收一条记录」这件事失败
      console.warn('[task-inbox] 归档扫描失败：' + e.message);
      return 0;
    }
  };
  runArchive();

  const runClassify = async (id) => {
    if (!queue) throw new Error('分类器未启用');
    return await queue.runOne(id);
  };

  const currentVerification = (task) => currentVerificationFor(core, task);
  const taskTurns = (taskId) => taskTurnsFor(core, taskId);
  const materialFor = (task, role) => materialForTask(core, task, role);
  const handoffDelivery = (turn) => handoffDeliveryFor(turn);

  const timelineFor = (task) => {
    const cv = currentVerification(task);
    return buildCollaborationTimeline({
      task,
      verifications: core.listVerifications(task.id, 50),
      contexts: core.listTaskContext(task.id, 50),
      artifacts: core.listArtifacts(task.id, 200),
      turns: taskTurns(task.id),
      intents: core.listCollaborationIntents(task.id, 50),
      materials: core.listMaterialPreviews(task.id, 50),
      handoffs: core.listHandoffs(task.id, 50),
      decisions: core.listDecisions(task.id, 50),
      reviews: core.listReviewCases(task.id, 50)
    });
  };

  const handle = async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const p = url.pathname;

    // 认证在路由之前：/api、/images、/files 一律先验凭据。
    // 凭据只走 Header，或由第一次 Header 认证后下发的 HttpOnly Cookie。
    // URL 里不接受凭据：查询串会进历史、日志和诊断信息。
    if (authToken) {
      // Host / Origin 校验：挡住 DNS rebinding 与跨站请求，端口参与身份判定。
      const host = String(req.headers.host || '');
      const okHost = !listenPort || host === '127.0.0.1:' + listenPort || host === 'localhost:' + listenPort;
      const origin = String(req.headers.origin || '');
      const okOrigin = !listenPort || !origin
        || origin === 'http://127.0.0.1:' + listenPort || origin === 'http://localhost:' + listenPort;
      if (!okHost || !okOrigin) {
        return json(res, 403, { error: '拒绝访问：Host/Origin 不匹配' });
      }
    }

    if (authToken && (p.startsWith('/api/') || p.startsWith('/images/') || p.startsWith('/files/'))) {
      const got = req.headers['x-cabinet-token'];
      const headerOk = tokenOk(Array.isArray(got) ? got[0] : got);
      const sid = readCookie(req, BROWSER_COOKIE);
      const cookieOk = !!sid && sid === BROWSER_SID;
      if (!headerOk && !cookieOk) {
        if (p.startsWith('/api/')) return json(res, 401, { error: '未授权：缺少或错误的访问凭据' });
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end('未授权');
      }
      // 第一次 Header 认证后给浏览器发一个 HttpOnly 同站 Cookie：
      // <img src> 和附件这类没法自己带 Header 的请求靠它，凭据不进 URL。
      if (headerOk && !cookieOk) {
        res.setHeader('Set-Cookie',
          BROWSER_COOKIE + '=' + BROWSER_SID + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400');
      }
    }

    try {
      if (p === '/' || p === '/index.html') {
        res.setHeader('content-security-policy',
          "default-src 'self' data: blob:; img-src 'self' data: blob: https:; "
          + "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
          + "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
        return serveFile(res, path.join(webDir, 'board.html'), 'text/html; charset=utf-8');
      }
      if (p === '/quick' || p === '/quick.html') {
        // 同一个页面，solo 模式只留随手记那一栏
        res.writeHead(302, { location: '/?solo=1' });
        return res.end();
      }
      if (p.startsWith('/images/')) {
        const name = path.basename(p);
        return serveFile(res, core.imagePath(name), MIME[path.extname(name).toLowerCase()] || 'application/octet-stream');
      }
      if (p === '/api/ping') {
        let n = 0;
        try { n = core.count(); } catch { /* 忽略 */ }
        return json(res, 200, { ok: true, tasks: n, ...buildInfo() });
      }
      if (p === '/api/state' && req.method === 'GET') {
        // 视图参数先归一成两个值，revision 和 core.state 用的是同一份 ——
        // 否则「指纹按一种理解算、数据按另一种理解查」，短路会命中错的缓存。
        const incArch = url.searchParams.get('include_archived');
        const devReady = url.searchParams.get('dev_ready');
        // include_merged 也要进 scope：被合并的卡默认不出现在任何视图里，
        // 但关系浮层要按 id 找到它们。两种请求的返回体不一样，
        // 共用指纹会让前端把「有旧卡」的那份缓存当成「没有」的用。
        const incMerged = url.searchParams.get('include_merged');
        const rev = core.revision((incArch || '0') + '|' + (devReady || '-') + '|' + (incMerged || '0') + '|' + (autopilot?.revision || 0));
        const since = url.searchParams.get('since');
        const build = buildInfo();

        // 轮询时带上上次拿到的 revision：库里什么都没变就只回几十字节，
        // 不重传整个看板（2000 条任务时那是 0.9MB）。
        // 用 200 + unchanged 而不是 304：fetch 的 res.ok 对 304 是 false，
        // 前端还得多写一个分支，省下的字节远不值得。
        if (since && since === rev) {
          return json(res, 200, { unchanged: true, revision: rev, build });
        }

        // include_archived / dev_ready 是视图参数，原样透传给 core 的过滤层：
        // 「待澄清」页签查 dev_ready=0，归档视图查 include_archived=1
        const st = core.state({
          include_archived: incArch ?? undefined,
          dev_ready: devReady ?? undefined,
          include_merged: incMerged ?? undefined
        });
        if (autopilot) for (const t of st.tasks) t.live_state = autopilot.liveState(t.id);
        const cfg = core.loadSettings();
        st.settings = { backend: cfg.backend, model: cfg.model, classify: cfg.classify };
        if (queue && queue.classifier?.backend) st.backend = { name: queue.classifier.backend.name };
        st.build = build;         // 前端靠这个判断「跑的是不是最新代码」
        st.revision = rev;
        return json(res, 200, st);
      }
      if (p === '/api/backend' && req.method === 'GET') {
        if (!queue) return json(res, 200, { error: '分类未启用' });
        const b = queue.classifier && queue.classifier.backend;
        if (!b) return json(res, 200, { error: '后端未初始化' });
        // 顺带把队列水位带上：粘一批任务进来之后想确认排到哪了，看这里就够
        return json(res, 200, {
          ...(await b.status()),
          queue: { running: queue.runningCount, waiting: queue.pendingCount() }
        });
      }
      // Agent 能力清单：前端新建会话时用它决定下拉里哪些可用。
      // 没有 runner 不算错，返回空清单即可（CLI 入口、只读客户端都能跑）。
      if (p === '/api/capabilities' && req.method === 'GET') {
        if (!runner) return json(res, 200, { capabilities: [] });
        const list = await runner.listCapabilities();
        for (const c of list) {
          try { core.saveAgentCapability({ ...c, source: 'probe' }); } catch { /* 不影响清单 */ }
        }
        return json(res, 200, { capabilities: list, history: core.latestAgentCapabilities() });
      }
      if (p === '/api/roles' && req.method === 'GET') {
        return json(res, 200, {
          roles: core.listRolePrompts(null, 100)
        });
      }
      {
        const rm = p.match(/^\/api\/roles\/([^/]+)$/);
        if (rm && req.method === 'POST') {
          const b = await readBody(req);
          try {
            const saved = core.saveRolePrompt(decodeURIComponent(rm[1]), b.prompt, { source: 'user' });
            return json(res, 200, { prompt: saved });
          } catch (e) { return json(res, 400, { error: e.message }); }
        }
      }
      if (p === '/api/agents' && req.method === 'GET') {
        if (!runner) return json(res, 200, { agents: [], roles: AGENT_ROLES, running: 0 });
        return json(res, 200, {
          agents: await runner.listAgents(),
          roles: AGENT_ROLES,
          running: runner.runningCount
        });
      }
      if (p === '/api/settings' && req.method === 'GET') {
        const settings = core.loadSettings();
        return json(res, 200, { ...settings, feishu: publicFeishuSettings(settings.feishu) });
      }
      if (p === '/api/settings' && (req.method === 'POST' || req.method === 'PUT')) {
        const b = await readBody(req);
        const next = core.saveSettings(b);
        if (queue) queue.resetClassifier();     // 立刻生效，不用重启
        if (Object.hasOwn(b, 'feishu')) feishuBridge?.reload();
        return json(res, 200, { ...next, feishu: publicFeishuSettings(next.feishu) });
      }
      if (p === '/api/feishu/status' && req.method === 'GET') {
        return json(res, 200, feishuBridge?.status() || {
          state: 'disabled', bindings: core.listFeishuChatBindings(),
          ...publicFeishuSettings(core.loadSettings().feishu)
        });
      }
      if (p === '/api/feishu/usage' && req.method === 'GET') {
        return json(res, 200, core.summarizeFeishuUsage());
      }
      if (p === '/api/feishu/test' && req.method === 'POST' && feishuBridge) {
        return json(res, 200, { bot: await feishuBridge.testConnection(await readBody(req)) });
      }
      if (p === '/api/feishu/chats' && req.method === 'GET' && feishuBridge) {
        return json(res, 200, { chats: await feishuBridge.listChats() });
      }
      const feishuBinding = p.match(/^\/api\/feishu\/bindings\/([^/]+)(\/reset-session|\/agents-md|\/style)?$/);
      if (feishuBinding) {
        let chatId = decodeURIComponent(feishuBinding[1]);
        if (feishuBinding[2] === '/agents-md') {
          let agents;
          if (req.method === 'GET') agents = core.getFeishuAgentsMd(chatId);
          else if (req.method === 'PUT') agents = core.saveFeishuAgentsMd(chatId, (await readBody(req)).content);
          else return json(res, 405, { error: '请使用 GET 或 PUT 编辑 AGENTS.md' });
          return agents ? json(res, 200, agents) : json(res, 404, { error: '会话绑定不存在' });
        }
        if (feishuBinding[2] === '/style') {
          let style;
          if (req.method === 'GET') style = core.getFeishuStyle(chatId);
          else if (req.method === 'PUT') {
            const body = await readBody(req);
            style = core.saveFeishuStyle(chatId, body.content ?? body.rules);
          } else return json(res, 405, { error: '请使用 GET 或 PUT 编辑 STYLE.md' });
          return style ? json(res, 200, style) : json(res, 404, { error: '会话绑定不存在' });
        }
        if (chatId === FEISHU_DM_DEFAULT) {
          const personalChats = core.listFeishuChatBindings().filter(binding => binding.role === 'personal');
          if (personalChats.length === 1) chatId = personalChats[0].chat_id;
          else return json(res, 409, { error: '已有多个私聊，请刷新后选择对应会话' });
        }
        const current = core.getFeishuBinding(chatId);
        const personal = chatId === FEISHU_DM_DEFAULT || current?.role === 'personal';
        if (feishuBinding[2]) {
          if (req.method === 'POST') {
            const binding = core.resetFeishuSession(chatId)
              || (chatId === FEISHU_DM_DEFAULT && core.listFeishuChatBindings().find(row => row.chat_id === chatId));
            return binding ? json(res, 200, { binding }) : json(res, 404, { error: '会话绑定不存在' });
          }
          return json(res, 405, { error: '请使用 POST 重置会话' });
        }
        if (req.method === 'PUT') {
          const body = await readBody(req);
          if (personal) {
            const { chat_agent, chat_model, chat_effort, allow_web_search } = { ...current, ...body };
            return json(res, 200, { binding: core.saveFeishuBinding(chatId, {
              chat_agent, chat_model, chat_effort, allow_web_search, role: 'personal', chat_mode: 'p2p'
            }) });
          }
          if (!['project', 'admin', 'chat', 'ignored'].includes(body.role ?? current?.role)) {
            return json(res, 400, { error: '未知群角色' });
          }
          try {
            return json(res, 200, { binding: core.saveFeishuBinding(chatId, body) });
          } catch (e) {
            if (e.code === 'ECONFLICT') return json(res, 409, { error: e.message });
            throw e;
          }
        }
        if (req.method === 'DELETE') {
          if (personal) return json(res, 400, { error: '私聊会话可重置' });
          return json(res, 200, { removed: core.removeFeishuBinding(chatId) });
        }
      }
      // 可用模型清单：按通道探测并缓存 5 分钟，?refresh=1 强制重探
      if (p === '/api/models' && req.method === 'GET') {
        return json(res, 200, await listModels({
          refresh: url.searchParams.get('refresh') === '1'
        }));
      }

      if (p === '/api/tasks' && req.method === 'POST') {
        const b = await readBody(req);
        const fastTrack = b.fastTrack === true;
        if (fastTrack) {
          const project = b.project_id ? core.getProject(b.project_id) : core.findProject(b.project);
          if (!autopilot || !project?.dirs?.length || project.archived_at) {
            return json(res, 400, { error: '请选择已配置源目录的项目' });
          }
        }
        const auto = fastTrack || b.classify !== false;
        const t = core.add({ ...b, classify_state: auto ? 'pending' : 'off' });
        const classified = auto && queue ? queue.enqueue(t.id, { keepProject: !!b.project_id || !!b.project }) : null;
        classified?.catch(() => {});
        if (fastTrack) autopilot.dispatch(t.id, { role: 'dev', fastTrack, classified, model: b.model });
        runArchive();
        return json(res, 200, t);
      }
      if (p === '/api/tasks' && req.method === 'GET') {
        // 查询参数原样透传，include_archived / dev_ready 由 core.buildWhere 解释
        return json(res, 200, core.list(Object.fromEntries(url.searchParams)));
      }
      if (p === '/api/upload' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.filename) return json(res, 200, core.saveFile(b.dataUrl, b.filename));
        return json(res, 200, core.saveImage(b.dataUrl));
      }
      if (p.startsWith('/files/')) {
        const name = path.basename(p);
        const full = core.filePath(name);
        return serveFile(res, full, MIME[path.extname(name).toLowerCase()] || 'application/octet-stream');
      }
      // 同步分类：等模型跑完才返回，会卡住请求几秒。
      // 内部已经没人调了（前端走 POST /api/tasks/:id/reclassify 进队列，异步不阻塞），
      // 留着是因为它是个"立刻要结果"的调试入口，curl 一下就能验通道通不通。
      // 新代码别用它。
      if (p === '/api/classify' && req.method === 'POST') {
        const b = await readBody(req);
        return json(res, 200, await runClassify(b.id));
      }
      if (p === '/api/pickdir' && req.method === 'POST') {
        const b = await readBody(req);
        try {
          const picked = await pickDir(b.initial || '');
          return json(res, 200, { path: picked || null });
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }
      if (p === '/api/browse' && req.method === 'GET') {
        const target = url.searchParams.get('path');
        try {
          if (!target) return json(res, 200, { roots: listRoots(), home: os.homedir() });
          return json(res, 200, listDir(target));
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }
      if (p === '/api/projects' && req.method === 'GET') {
        // 侧栏默认不显示归档项目；设置里的「显示已归档」显式要
        return json(res, 200, {
          projects: core.listProjects({
            include_archived: url.searchParams.get('include_archived')
          })
        });
      }
      if (p === '/api/projects' && req.method === 'POST') {
        const b = await readBody(req);
        return json(res, 200, core.addProject(b.name, {
          aliases: b.aliases, dirs: b.dirs, test_command: b.test_command,
          default_agent: b.default_agent, default_model: b.default_model,
          verify_enabled: b.verify_enabled, verify_model: b.verify_model,
          verify_dirs: b.verify_dirs
        }));
      }
      // 拖拽排序：整串一次性提交。逐条 PATCH 会让 6 个项目跳 6 次 revision，
      // 前端会跟着重绘 6 遍。
      if (p === '/api/projects/reorder' && req.method === 'POST') {
        const b = await readBody(req);
        core.reorderProjects(b.ids);
        return json(res, 200, { projects: core.listProjects() });
      }
      {
        const pm = p.match(/^\/api\/projects\/([^/]+)$/);
        if (pm) {
          const id = decodeURIComponent(pm[1]);
          if (req.method === 'PATCH' || req.method === 'PUT') {
            const b = await readBody(req);
            return json(res, 200, core.updateProject(id, b));
          }
          if (req.method === 'DELETE') return json(res, 200, core.deleteProject(id));
        }
      }


      // ---------- 卡片关系（links）----------
      //
      // 注意顺序：下面那条 `^\/api\/tasks\/([^/]+)$` 带子路径匹配不上，
      // 但 `/api/tasks/merge` 会被它当成交付 id="merge" 吃掉 ——
      // 所以固定路径必须写在前面，带子路径的也要写在单条路由之前。
      if (p === '/api/tasks/merge' && req.method === 'POST') {
        const b = await readBody(req);
        const t = core.mergeTasks(b.targetIds, {
          title: b.title,
          text: b.text,
          project: b.project,
          category: b.category,
          priority: b.priority
        });
        return json(res, 200, { task: t });
      }
      if (p === '/api/links' && req.method === 'POST') {
        const b = await readBody(req);
        const link = core.linkTasks(b.fromId, b.toId, b.kind, b.note);
        return json(res, 200, { link });
      }
      {
        const lm = p.match(/^\/api\/links\/([^/]+)$/);
        if (lm && req.method === 'DELETE') {
          return json(res, 200, { ok: true, ...core.deleteLink(decodeURIComponent(lm[1])) });
        }
      }

      // /api/tasks/:id/{links,split,unmerge} —— 必须早于单条任务路由
      {
        const sm = p.match(/^\/api\/tasks\/([^/]+)\/(links|split|unmerge)$/);
        if (sm) {
          const id = decodeURIComponent(sm[1]);
          const action = sm[2];

          if (action === 'links' && req.method === 'GET') {
            if (!core.getTask(id)) return json(res, 404, { error: '任务不存在' });
            return json(res, 200, core.listLinks(id));
          }

          if (action === 'split' && req.method === 'POST') {
            const b = await readBody(req);
            return json(res, 200, core.splitTask(id, b.parts, { note: b.note }));
          }

          if (action === 'unmerge' && req.method === 'POST') {
            return json(res, 200, core.revertMerge(id));
          }
        }
      }

      // ---------- 依赖（depends_on）----------
      //
      // 三个入口都挂在 /api/tasks/:id/ 下面，所以必须早于单条任务路由。
      // 方向按文档 1.4：**from_id 是等的人，to_id 是前置**。
      // 这里只做转发，环检测和「前置没做完不能进 doing」都在 core 里 ——
      // 校验放在路由层的话，CLI 那条路就绕过去了。
      {
        // 删一条：DELETE /api/tasks/:id/depends/:onId
        // 写在建那条之前 —— 不带 onId 的正则匹配不上这个路径，顺序其实无所谓，
        // 但先写长的更不容易在以后再改时踩到。
        const dd = p.match(/^\/api\/tasks\/([^/]+)\/depends\/([^/]+)$/);
        if (dd && (req.method === 'DELETE' || req.method === 'POST')) {
          const id = decodeURIComponent(dd[1]);
          const onId = decodeURIComponent(dd[2]);
          const r = core.unlinkTasks(id, onId, 'depends_on');
          if (!r.removed) return json(res, 404, { error: '这条依赖不存在' });
          return json(res, 200, { ok: true, task: core.getTask(id) });
        }
        const batch = p.match(/^\/api\/tasks\/([^/]+)\/plan-choices$/);
        if (batch && req.method === 'POST') {
          const id = decodeURIComponent(batch[1]);
          const {reviewId, answers, resume} = await readBody(req);
          const review = autopilot?.planReview(id);
          if (!review || review.stale || review.id !== reviewId) {
            return json(res, 409, {error:'审阅依据已变化，请重新送审'});
          }
          try {
            if (autopilot.busy(id)) throw new Error('任务正在执行，请稍后再确认');
            const context = core.confirmPlanChoices(id, reviewId, answers);
            // 保存已经提交。接力准备失败要明确告诉用户答案已保存，不能诱导重复提交。
            if (resume === true && core.getTask(id).autopilot !== false) {
              try {
                autopilot.reviewPlan(id, {planTurnId:review.plan_turn_id, strongReview:review.strong_review,
                  defaultReviewEffort:review.default_review_effort, resumeReviewId:reviewId});
                return json(res, 202, {version:context.version, queued:true});
              } catch (e) {
                return json(res, 200, {version:context.version, queued:false, reason:e.message});
              }
            }
            return json(res, 200, {version:context.version, queued:false});
          } catch (e) {
            return json(res, 409, {error:e.message});
          }
        }
        const dm = p.match(/^\/api\/tasks\/([^/]+)\/depends$/);
        if (dm && req.method === 'POST') {
          const id = decodeURIComponent(dm[1]);
          const b = await readBody(req);
          const onTaskId = String(b.onTaskId || b.toId || '').trim();
          if (!onTaskId) return json(res, 400, { error: '要给 onTaskId（要等哪张卡）' });
          // 成环在这里被抛出来，落到下面那个 catch —— 400 + 人话
          core.linkTasks(id, onTaskId, 'depends_on', b.note);
          return json(res, 200, { task: core.getTask(id), ...core.blockedBy(id) });
        }
        const bm = p.match(/^\/api\/tasks\/([^/]+)\/blocked$/);
        if (bm && req.method === 'GET') {
          const id = decodeURIComponent(bm[1]);
          if (!core.getTask(id)) return json(res, 404, { error: '任务不存在' });
          return json(res, 200, core.blockedBy(id));
        }
      }

      // ---------- 层级（parent / child）----------
      //
      // 方向和依赖一样：**子 → 父**，`POST /api/tasks/:id/parent` 里的 `:id`
      // 是子卡，body.parentId 是要挂上去的父卡。所以这里的路径读起来是
      // 「把 :id 这张卡挂到 body 里那张下面」。
      //
      // 三条约束都不在这层：环检测 / 5 层上限 / 父卡状态派生全在 core 里，
      // 路由只做转发 —— 校验写在路由里，CLI 和以后的批量操作就绕过去了。
      {
        const pm = p.match(/^\/api\/tasks\/([^/]+)\/parent$/);
        if (pm) {
          const id = decodeURIComponent(pm[1]);
          if (req.method === 'POST') {
            const b = await readBody(req);
            const parentId = String(b.parentId || b.toId || '').trim();
            if (!parentId) return json(res, 400, { error: '要给 parentId（挂到哪张卡下面）' });
            // linkTasks 会对「换父卡」自己解掉旧边，并把两边状态重算一遍
            const link = core.linkTasks(id, parentId, 'parent', b.note);
            return json(res, 200, {
              link,
              task: core.getTask(id),
              parent: core.getTask(parentId),
              children: core.childrenOf(parentId),
              subtree: core.subtreeStats(parentId)
            });
          }
          if (req.method === 'DELETE') {
            const t = core.getTask(id);
            if (!t) return json(res, 404, { error: '任务不存在' });
            if (!t.parent_id) return json(res, 404, { error: '这张卡没有上级' });
            // 先记下父卡：解完边之后 task.parent_id 会被清空，就拿不到了
            const upId = t.parent_id;
            const r = core.unlinkTasks(id, upId, 'parent');
            if (!r.removed) return json(res, 404, { error: '这条上下级关系不存在' });
            return json(res, 200, {
              ok: true,
              task: core.getTask(id),
              parent: core.getTask(upId),
              children: core.childrenOf(upId),
              subtree: core.subtreeStats(upId)
            });
          }
        }

        const cm = p.match(/^\/api\/tasks\/([^/]+)\/children$/);
        if (cm && req.method === 'GET') {
          const id = decodeURIComponent(cm[1]);
          if (!core.getTask(id)) return json(res, 404, { error: '任务不存在' });
          // subtree 是所有后代（卡片上的「3/5」），children 是直接子项（就地展开的清单）
          return json(res, 200, {
            children: core.childrenOf(id),
            subtree: core.subtreeStats(id)
          });
        }
      }

      // ---------- Agent Session / Turn（阶段 1A） ----------
      //
      // 这里只做「参数归一 + 转发」。角色 / Agent / 工作目录的约束在 core，
      // Turn 的串行、超时、恢复在 agent.mjs —— 放在路由层，CLI 就绕过去了。
      {
        const sm = p.match(/^\/api\/tasks\/([^/]+)\/sessions$/);
        if (sm) {
          const taskId = decodeURIComponent(sm[1]);
          const t = core.getTask(taskId);
          if (!t) return json(res, 404, { error: '任务不存在' });
          // 连只读会话列表也不在没有 runner 时假装空：那会让「Agent 未启用」
          // 看起来像「这张卡还没挂会话」。
          needRunner();

          if (req.method === 'GET') {
            const sessions = core.listSessions(taskId);
            return json(res, 200, {
              sessions,
              review_options: autopilot?.planReviewOptions?.(t, sessions) || {},
              collaboration: collaborationReport(core.conn(), taskId),
            });
          }

          if (req.method === 'POST') {
            const b = await readBody(req);
            const project = t.project_id
              ? core.getProject(t.project_id)
              : core.findProject(t.project, { include_archived: true });
            if (project && project.archived_at) {
              throw new HttpError(400, '项目已归档，先恢复或换一个项目');
            }

            const role = String(b.role || 'dev').trim();
            const explicitAgent = b.agent ? String(b.agent).trim() : '';
            const roleDefaults = core.resolveRoleDefaults(project, role, explicitAgent);
            const agent = String(explicitAgent || roleDefaults.agent || 'opencode').trim();
            const model = b.model === undefined
              ? (roleDefaults.model || null)
              : (b.model ? String(b.model).trim() : null);
            const explicitModel = b.model !== undefined;
            const dirs = (project && Array.isArray(project.dirs)) ? project.dirs : [];
            const primary = dirs.find((x) => x.primary) || dirs[0];
            const workingDirectory = String(b.working_directory || (primary && primary.path) || '').trim();
            if (!workingDirectory) {
              throw new HttpError(400, '先给项目配一个工作目录，或者手动选一个');
            }

            const agents = await runner.listAgents();
            const hit = agents.find((a) => a.kind === agent);
            if (!hit) throw new HttpError(400, '这个 Agent 还没有接入: ' + agent);
            if (!hit.available) {
              throw new HttpError(400, (agent === 'opencode' ? 'OpenCode' : agent) + ' 不可用，先确认 CLI 装好');
            }

            // 同一张卡的同一个角色 + Agent，默认复用最近那条会话。
            // 但「手选了一个不同的模型」不能被旧会话静默吞掉：
            // 没跑过首轮就直接改模型；跑过了就新开一条，别污染旧上下文。
            if (b.force !== true) {
              const existing = core.listSessions(taskId)
                .filter((s) => s.role === role && s.agent === agent && s.status !== 'unknown')
                .sort((x, y) => String(y.updated_at).localeCompare(String(x.updated_at)))[0];
              if (existing) {
                const sameModel = !explicitModel || (model || null) === (existing.model || null);
                if (sameModel) return json(res, 200, { session: existing, created: false });
                if (Number(existing.turn_count || 0) === 0) {
                  const updated = core.updateSession(existing.id, { model });
                  return json(res, 200, { session: updated, created: false, model_updated: true });
                }
                // 已跑过首轮：继续往下创建新会话
              }
            }

            const session = core.createSession({
              taskId, role, agent, workingDirectory, model
            });
            return json(res, 200, { session, created: true });
          }

          return json(res, 405, { error: '用 GET 或 POST' });
        }
      }

      {
        const sm = p.match(/^\/api\/sessions\/([^/]+)$/);
        if (sm) {
          const sessionId = decodeURIComponent(sm[1]);
          if (req.method === 'GET') {
            const st = needRunner().state(sessionId);
            if (!st) return json(res, 404, { error: '会话不存在' });
            return json(res, 200, st);
          }
          if (req.method === 'DELETE') {
            if (!core.getSession(sessionId)) return json(res, 404, { error: '会话不存在' });
            try {
              return json(res, 200, core.deleteSession(sessionId));
            } catch (e) {
              if (/还有一轮/.test(String(e.message || ''))) {
                throw new HttpError(409, e.message);
              }
              throw e;
            }
          }
          return json(res, 405, { error: '用 GET 或 DELETE' });
        }
      }

      {
        const tm = p.match(/^\/api\/sessions\/([^/]+)\/turns$/);
        if (tm) {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          const sessionId = decodeURIComponent(tm[1]);
          const session = core.getSession(sessionId);
          if (!session) return json(res, 404, { error: '会话不存在' });
          const b = await readBody(req);
          const text = String(b.text || '').trim();
          if (!text) return json(res, 400, { error: '说点什么再发送' });
          return json(res, 202, { turn: services.sendToSession(session, text) });
        }
      }

      {
        const rm = p.match(/^\/api\/sessions\/([^/]+)\/reconcile$/);
        if (rm) {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          const sessionId = decodeURIComponent(rm[1]);
          if (!core.getSession(sessionId)) return json(res, 404, { error: '会话不存在' });
          // 导出失败是「核对不了」，不是服务端错误：200 + error 让 UI 原样显示
          return json(res, 200, await needRunner().reconcile(sessionId));
        }
      }

      {
        const sm = p.match(/^\/api\/turns\/([^/]+)\/summary$/);
        if (sm) {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          if (!summarizer) return json(res, 400, { error: '摘要未启用' });
          const turnId = decodeURIComponent(sm[1]);
          if (!core.getTurn(turnId)) return json(res, 404, { error: 'Turn 不存在' });
          const b = await readBody(req).catch(() => ({}));
          const turn = await summarizer.summarize(turnId, { force: b.force !== false });
          return json(res, 200, { turn });
        }
      }

      {
        const im = p.match(/^\/api\/turns\/([^/]+)\/interrupt$/);
        if (im) {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          const turn = needRunner().interrupt(decodeURIComponent(im[1]));
          if (!turn) return json(res, 404, { error: 'Turn 不存在' });
          return json(res, 200, { turn });
        }
      }

      // 需求查证（1B）：手动触发 / 历史列表
      {
        const vm = p.match(/^\/api\/tasks\/([^/]+)\/(verify|verifications)$/);
        if (vm) {
          const id = decodeURIComponent(vm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (!verifyQueue) return json(res, 400, { error: '查证未启用' });

          if (vm[2] === 'verifications' && req.method === 'GET') {
            return json(res, 200, {
              verification: core.latestVerification(id),
              verifications: core.listVerifications(id, 20)
            });
          }

          if (vm[2] === 'verify' && req.method === 'POST') {
            const b = await readBody(req);
            // 「开启本项目只读查证并查库」：老项目不动，由用户在这一张卡上显式开启。
            // 授权范围 = 项目现有全部源目录；项目没配目录就明确拒绝。
            if (b.enableProject === true) {
              const project = t.project_id
                ? core.getProject(t.project_id)
                : core.findProject(t.project);
              if (!project) return json(res, 400, { error: '任务还没有归属项目' });
              const dirs = (project.dirs || []).map((d) => d.path).filter(Boolean);
              if (!dirs.length) return json(res, 400, { error: '先给项目配一个源目录' });
              core.updateProject(project.id, {
                verify_enabled: true,
                verify_dirs: dirs,
                ...(b.verifyModel !== undefined ? { verify_model: b.verifyModel } : {})
              });
            }
            const r = verifyQueue.enqueue(id, { force: b.force === true, requestedBy: 'manual' });
            const { done, task, project, dirs, snapshot, auth, ...rest } = r;
            if (!r.skipped && done && typeof done.catch === 'function') {
              done.catch(() => { /* runOne 内部已经落 failed */ });
            }
            if (r.skipped && /未开启查证授权/.test(String(r.reason || ''))) {
              return json(res, 403, {
                error: r.reason, queued: false, verification: r.verification || null
              });
            }
            return json(res, r.skipped ? 200 : 202, {
              ...rest,
              queued: !r.skipped,
              verification: r.verification || core.latestVerification(id)
            });
          }
          return json(res, 405, { error: '用 GET /verifications 或 POST /verify' });
        }
      }

      // 1B-0：用户对未决业务取舍的决定。只有用户决定才改 dev_ready。
      {
        const dm = p.match(/^\/api\/verifications\/([^/]+)\/decision$/);
        if (dm && req.method === 'POST') {
          const b = await readBody(req);
          const id = decodeURIComponent(dm[1]);
          const v = core.getVerification(id);
          if (!v) return json(res, 404, { error: '查证不存在' });
          const task = core.getTask(v.task_id);
          if (!task) return json(res, 404, { error: '任务不存在' });
          const project = task.project_id
            ? core.getProject(task.project_id)
            : core.findProject(task.project);
          const auth = authSnapshotFor(core, project);
          const reqNow = project ? requirementHash(task, project, {
            filesDir: core.filesDir, imagesDir: core.imagesDir
          }) : '';
          const srcNow = project ? sourceVersionHash(auth.dirs) : '';
          if (!auth.enabled
            || v.authorization_hash !== auth.hash
            || v.requirement_hash !== reqNow
            || v.source_hash !== srcNow) {
            return json(res, 409, {
              error: '查证结果已过期（需求、工作区或授权已变化），不能据此改动开工状态',
              verification: v, task
            });
          }
          try {
            const r = core.setVerificationDecision(id, b.decision, b.note || '');
            return json(res, 200, r);
          } catch (e) {
            return json(res, 400, { error: e.message });
          }
        }
      }

      // 1B-2：结构化协作意图 / 角色材料预览 / 协作动态
      {
        const cm = p.match(/^\/api\/tasks\/([^/]+)\/(intents|materials|timeline)$/);
        if (cm) {
          const id = decodeURIComponent(cm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (cm[2] === 'intents' && req.method === 'GET') {
            return json(res, 200, { intents: core.listCollaborationIntents(id, 50) });
          }
          if (cm[2] === 'timeline' && req.method === 'GET') {
            return json(res, 200, { items: timelineFor(t) });
          }
          if (cm[2] === 'materials') {
            if (req.method === 'GET') {
              const role = url.searchParams.get('role');
              return json(res, 200, {
                preview: core.latestMaterialPreview(id, role),
                previews: core.listMaterialPreviews(id, 20)
              });
            }
            if (req.method === 'POST') {
              const b = await readBody(req);
              const role = String(b.role || '').trim();
              try {
                const preview = materialFor(t, role);
                const saved = core.saveMaterialPreview({
                  taskId: id, role, body: preview.body, refs: preview.refs, hash: preview.hash
                });
                return json(res, 200, { preview: saved, hash: saved.hash });
              } catch (e) {
                return json(res, 400, { error: e.message });
              }
            }
          }
          return json(res, 405, { error: '方法不支持' });
        }
      }

      // 2A：最小受控审理
      {
        const rm = p.match(/^\/api\/tasks\/([^/]+)\/(reviews|review\/start|review-policies)$/);
        if (rm) {
          const id = decodeURIComponent(rm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (rm[2] === 'reviews' && req.method === 'GET') {
            const cases = core.listReviewCases(id, 50);
            const selected = url.searchParams.get('selected');
            if (selected && !cases.some(r => r.id === selected)) {
              const review = core.getReviewCase(selected);
              if (review?.task_id === id) cases.push(review);
            }
            const policies = core.listReviewPolicies(id);
            return json(res, 200, {
              latest: cases[0] || null, cases, policies,
              readiness: reviewReadiness(core, t, cases, policies)
            });
          }
          if (rm[2] === 'review/start' && req.method === 'POST') {
            const b = await readBody(req);
            try { return json(res, 200, startReview(core, id, b || {})); }
            catch (e) { return json(res, 400, { error: e.message }); }
          }
          if (rm[2] === 'review-policies' && req.method === 'POST') {
            const b = await readBody(req);
            try {
              return json(res, 200, { policy: core.createReviewPolicy({
                taskId: id, autoClose: b.autoClose === true,
                maxRounds: b.maxRounds, maxMinutes: b.maxMinutes, maxCost: b.maxCost,
                requireDiff: b.requireDiff, requireTest: b.requireTest, requireCabinetTest: b.requireCabinetTest,
                acceptance: b.acceptance, acceptanceItems: b.acceptanceItems, allowedActions: b.allowedActions
              }) });
            } catch (e) { return json(res, 400, { error: e.message }); }
          }
          return json(res, 405, { error: '方法不支持' });
        }
        const rp = p.match(/^\/api\/review-policies\/([^/]+)\/revoke$/);
        if (rp && req.method === 'POST') {
          try { return json(res, 200, { policy: core.revokeReviewPolicy(decodeURIComponent(rp[1])) }); }
          catch (e) { return json(res, 400, { error: e.message }); }
        }
        const rd = p.match(/^\/api\/reviews\/([^/]+)\/decision$/);
        if (rd && req.method === 'POST') {
          const b = await readBody(req);
          try { return json(res, 200, { review: decideReview(core, decodeURIComponent(rd[1]), {
            decision: b.decision, note: b.note
          }) }); }
          catch (e) { return json(res, 400, { error: e.message }); }
        }
        const ra = p.match(/^\/api\/reviews\/([^/]+)\/acceptance$/);
        if (ra && req.method === 'POST') {
          const b = await readBody(req);
          return json(res, 200, { review: setReviewAcceptance(core, decodeURIComponent(ra[1]), b) });
        }
      }

      if (p === '/api/decisions/open' && req.method === 'GET') {
        return openListPage(res, 'items',
          buildDecisionInbox(core.listOpenDecisions(200, { all: true })), url);
      }
      if (p === '/api/reviews/open' && req.method === 'GET') {
        return openListPage(res, 'reviews',
          core.listOpenReviewCases(200, { all: true }), url);
      }

      // 2B：任务暂停 / 人工接管 / 恢复
      {
        const rm = p.match(/^\/api\/tasks\/([^/]+)\/runtime$/);
        if (rm && req.method === 'POST') {
          const id = decodeURIComponent(rm[1]);
          const b = await readBody(req);
          try {
            const task = core.setTaskRuntimeState(id, b.state, b.note || '');
            return json(res, 200, { task });
          } catch (e) { return json(res, 400, { error: e.message }); }
        }
      }
      {
        const rr = p.match(/^\/api\/reviews\/([^/]+)\/report$/);
        if (rr && req.method === 'POST') {
          const b = await readBody(req);
          try {
            return json(res, 200, { review: core.reportReviewCase(decodeURIComponent(rr[1]), b) });
          } catch (e) { return json(res, 400, { error: e.message }); }
        }
      }

      // 1C-2：决策卡生命周期与确认后续办
      {
        const dm = p.match(/^\/api\/tasks\/([^/]+)\/decisions$/);
        if (dm) {
          const id = decodeURIComponent(dm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (req.method === 'GET') {
            const decisions = core.listDecisions(id, 50);
            const selected = url.searchParams.get('selected');
            if (selected && !decisions.some(d => d.id === selected)) {
              const decision = core.getDecision(selected);
              if (decision?.task_id === id) decisions.push(decision);
            }
            return json(res, 200, {
              decisions: decisions.map((d) => ({
                ...d,
                handoff: d.handoff_id ? core.getHandoff(d.handoff_id) : null
              }))
            });
          }
          if (req.method === 'POST') {
            const b = await readBody(req);
            const project = t.project_id ? core.getProject(t.project_id) : core.findProject(t.project);
            const auth = project ? authSnapshotFor(core, project) : { enabled: false, hash: '' };
            const hash = project ? requirementHash(t, project, {
              filesDir: core.filesDir, imagesDir: core.imagesDir
            }) : '';
            try {
              const decision = core.createDecision({
                taskId: id, question: b.question, options: b.options,
                evidence: b.evidence || {}, recommendation: b.recommendation,
                targetSessionId: b.targetSessionId,
                requirementHash: hash,
                ...(auth.enabled ? {} : {})
              });
              return json(res, 200, { decision });
            } catch (e) {
              return json(res, e.code === 'ETASKDONE' ? 409 : 400, { error: e.message });
            }
          }
          return json(res, 405, { error: '用 GET 或 POST' });
        }
        const one = p.match(/^\/api\/decisions\/([^/]+)(?:\/(transition|resolve))?$/);
        if (one) {
          const id = decodeURIComponent(one[1]);
          const d = core.getDecision(id);
          if (!d) return json(res, 404, { error: '决策不存在' });
          const action = one[2] || '';
          if (!action && req.method === 'GET') {
            return json(res, 200, {
              decision: { ...d, handoff: d.handoff_id ? core.getHandoff(d.handoff_id) : null }
            });
          }
          if (action === 'transition' && req.method === 'POST') {
            const b = await readBody(req);
            try { return json(res, 200, { decision: core.transitionDecision(id, b.action, b.note) }); }
            catch (e) { return json(res, e.code === 'ETASKDONE' ? 409 : 400, { error: e.message }); }
          }
          if (action === 'resolve' && req.method === 'POST') {
            const b = await readBody(req);
            const result = services.resolveDecision(id, b);
            return json(res, result.status, result.body);
          }
        }
      }

      // 1C-1：固定材料交接（用户手动选择接收 Session）
      {
        const hm = p.match(/^\/api\/tasks\/([^/]+)\/handoffs$/);
        if (hm) {
          const id = decodeURIComponent(hm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (req.method === 'GET') {
            return json(res, 200, { handoffs: core.listHandoffs(id, 50) });
          }
          if (req.method === 'POST') {
            const b = await readBody(req);
            const role = String(b.role || 'review');
            const target = core.getSession(String(b.targetSessionId || ''));
            if (!target) return json(res, 404, { error: '接收 Session 不存在' });
            if (target.task_id !== id) return json(res, 400, { error: '接收 Session 不属于这个任务' });
            if (!runner) return json(res, 400, { error: 'Agent 未启用' });
            // 交接只能发送用户实际预览并确认过的固定材料；缺预览或预览
            // 与当前依据不一致都不能发送，避免“看到的”和“发出去的”不同。
            if (!b.previewId) {
              return json(res, 400, { error: '发送固定材料前必须先生成并确认预览' });
            }
            const saved = core.getMaterialPreview(String(b.previewId));
            if (!saved || saved.task_id !== id) return json(res, 400, { error: '材料预览不存在' });
            if (saved.role !== role) return json(res, 400, { error: '材料角色不匹配' });
            const current = materialFor(t, role);
            if (current.hash !== saved.hash) {
              return json(res, 409, { error: '材料依据已变化，请重新预览再发送', preview: saved });
            }
            const preview = saved;
            const key = crypto.createHash('sha256').update([
              id, role, target.id, target.agent, preview.hash
            ].join('|')).digest('hex');
            const prior = core.getHandoffByKey(key);
            if (prior && prior.status !== 'failed') {
              return json(res, 200, { handoff: prior, queued: false, reason: 'same handoff already exists' });
            }
            const handoff = core.createHandoff({
              taskId: id, role, targetSessionId: target.id, targetAgent: target.agent,
              materialHash: preview.hash, body: preview.body, refs: preview.refs,
              idempotencyKey: key, status: 'created'
            });
            if (!core.claimHandoff(handoff.id)) {
              return json(res, 409, {
                error: '交接正在发送或状态不确定，不能重复发送',
                handoff: core.getHandoff(handoff.id)
              });
            }
            try {
              const started = runner.start({ sessionId: target.id, text: preview.body, raw: true });
              // turn_id 先落库：进程如果死在「已发送、未回执」窗口，重启才能核对。
              core.updateHandoff(handoff.id, { turnId: started.turn.id });
              Promise.resolve(started.done).then((turn) => {
                const delivery = handoffDelivery(turn);
                core.updateHandoff(handoff.id, {
                  status: delivery.status,
                  externalRef: turn && turn.external_ref || null,
                  receipt: delivery.receipt,
                  error: turn && turn.status !== 'completed' ? String(turn.error || '') : '',
                  deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null
                });
              }).catch((e) => {
                core.updateHandoff(handoff.id, {
                  status: 'unknown',
                  error: '投递后未拿到回执：' + String(e.message || e).slice(0, 1800)
                });
              });
              return json(res, 202, { handoff: core.getHandoff(handoff.id), queued: true });
            } catch (e) {
              core.releaseHandoff(handoff.id);
              core.updateHandoff(handoff.id, { status: 'failed', error: String(e.message || e).slice(0, 2000) });
              return json(res, 400, { error: e.message, handoff: core.getHandoff(handoff.id) });
            }
          }
          return json(res, 405, { error: '用 GET 或 POST' });
        }
      }

      // H4：只重试「确认未发送」的交接；sending/unknown/有 turn_id 的 failed 一律拒绝。
      {
        const rm = p.match(/^\/api\/handoffs\/([^/]+)\/retry$/);
        if (rm && req.method === 'POST') {
          const h = core.getHandoff(decodeURIComponent(rm[1]));
          if (!h) return json(res, 404, { error: '交接不存在' });
          if (h.status === 'delivered') return json(res, 200, { handoff: h, queued: false, reason: 'already delivered' });
          // 决策续办：任务结案或决策已失效后不能借交接重试把旧决定再发一次。
          // 审阅 / 自动接力等其它交接没有 decision_id，不受这条限制。
          if (h.refs && h.refs.decision_id) {
            const decision = core.getDecision(h.refs.decision_id);
            const task = core.getTask(h.task_id);
            if (task?.status === 'done') {
              return json(res, 409, {
                error: '任务已完成，不能重试续办旧决策；如需继续，请先重新打开任务',
                handoff: h
              });
            }
            if (!decision || decision.status !== 'resolved') {
              return json(res, 409, {
                error: '决策已失效，不能重试续办；请重新发起决策',
                handoff: h
              });
            }
          }
          if (h.status === 'sending' || h.status === 'unknown' || h.turn_id) {
            return json(res, 409, {
              error: '投递状态不确定，不能自动重发；请人工核对目标 Session',
              handoff: h
            });
          }
          if (!runner) return json(res, 400, { error: 'Agent 未启用' });
          const target = core.getSession(h.target_session_id);
          if (!target) return json(res, 404, { error: '接收 Session 不存在' });
          if (!core.claimHandoff(h.id)) {
            return json(res, 409, {
              error: '交接正在发送或状态不确定，不能重复发送',
              handoff: core.getHandoff(h.id)
            });
          }
          try {
            const started = runner.start({ sessionId: target.id, text: h.body, raw: true });
            core.updateHandoff(h.id, { turnId: started.turn.id, error: '' });
            Promise.resolve(started.done).then((turn) => {
              const delivery = handoffDelivery(turn);
              core.updateHandoff(h.id, {
                status: delivery.status,
                externalRef: turn && turn.external_ref || null,
                receipt: delivery.receipt,
                deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null
              });
            }).catch((e) => {
              core.updateHandoff(h.id, { status: 'unknown', error: String(e.message || e).slice(0, 2000) });
            });
            return json(res, 202, { handoff: core.getHandoff(h.id), queued: true });
          } catch (e) {
            core.releaseHandoff(h.id);
            core.updateHandoff(h.id, { status: 'failed', error: String(e.message || e).slice(0, 2000) });
            return json(res, 400, { error: e.message, handoff: core.getHandoff(h.id) });
          }
        }
      }

      // 真实测试证据：命令 + 退出码 + 日志，必须绑定当前已核验的 Diff。
      {
        const tm = p.match(/^\/api\/tasks\/([^/]+)\/(test-evidence|run-tests)$/);
        if (tm && req.method === 'POST') {
          const id = decodeURIComponent(tm[1]);
          const task = core.getTask(id);
          if (!task) return json(res, 404, { error: '任务不存在' });
          const project = task.project_id ? core.getProject(task.project_id) : core.findProject(task.project);
          const hash = project ? requirementHash(task, project, {
            filesDir: core.filesDir, imagesDir: core.imagesDir
          }) : '';
          const b = await readBody(req);
          try {
            if (tm[2] === 'run-tests') {
              if (!runner?.withWorkspaceTest) return json(res, 503, { error: '本地测试运行器未启用' });
              const artifact = await runProjectTest({
                core, runner, task, project, requirementHash: hash, diffId: b.diffArtifactId
              });
              return json(res, 200, { artifact });
            }
            const artifact = core.recordTestEvidence({
              taskId: id, command: b.command, exitCode: b.exitCode,
              log: b.log || b.content, note: b.note,
              diffArtifactId: b.diffArtifactId, requirementHash: hash
            });
            return json(res, 200, { artifact });
          } catch (e) {
            return json(res, 400, { error: e.message });
          }
        }
      }

      // 1B-1：证据列表 / 内容 / 版本化共识
      {
        const am = p.match(/^\/api\/tasks\/([^/]+)\/(artifacts|context)$/);
        if (am) {
          const id = decodeURIComponent(am[1]);
          if (!core.getTask(id)) return json(res, 404, { error: '任务不存在' });
          if (am[2] === 'artifacts' && req.method === 'GET') {
            return json(res, 200, { artifacts: core.listArtifacts(id) });
          }
          if (am[2] === 'context') {
            if (req.method === 'GET') {
              return json(res, 200, {
                context: core.getTaskContext(id),
                versions: core.listTaskContext(id, 50)
              });
            }
            if (req.method === 'POST' || req.method === 'PUT') {
              const b = await readBody(req);
              try {
                const context = core.saveTaskContext(id, {
                  body: b.body, structured: b.structured, source: b.source || 'manual',
                  requirementHash: b.requirement_hash || '', expectedVersion: b.expectedVersion
                });
                // 「需求共识」在界面上是一块：保存共识就同步需求说明，
                // 避免标题是 vN、正文却还是旧 brief。
                if (b.syncBrief !== false && String(context.body || '').trim()) {
                  core.setBrief(id, context.body, { source: 'user' });
                }
                return json(res, 200, { context });
              } catch (e) {
                if (e.code === 'ECONFLICT') return json(res, 409, { error: e.message });
                throw e;
              }
            }
          }
          return json(res, 405, { error: '方法不支持' });
        }
        const ar = p.match(/^\/api\/artifacts\/([^/]+)$/);
        if (ar && req.method === 'GET') {
          const a = core.getArtifact(decodeURIComponent(ar[1]));
          if (!a) return json(res, 404, { error: '证据不存在' });
          return serveFile(res, core.artifactPath(a.id), a.media_type);
        }
      }

      {
        const flow = p.match(/^\/api\/tasks\/([^/]+)\/(dispatch|review-plan|blind-plan|rework|sign-off|stop|delivery)$/);
        if (flow) {
          const id = decodeURIComponent(flow[1]);
          const action = flow[2];
          const task = core.getTask(id);
          if (!task) return json(res, 404, { error: '任务不存在' });
          if (!autopilot) return json(res, 503, { error: '自动接力服务未启用' });
          if (action === 'delivery' && req.method === 'GET') {
            return json(res, 200, { delivery: autopilot.delivery(id, { file: url.searchParams.get('file') }) });
          }
          if (action === 'delivery' || req.method !== 'POST') return json(res, 405, { error: '方法不支持' });
          if (action === 'stop') { autopilot.stop(id); return json(res, 200, { stopped: true }); }
          const b = await readBody(req);
          if (action === 'sign-off') return json(res, 200, autopilot.signOff(id, b?.acknowledgedDeliveryId));
          if (action === 'review-plan') {
            try {
              autopilot.reviewPlan(id, b || {});
            } catch (e) {
              return json(res, 400, { error: e.message });
            }
          } else if (action === 'blind-plan') {
            try {
              autopilot.blindPlan(id, b || {});
            } catch (e) {
              return json(res, 400, { error: e.message });
            }
          } else if (action === 'dispatch') {
            const classified = b.fastTrack === true && queue && task.classify_state !== 'done'
              ? () => queue.enqueue(id, { keepProject: true }) : () => queue?.pendingTask?.(id);
            autopilot.dispatch(id, { ...b, classified });
          } else autopilot.rework(id, b);
          return json(res, 202, { queued: true });
        }
      }

      // 单条任务 + 它的对话 + 最近一次查证
      {
        const dm = p.match(/^\/api\/tasks\/([^/]+)$/);
        if (dm && req.method === 'GET') {
          const id = decodeURIComponent(dm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          const cv = currentVerification(t);
          return json(res, 200, {
            task: { ...t, live_state: autopilot?.liveState(id) || null },
            messages: core.listMessages(id),
            verification: cv.verification,
            verification_current: cv.current,
            delivery: autopilot?.delivery(id, { task: t }) || null,
            plan_review: autopilot?.planReview(id) || null,
            plan_synthesis: autopilot?.planSynthesis(id) || null
          });
        }
      }

      // 生成 / 重生成需求说明
      if (p === '/api/brief' && req.method === 'POST') {
        if (!queue) return json(res, 400, { error: '模型未启用' });
        const b = await readBody(req);
        const t = core.getTask(b.taskId);
        if (!t) return json(res, 404, { error: '任务不存在' });

        const cv = currentVerification(t);
        const verification = cv.valid || null;
        const latest = core.latestVerification(t.id);
        // 用户手改过的说明，不覆盖；自动稿只要比最近一次查证旧就刷新，
        // 即使最近一次已经过期 —— 过期事实不能继续留在 Brief 里。
        // 只在「最近一次查证比 Brief 新」时刷新自动稿。不要在 current=false
        // 时无条件刷新：失败/过期结果不会再产生新 finished_at，否则每次打开
        // Brief 都会重新生成一次，形成空转。
        const staleAuto = !!(t.brief && t.brief_source === 'auto'
          && latest && latest.finished_at
          && String(t.brief_at || '') < String(latest.finished_at));
        if (t.brief && b.force !== true && !staleAuto) {
          return json(res, 200, {
            brief: t.brief, brief_at: t.brief_at, brief_source: t.brief_source, cached: true
          });
        }

        const project = t.project_id
          ? core.getProject(t.project_id)
          : core.listProjects().find((x) => x.name === t.project);

        // 老版本靠 task.messages 拿上下文，现在单独查最近几条
        const briefTask = { ...t, messages: core.recentMessages(t.id, 6) };
        const briefBefore = { at: t.brief_at, source: t.brief_source, text: t.brief };

        const writer = createBriefWriter({
          ...opts,
          imagesDir: core.imagesDir,
          filesDir: core.filesDir,
          mode: core.loadSettings().backend,
          model: core.loadSettings().model
        });

        try {
          const r = await writer.write({ task: briefTask, project, verification });
          // 生成期间用户手改了 Brief：以用户版本为准，自动稿不能覆盖。
          const now = core.getTask(t.id);
          if (now.brief_source === 'user'
            && (now.brief_at !== briefBefore.at || now.brief !== briefBefore.text)) {
            return json(res, 200, {
              brief: now.brief, brief_at: now.brief_at, brief_source: now.brief_source,
              cached: true, conflict: true
            });
          }
          const updated = core.setBrief(t.id, r.brief, { source: 'auto' });
          // 用户明确点了「重新生成」：顺手推进一版需求共识，保证概览/审理
          // 预填读到的是同一份正文。自动过期刷新不写，避免版本空转。
          let context = null;
          if (b.force === true && String(r.brief || '').trim()) {
            const cur = core.getTaskContext(t.id);
            try {
              context = core.saveTaskContext(t.id, {
                body: r.brief,
                expectedVersion: cur ? cur.version : 0,
                source: 'brief',
                requirementHash: project ? requirementHash(t, project, {
                  filesDir: core.filesDir, imagesDir: core.imagesDir
                }) : ''
              });
            } catch { /* 并发更新过共识时，保留已生成的需求说明 */ }
          }
          return json(res, 200, {
            brief: updated.brief, brief_at: updated.brief_at, from: r.backend,
            context
          });
        } catch (e) {
          return json(res, 500, { error: '生成失败：' + String(e.message || e).slice(0, 200) });
        }
      }

      // 手改保存
      if (p === '/api/brief' && (req.method === 'PUT' || req.method === 'PATCH')) {
        const b = await readBody(req);
        const t = core.setBrief(b.taskId, b.brief);
        return json(res, 200, { brief: t.brief, brief_at: t.brief_at });
      }

      // 「整理需求共识并开工」：原文 + 快速澄清 + 仓库查证 → 需求说明，
      // 同时落成 task_context 新版本、清空 dev_gaps、放行 dev_ready。
      {
        const cm = p.match(/^\/api\/tasks\/([^/]+)\/consensus$/);
        if (cm && req.method === 'POST') {
          const id = decodeURIComponent(cm[1]);
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          if (t.merged_into || t.archived_at) return json(res, 400, { error: '已合并 / 已归档的任务不能整理' });
          const b = await readBody(req);
          const project = t.project_id ? core.getProject(t.project_id) : core.findProject(t.project);
          const verification = currentVerification(t).valid || null;
          const clarifications = core.listMessages(id)
            .filter((m) => m.role === 'user' && String(m.text || '').trim())
            .map((m) => String(m.text).trim())
            .slice(-12);
          const writer = createBriefWriter({
            ...opts,
            imagesDir: core.imagesDir,
            filesDir: core.filesDir,
            mode: core.loadSettings().backend,
            model: core.loadSettings().model
          });
          try {
            const r = await writer.write({
              task: { ...t, messages: core.recentMessages(id, 8) },
              project,
              verification,
              clarifications
            });
            const saved = core.setBrief(id, r.brief, { source: 'auto' });
            const ctx = core.getTaskContext(id);
            const hash = project ? requirementHash(t, project, {
              filesDir: core.filesDir, imagesDir: core.imagesDir
            }) : '';
            const context = core.saveTaskContext(id, {
              body: r.brief,
              expectedVersion: ctx ? ctx.version : 0,
              source: 'consensus',
              requirementHash: hash
            });
            const updated = core.patch(id, { dev_ready: true, dev_gaps: [] });
            return json(res, 200, {
              brief: saved.brief, brief_at: saved.brief_at, context, task: updated
            });
          } catch (e) {
            return json(res, 500, { error: '整理失败：' + String(e.message || e).slice(0, 200) });
          }
        }
      }

      if (p === '/api/chat' && req.method === 'POST') {
        if (!queue) return json(res, 400, { error: '模型未启用' });
        const b = await readBody(req);
        const result = await services.replyToTask(b);
        return json(res, result.status, result.body);
      }

      if (p === '/api/chat/clear' && req.method === 'POST') {
        const b = await readBody(req);
        return json(res, 200, { task: core.clearMessages(b.taskId) });
      }

      const m = p.match(/^\/api\/tasks\/([^/]+)(\/(?:move|reclassify))?$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const action = m[2] || '';

        if (action === '/move') {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          const b = await readBody(req);
          return json(res, 200, core.move(id, b.status, b.completion_override_note));
        }

        if (action === '/reclassify') {
          if (req.method !== 'POST') return json(res, 405, { error: '用 POST' });
          if (!queue) return json(res, 400, { error: '分类未启用' });
          const t = core.getTask(id);
          if (!t) return json(res, 404, { error: '任务不存在' });
          // 已经在跑就别重复排队，否则同一条会被连续判好几次
          if (t.classify_state === 'pending') {
            return json(res, 200, { queued: false, reason: 'already running', task: t });
          }
          queue.enqueue(id).catch(() => { /* runOne 内部已经落了 failed，这里不重复报 */ });
          return json(res, 200, { queued: true });
        }

        // 以下三个只对「任务本体」生效，带子路径的一律不进来
        if (req.method === 'PATCH' || req.method === 'PUT') {
          const b = await readBody(req);
          // classify_* 是分类引擎自己的状态位，不接受外部写。
          // 尤其是 classify_state='pending'：以前能写进去，但写进去不会触发分类，
          // 只会把卡片永远钉在「判断中…」（实测过）。要重判走 /reclassify。
          const body = { ...b };
          for (const k of ['classify_state', 'classify_reason', 'classify_model']) delete body[k];
          if ('auto_review_session_id' in body) {
            const sid = String(body.auto_review_session_id || '').trim();
            if (sid) {
              const target = core.getSession(sid);
              if (!target) return json(res, 400, { error: '自动送审目标 Session 不存在' });
              if (target.task_id !== id) return json(res, 400, { error: '自动送审目标不属于这个任务' });
              if (target.role !== 'review' || (target.agent !== 'codex' && !target.read_only)) {
                return json(res, 400, { error: '自动送审目标必须是具备只读沙箱的审阅会话' });
              }
              body.auto_review_session_id = sid;
            } else {
              body.auto_review_session_id = null;
            }
          }
          const updated = core.patch(id, body);
          if (body.autopilot === false) autopilot?.stopChain(id);
          if (Object.hasOwn(body, 'verify_auto') && verifyQueue) {
            const project = updated.project_id ? core.getProject(updated.project_id) : core.findProject(updated.project);
            if (shouldVerify(updated, project)) {
              try {
                const queued = verifyQueue.enqueue(id);
                queued.done?.catch(() => {});
              } catch (err) { console.warn('[task-inbox] 自动查证排队失败：' + err.message); }
            }
          }
          return json(res, 200, updated);
        }

        if (req.method === 'DELETE') {
          try {
            const t = core.remove(id);
            // 顺手清掉的附件个数返回给前端，好显示「已删除，同时清掉 2 个附件」
            return json(res, 200, { ...t, attachments_removed: (t.removedFiles || []).length });
          } catch (e) {
            // 运行中的 Agent 还拿着这个任务的工作目录和外部 Session。
            // 删库不会杀它，只会让用户失去停止入口 —— 明确拒绝。
            if (/还有 Agent 正在执行/.test(String(e.message || ''))) {
              throw new HttpError(409, e.message);
            }
            throw e;
          }
        }
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    } catch (e) {
      // 自己抛的 HttpError 带状态码（413/400），其余当 400 处理
      const status = e instanceof HttpError ? e.status : e.code === 'EREVIEW' ? 409 : 400;
      json(res, status, { error: e instanceof Error ? e.message : String(e),
        ...(e.code === 'EREVIEW' ? { code: e.code } : {}) });
    }
  };

  // 端口实际监听成功后才确定（可能发生过 46001→46002 回退）。Host/Origin
  // 校验必须跟着实际端口走，不能用启动时的首选端口一直卡着。
  handle.setPort = (port) => { listenPort = Number(port) || 0; };
  return handle;
}

// 起服务。返回 { server, port } 或 null（所有端口都被占）
export function start(core, opts = {}) {
  const preferred = opts.port || DEFAULT_PORT;
  // 分类的 onDone 和查证的 onDone 不是同一个回调；不能把 opts.onDone
  // 原样传给查证队列，否则查证完成会拿一个 verification 去调分类监听者。
  const verifyOpts = { ...opts };
  delete verifyOpts.onDone;
  // 角色默认里的「查证模型」作为兜底：项目 verify_model / default_model 仍优先，
  // 都没有时才用全局 role_defaults.verification.model。
  if (!verifyOpts.resolveModel) {
    verifyOpts.resolveModel = (project) => core.resolveRoleDefaults(project, 'verification').model;
  }
  const verifyQueue = opts.verifyQueue || createVerificationQueue(core, verifyOpts);
  const classifyOpts = {
    ...opts,
    onDone: (t) => {
      // 先把分类完成交给原来的监听者（桌面通知 / 测试），再决定要不要查仓库。
      try { if (typeof opts.onDone === 'function') opts.onDone(t); } catch { /* 监听器失败不影响查证 */ }
      if (!t || !verifyQueue) return;
      try {
        const project = t.project_id
          ? core.getProject(t.project_id)
          : core.findProject(t.project);
        if (!shouldVerify(t, project)) return;
        // 自动查证不阻塞分类；结果落库后由前端轮询拿到。
        const r = verifyQueue.enqueue(t.id);
        if (r && r.done && typeof r.done.catch === 'function') r.done.catch(() => {});
      } catch (e) {
        console.warn('[task-inbox] 自动查证排队失败：' + String(e.message || e).slice(0, 200));
      }
    }
  };
  const queue = opts.queue || createClassifyQueue(core, classifyOpts);
  let autopilot;
  // 服务启动时先把上次没跑完的 Turn 收成 unknown，再后台核对。
  // 必须在 listen 之前做：先让端口可用、再标状态，会有一段「页面能打开、
  // 但卡片显示 running」的假运行窗口。
  const runner = opts.runner || createAgentRunner({
    core,
    dataDir: core.dataDir,
    adapters: opts.adapters,
    timeoutMs: opts.agentTimeoutMs,
    onProgress: event => autopilot?.agentProgress(event)
  });
  autopilot = createAutopilot({ core, runner, verifyQueue,
    currentVerification: task => currentVerificationFor(core, task),
    reviewMaterial: (task, turnId) => materialForTask(core, task, 'review', turnId) });
  const recoveredTurns = runner.recover();
  // 能力登记是观测事实，不阻塞启动；失败标 unknown 即可。
  Promise.resolve(runner.listCapabilities?.()).then((list) => {
    for (const c of list || []) {
      try { core.saveAgentCapability({ ...c, source: 'startup' }); } catch { /* 记不上不影响运行 */ }
    }
  }).catch(() => {});
  // 上次退出时还没跑完的查证不能留成 pending —— 否则同一版本会一直被去重挡住。
  const recoveredVerifications = core.recoverOpenVerifications();
  // 先让 runner 收 Turn，再核对 Handoff：sending/failed+turn 只能按回执收口，
  // 不能在这里重新发送。
  const recoveredHandoffs = core.recoverHandoffs();
  // Turn 结束自动摘要。测试/桌面冒烟可以显式 summarize:false，避免假 Turn 也去调模型。
  const summarizer = opts.summarize === false
    ? null
    : (opts.summarizer || createTurnSummarizer({ core, backend: opts.summaryBackend }));
  const offSummary = summarizer
    ? core.onTurnFinished(({ turn }) => {
      if (!turn) return;
      summarizer.summarize(turn.id).catch((e) => {
        console.warn('[task-inbox] Turn 摘要失败：' + String(e.message || e).slice(0, 200));
      });
    })
    : () => {};
  const offIntent = core.onTurnFinished(({ turn, session, task }) => {
    if (!turn || !task) return;
    const allowed = core.listArtifacts(task.id, 500).map((a) => a.id);
    const parsed = parseCollaborationProtocol(turn.result_text, { allowedArtifactIds: allowed });
    if (parsed.state === 'absent') return;
    try {
      core.addCollaborationIntent({
        taskId: task.id, sessionId: session?.id, turnId: turn.id,
        protocolVersion: parsed.intent?.protocolVersion,
        outcome: parsed.intent?.outcome,
        summary: parsed.intent?.summary,
        artifactRefs: parsed.intent?.artifactRefs,
        unresolved: parsed.intent?.unresolved,
        nextAction: parsed.intent?.nextAction,
        rawText: turn.result_text,
        state: parsed.state, errors: parsed.errors
      });
    } catch (e) {
      console.warn('[task-inbox] 协作意图落库失败：' + String(e.message || e).slice(0, 200));
    }
  });
  const offAutoReview = core.onTurnFinished((event) => {
    queueMicrotask(() => {
      try { autopilot.turnFinished(event); }
      catch (e) { console.warn('[task-inbox] 自动接力失败：' + String(e.message || e).slice(0, 200)); }
    });
  });
  const stopSummary = () => {
    try { offSummary(); } catch { /* 已解绑 */ }
    try { offIntent(); } catch { /* 已解绑 */ }
    try { offAutoReview(); } catch { /* 已解绑 */ }
    return autopilot.close();
  };
  const services = createTaskServices(core, { ...opts, queue, runner, autopilot });
  const feishuBridge = createFeishuBridge({ core, queue, autopilot, services, runner,
    transportFactory: opts.transportFactory, transport: opts.transport, log: opts.log });
  const handler = createHandler(core, { ...opts, queue, runner, verifyQueue, summarizer, autopilot, services, feishuBridge });
  const portQueue = opts.ports || [preferred, ...FALLBACK_PORTS.filter((x) => x !== preferred)];

  return new Promise((resolve) => {
    const tryNext = (i) => {
      if (i >= portQueue.length) { feishuBridge.stop(); return resolve(null); }
      const p = portQueue[i];
      const s = http.createServer((req, res) => { handler(req, res).catch(() => {}); });
      s.once('error', (e) => {
        if (e && e.code === 'EADDRINUSE') return tryNext(i + 1);
        feishuBridge.stop();
        resolve(null);
      });
      s.listen(p, '127.0.0.1', () => {
        const port = s.address().port;
        handler.setPort(port);
        s.once('close', () => { feishuBridge.stop(); });
        feishuBridge.reload();
        resolve({
          server: s, port, queue, verifyQueue, runner, summarizer, stopSummary, feishuBridge,
          recoveredTurns, recoveredVerifications, recoveredHandoffs
        });
      });
    };
    tryNext(0);
  });
}

// ---------- 命令行入口 ----------
//
// 入口只把参数交给 runtime.mjs：锁、初始化、归档扫描、恢复和退出顺序
// 都在 Runtime 里，Node 独立模式与 Electron 桌面模式共用同一份。

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const { main } = await import('./runtime.mjs');
    await main(process.argv, {
      acquireDataLock,
      start,
      DEFAULT_DATA_DIR,
      DEFAULT_PORT,
      FALLBACK_PORTS,
      buildInfo
    });
  } catch (e) {
    console.error('[task-inbox] ' + e.message);
    process.exit(1);
  }
}
