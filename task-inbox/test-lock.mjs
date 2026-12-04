// test-lock.mjs —— 数据目录锁的原子性与所有权
//
// D1A Instance Contract 的最小验证：
//   - 抢锁必须原子（先检查再写会有两个实例同时成功的窗口）
//   - 过期锁可以安全回收，但只能回收确认已死的那个
//   - 释放只删自己写的锁，不能把别人刚建的锁删掉
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { acquireDataLock } from './server.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-lock-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const lockFile = path.join(tmp, 'server.lock');
const readLock = () => {
  try { return JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { return null; }
};
const writeLock = (obj) => fs.writeFileSync(lockFile, JSON.stringify(obj) + '\n');

// 1. 正常抢锁
const first = acquireDataLock(tmp);
const info1 = readLock();
ok('抢锁后文件存在', !!info1);
ok('锁里记录了自己的 pid', info1 && info1.pid === process.pid, JSON.stringify(info1));
ok('锁里有唯一所有权 id', !!(info1 && info1.id));
ok('返回值带同一个 id', first.id === (info1 && info1.id));

// 2. 同目录第二个实例被拒
let secondErr = null;
try { acquireDataLock(tmp); } catch (e) { secondErr = e; }
ok('第二个实例被拒（ELOCKED）', !!secondErr && secondErr.code === 'ELOCKED', secondErr && secondErr.message);

// 3. 释放只删自己的锁：锁被别的实例覆盖后，旧持有者不能删掉它
first.release();
writeLock({ pid: process.pid, id: 'someone-else', started_at: new Date().toISOString() });
first.release();   // 重复调用
ok('重复 release 不报错', true);
ok('不是自己的锁不会被删掉', fs.existsSync(lockFile) && (readLock() || {}).id === 'someone-else');

// 4. 过期锁（进程已死）可以回收
writeLock({ pid: 99999999, id: 'dead', started_at: '2025-01-01T00:00:00.000Z' });
let reclaimed = null;
try { reclaimed = acquireDataLock(tmp); } catch (e) { reclaimed = e; }
ok('过期锁可以回收', !!(reclaimed && reclaimed.id), String(reclaimed));
if (reclaimed && reclaimed.id) {
  ok('回收后写入的是新所有者', (readLock() || {}).pid === process.pid);
  reclaimed.release();
  ok('回收者释放后锁文件消失', !fs.existsSync(lockFile));
}

// 5. 坏锁文件（JSON 损坏）按过期锁处理
fs.writeFileSync(lockFile, 'not-json');
const broken = acquireDataLock(tmp);
ok('坏锁文件可以回收', !!(broken && broken.id));
broken.release();

// 6. 回收过程不留 .stale-* 垃圾
const leftovers = fs.readdirSync(tmp).filter((n) => n.includes('.stale-'));
ok('回收后没有残留 stale 文件', leftovers.length === 0, leftovers.join(','));

// 7. 多进程同时抢锁：只能有一个成功（顺序启动测不出并发窗口）
{
  const { spawn } = await import('node:child_process');
  const serverUrl = new URL('./server.mjs', import.meta.url).href;
  const script = 'const { acquireDataLock } = await import(' + JSON.stringify(serverUrl) + ');'
    + ' const dir = process.argv[1];'
    + ' try { const l = acquireDataLock(dir); console.log("OK"); setTimeout(() => { l.release(); }, 800); }'
    + ' catch (e) { console.log(e.code || "ERR"); }';
  const runOne = () => new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script, tmp], {
      stdio: ['ignore', 'pipe', 'ignore']
    });
    let out = '';
    c.stdout.on('data', (d) => { out += String(d); });
    c.on('exit', () => resolve(out.trim()));
  });
  // 单轮可能撞不上；连续多轮覆盖「文件已创建但内容未写完」的窗口。
  let allOk = true, allLocked = true, clean = true;
  const seen = [];
  for (let round = 0; round < 3; round++) {
    const results = await Promise.all(Array.from({ length: 6 }, runOne));
    seen.push(results.join(','));
    if (results.filter((r) => r === 'OK').length !== 1) allOk = false;
    if (results.filter((r) => r === 'ELOCKED').length !== results.length - 1) allLocked = false;
    if (fs.existsSync(lockFile)) clean = false;
    await new Promise((r) => setTimeout(r, 120));
  }
  ok('连续 3 轮 6 进程抢锁都只有一个成功', allOk, seen.join(' | '));
  ok('其余进程每轮都被 ELOCKED 拒绝', allLocked, seen.join(' | '));
  ok('每轮竞争结束后没有残留锁', clean);
}

// 8. 两个以上进程同时回收同一把过期锁：只能有一个成功
{
  const { spawn } = await import('node:child_process');
  const serverUrl = new URL('./server.mjs', import.meta.url).href;
  const script = 'const { acquireDataLock } = await import(' + JSON.stringify(serverUrl) + ');'
    + ' const dir = process.argv[1];'
    + ' try { const l = acquireDataLock(dir); console.log("OK"); setTimeout(() => { l.release(); }, 500); }'
    + ' catch (e) { console.log(e.code || "ERR"); }';
  const runOne = () => new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script, tmp], {
      stdio: ['ignore', 'pipe', 'ignore']
    });
    let out = '';
    c.stdout.on('data', (d) => { out += String(d); });
    c.on('exit', () => resolve(out.trim()));
  });
  writeLock({ pid: 99999999, id: 'dead-race', started_at: '2025-01-01T00:00:00.000Z' });
  const results = await Promise.all(Array.from({ length: 6 }, runOne));
  ok('6 进程同时回收过期锁只有一个成功', results.filter((r) => r === 'OK').length === 1, results.join(','));
  ok('回收竞争者其余都被 ELOCKED 拒绝', results.filter((r) => r === 'ELOCKED').length === results.length - 1, results.join(','));
  ok('过期锁竞争结束后没有残留锁', !fs.existsSync(lockFile));
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

console.log(`\n${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
