import test from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { base, anonFetch, get, ADMIN_USER, ADMIN_PASSWORD } from './helpers/server.mjs';

test('未登录被拒绝，登录后可访问且健康检查免登录', async () => {
  const denied = await anonFetch(base + '/api/records?limit=1');
  assert.equal(denied.status, 401, '未登录访问记录接口应返回 401');
  const deniedBody = await denied.json();
  assert.equal(deniedBody.code, 'UNAUTHORIZED');

  const page = await anonFetch(base + '/', { redirect: 'manual' });
  assert.equal(page.status, 302, '未登录访问页面应重定向到登录页');
  assert.match(page.headers.get('location') || '', /\/login/);

  const bad = await anonFetch(base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: 'wrong-password' })
  });
  assert.equal(bad.status, 401, '错误口令应被拒绝');

  const ok = await anonFetch(base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASSWORD })
  });
  assert.equal(ok.status, 200);
  const setCookie = String(ok.headers.get('set-cookie') || '');
  assert.match(setCookie, /vf_session=/);
  assert.match(setCookie, /HttpOnly/i);

  const authed = await anonFetch(base + '/api/records?limit=1', { headers: { cookie: setCookie.split(';')[0] } });
  assert.equal(authed.status, 200, '带会话 Cookie 应可访问记录接口');

  const health = await anonFetch(base + '/api/health');
  assert.ok([200, 503].includes(health.status), '健康检查应免登录可访问');
});

test('伪造 Host 头被拒绝（防 DNS 重绑定）', async () => {
  const url = new URL(base);
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname, port: url.port, path: '/api/health', method: 'GET',
      headers: { host: 'evil.example.com' }
    }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

test('带会话可正常读取方案列表', async () => {
  const recipes = await get('/api/recipes');
  assert.equal(recipes.response.status, 200);
  assert.ok(Array.isArray(recipes.body));
});
