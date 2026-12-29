// test-lock.mjs —— 数据目录锁的原子性与所有权
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireDataLock } from './server.mjs';
import { createSuite, mkTmp, rmDir } from './test-helpers.mjs';

const tmp = mkTmp('ti-lock-');
const { ok, throws, done } = createSuite();
const lockFile = path.join(tmp, 'server.lock');
const readLock = () => { try { return JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { return null; } };
const writeLock = (obj) => fs.writeFileSync(lockFile, JSON.stringify(obj) + '\n');

// 1-2. 正常抢锁与同目录互斥
const first = acquireDataLock(tmp);
const info1 = readLock();
ok('抢锁后文件存在', !!info1);
ok('锁里记录了自己的 pid', info1?.pid === process.pid, JSON.stringify(info1));
ok('锁里有唯一所有权 id', !!info1?.id);
ok('返回值带同一个 id', first.id === info1?.id);
const secondErr = throws('第二个实例被拒（ELOCKED）', () => acquireDataLock(tmp));
ok('错误码为 ELOCKED', secondErr?.code === 'ELOCKED', secondErr?.message);

// 3. 释放只删自己的锁
first.release();
writeLock({ pid: process.pid, id: 'someone-else', started_at: new Date().toISOString() });
first.release();
ok('重复 release 不报错', true);
ok('不是自己的锁不会被删掉', fs.existsSync(lockFile) && readLock()?.id === 'someone-else');

// 4-6. 过期锁、坏锁回收与无残留
writeLock({ pid: 99999999, id: 'dead', started_at: '2025-01-01T00:00:00.000Z' });
const reclaimed = acquireDataLock(tmp);
ok('过期锁可以回收', !!reclaimed?.id);
ok('回收后写入的是新所有者', readLock()?.pid === process.pid);
reclaimed.release();
ok('回收者释放后锁文件消失', !fs.existsSync(lockFile));

fs.writeFileSync(lockFile, 'not-json');
const broken = acquireDataLock(tmp);
ok('坏锁文件可以回收', !!broken?.id);
broken.release();
const leftovers = fs.readdirSync(tmp).filter((n) => n.includes('.stale-'));
ok('回收后没有残留 stale 文件', leftovers.length === 0, leftovers.join(','));

// 7-8. 多进程并发抢锁与并发回收过期锁
const serverUrl = new URL('./server.mjs', import.meta.url).href;
const raceProcesses = (holdMs) => {
  const script = `const { acquireDataLock } = await import(${JSON.stringify(serverUrl)});`
    + ` try { const l = acquireDataLock(process.argv[1]); console.log("OK"); setTimeout(() => l.release(), ${holdMs}); }`
    + ` catch (e) { console.log(e.code || "ERR"); }`;
  const runOne = () => new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script, tmp], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    c.stdout.on('data', (d) => { out += String(d); });
    c.on('exit', () => resolve(out.trim()));
  });
  return Promise.all(Array.from({ length: 6 }, runOne));
};

let allOk = true, allLocked = true, clean = true;
const seen = [];
for (let round = 0; round < 3; round++) {
  const res = await raceProcesses(800);
  seen.push(res.join(','));
  if (res.filter((r) => r === 'OK').length !== 1) allOk = false;
  if (res.filter((r) => r === 'ELOCKED').length !== res.length - 1) allLocked = false;
  if (fs.existsSync(lockFile)) clean = false;
  await delay(120);
}
ok('连续 3 轮 6 进程抢锁都只有一个成功', allOk, seen.join(' | '));
ok('其余进程每轮都被 ELOCKED 拒绝', allLocked, seen.join(' | '));
ok('每轮竞争结束后没有残留锁', clean);

writeLock({ pid: 99999999, id: 'dead-race', started_at: '2025-01-01T00:00:00.000Z' });
const deadRes = await raceProcesses(500);
ok('6 进程同时回收过期锁只有一个成功', deadRes.filter((r) => r === 'OK').length === 1, deadRes.join(','));
ok('回收竞争者其余都被 ELOCKED 拒绝', deadRes.filter((r) => r === 'ELOCKED').length === deadRes.length - 1, deadRes.join(','));
ok('过期锁竞争结束后没有残留锁', !fs.existsSync(lockFile));

done(() => rmDir(tmp));
