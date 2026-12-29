import { createCore } from './core.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class RuntimeError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const loadServer = (opts) => (opts.server ? opts.server : import('./server.mjs'));
export const resolveDataDir = (server, env = process.env) => env.TASK_INBOX_DATA || server.DEFAULT_DATA_DIR;

export async function openRuntime(opts = {}) {
  const server = await loadServer(opts);
  const { acquireDataLock, start, DEFAULT_PORT, FALLBACK_PORTS } = server;
  const log = opts.log === false ? () => {} : (opts.log || console.log);
  const dataDir = opts.dataDir || resolveDataDir(server);
  const port = opts.port || DEFAULT_PORT;

  const lock = acquireDataLock(dataDir);
  const core = createCore(dataDir);
  let started = null;
  let closed = false;

  const releaseLock = () => { try { lock.release(); } catch {} };
  const stop = async () => {
    if (closed) return;
    closed = true;
    try { started?.server.close(); } catch {}
    try { await started?.feishuBridge?.stop(); } catch {}
    try { started?.stopSummary?.(); } catch {}
    try { await started?.verifyQueue?.close(); } catch {}
    try { await started?.runner?.close(); } catch {}
    try { core.close(); } catch {}
    releaseLock();
  };

  try {
    const initResult = core.init();
    const mg = initResult.migration;
    if (mg?.migrated) {
      log(`[task-inbox] 已从 tasks.json 迁移：${mg.tasks} 个任务 / ${mg.messages} 条消息 / ${mg.projects} 个项目`
        + (mg.backup ? '，原文件改名为 ' + String(mg.backup).split(/[\\/]/).pop() : ''));
    } else if (mg?.reason && !/没有 tasks\.json/.test(mg.reason)) {
      log('[task-inbox] 迁移跳过：' + mg.reason);
    }
    if (initResult.revived) {
      log(`[task-inbox] ${initResult.revived} 条任务的判断被上次退出打断，已标成失败，可以重新判断`);
    }

    try {
      const archived = core.archiveStale(core.loadSettings().archive_after_days);
      if (archived) log(`[task-inbox] 已归档 ${archived} 条超期的已完成任务`);
    } catch (e) { log('[task-inbox] 归档扫描失败：' + e.message); }

    let authToken = opts.authToken || '';
    let webAuthFile = null;
    if (opts.webAuth) {
      webAuthFile = path.join(dataDir, 'web-auth.token');
      try { fs.writeFileSync(webAuthFile, crypto.randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
      const stat = fs.lstatSync(webAuthFile);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new RuntimeError('Web 密码文件必须是普通文件', 'EAUTH');
      if (process.platform !== 'win32') fs.chmodSync(webAuthFile, 0o600);
      authToken = fs.readFileSync(webAuthFile, 'utf8').trim();
      if (!/^[a-f0-9]{64}$/.test(authToken)) throw new RuntimeError('Web 密码文件损坏；请停止服务后重新生成', 'EAUTH');
    }

    started = await start(core, { port, ...opts.startOptions, authToken, webAuth: !!opts.webAuth });
    if (!started) throw new RuntimeError('端口都被占用了：' + [port, ...FALLBACK_PORTS].join(', '), 'EPORTS');

    return {
      dataDir, webAuthFile, core, port: started.port,
      url: 'http://127.0.0.1:' + started.port,
      started, initResult, recoveredTurns: started.recoveredTurns, stop, releaseLock
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

export async function main(argv = process.argv, server) {
  const sm = await loadServer({ server });
  const i = argv.indexOf('--port');
  const port = i > -1 ? Number(argv[i + 1]) : sm.DEFAULT_PORT;
  const rt = await openRuntime({ port, server: sm, webAuth: true });
  process.on('exit', rt.releaseLock);

  console.log(`[task-inbox] 已启动  v${sm.buildInfo().version}  pid ${process.pid}`);
  console.log(`  看板：${rt.url}/\n  随手记：${rt.url}/quick\n  数据：${rt.core.dbFile}`);
  console.log(`  Web 登录用户名：cabinet；密码文件：${rt.webAuthFile}`);
  if (rt.recoveredTurns) {
    console.log(`[task-inbox] ${rt.recoveredTurns} 轮 Agent 执行被上次退出打断，已标成待核对`);
  }

  const stop = async () => { await rt.stop(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return rt;
}
