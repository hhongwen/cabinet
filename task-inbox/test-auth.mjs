// test-auth.mjs —— 桌面模式与独立 Web 模式的本地接口认证
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createHandler } from './server.mjs';
import { openRuntime } from './runtime.mjs';
import { createSuite, openCore, startTestServer } from './test-helpers.mjs';

const { ok, done } = createSuite();
const { tmp, core, cleanup } = openCore('ti-auth-');
const TOKEN = 'test-token-123';
const handler = createHandler(core, { authToken: TOKEN, port: 46200 });
const SID = crypto.createHash('sha256').update('cabinet-cookie:' + TOKEN).digest('hex').slice(0, 32);
const srv = await startTestServer(handler, 46200);

const get = (pathname, headers = {}) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port: 46200, path: pathname, headers }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
  });
  req.on('error', () => resolve({ status: null, headers: {} }));
});

const withHeader = await get('/api/ping', { 'x-cabinet-token': TOKEN });
ok('Header 凭据可以读 /api/ping', withHeader.status === 200);
ok('Header 认证后下发 HttpOnly Cookie',
  /cabinet_sid=/.test(String(withHeader.headers['set-cookie'] || ''))
  && /HttpOnly/i.test(String(withHeader.headers['set-cookie'] || '')),
  String(withHeader.headers['set-cookie'] || 'none'));

for (const [label, pathname, headers, expected] of [
  ['未带凭据不能读 /api/ping', '/api/ping', {}, 401],
  ['Cookie 凭据可以读 /api/ping', '/api/ping', { cookie: 'cabinet_sid=' + SID }, 200],
  ['错误凭据被拒', '/api/ping', { 'x-cabinet-token': 'wrong' }, 401],
  ['URL 里的凭据无效（?t= 已移除）', '/api/ping?t=' + TOKEN, {}, 401],
  ['未带凭据不能读 /api/state', '/api/state', {}, 401],
  ['Host 不匹配时拒绝（DNS rebinding）', '/api/ping', { 'x-cabinet-token': TOKEN, host: 'evil.example:46200' }, 403],
  ['Origin 不匹配时拒绝（跨站请求）', '/api/ping', { 'x-cabinet-token': TOKEN, origin: 'http://evil.example' }, 403],
  ['本机 Origin 正常放行', '/api/ping', { 'x-cabinet-token': TOKEN, origin: 'http://127.0.0.1:46200' }, 200],
  ['未带凭据不能读图片/附件', '/images/x.png', {}, 403],
  ['Cookie 可以读图片', '/images/x.png', { cookie: 'cabinet_sid=' + SID }, 404]
]) {
  const r = await get(pathname, headers);
  ok(label, r.status === expected, String(r.status));
}

handler.setPort(46201);
for (const [label, headers, expected] of [
  ['回退后旧端口 Host 不再放行', { 'x-cabinet-token': TOKEN, host: '127.0.0.1:46200' }, 403],
  ['回退后新端口 Host 放行', { 'x-cabinet-token': TOKEN, host: '127.0.0.1:46201' }, 200],
  ['回退后新端口 Origin 放行', { 'x-cabinet-token': TOKEN, host: '127.0.0.1:46201', origin: 'http://127.0.0.1:46201' }, 200]
]) ok(label, (await get('/api/ping', headers)).status === expected);
handler.setPort(46200);

const page = await get('/');
ok('页面本身可以匿名加载（否则窗口打不开）', page.status === 200);
ok('页面带 CSP 头', /default-src/.test(String(page.headers['content-security-policy'] || '')),
  String(page.headers['content-security-policy'] || 'none'));

await srv.close();
core.close();

const web = await openRuntime({
  dataDir: tmp, port: 46200, webAuth: true, log: false, startOptions: { ports: [46200], summarize: false }
});
try {
  const password = fs.readFileSync(web.webAuthFile, 'utf8').trim();
  ok('独立 Web 生成高熵本地密码', /^[a-f0-9]{64}$/.test(password));
  if (process.platform !== 'win32') ok('Web 密码文件仅所有者读写', (fs.statSync(web.webAuthFile).mode & 0o777) === 0o600);
  const webPage = await get('/');
  ok('Web 页面要求 Basic 登录', webPage.status === 401 && /Basic/.test(webPage.headers['www-authenticate'] || ''));
  const authorization = 'Basic ' + Buffer.from('cabinet:' + password).toString('base64');
  for (const [label, pathname, headers, expected] of [
    ['Web API 匿名访问被拒', '/api/ping', {}, 401],
    ['公开健康检查不需要凭据', '/healthz', {}, 200],
    ['Web 登录后可读取页面', '/', { authorization }, 200],
    ['Web 登录后 API 可访问', '/api/state', { authorization }, 200]
  ]) ok(label, (await get(pathname, headers)).status === expected);

  const before = web.core.count();
  const post = (headers) => fetch(web.url + '/api/tasks', {
    method: 'POST', headers: { 'content-type': 'text/plain', ...headers },
    body: JSON.stringify({ title: 'Web auth regression fixture', classify: false })
  });
  for (const [label, headers, expected] of [
    ['匿名写入被拒', {}, 401],
    ['跨站写入被拒（即使有凭据）', { authorization, origin: 'http://evil.invalid' }, 403],
    ['同站不同源写入被拒', { authorization, 'sec-fetch-site': 'same-site' }, 403]
  ]) ok(label, (await post(headers)).status === expected);
  ok('被拒绝的请求未创建任务', web.core.count() === before);
  ok('正常认证写入成功', (await post({ authorization })).status === 200 && web.core.count() === before + 1);
} finally {
  await web.stop();
}
done(cleanup);
