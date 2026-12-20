// 测试专用：每个测试文件启动独立端口/数据目录的服务，结束后清理。
// 服务默认开启鉴权，helper 启动后先登录，并把会话 Cookie 注入同源 fetch。
import { after } from 'node:test';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cam-vf-test-'));
for (const dir of ['images', 'templates', 'models', 'archive']) fs.mkdirSync(path.join(dataDir, dir), { recursive: true });
for (const ext of ['onnx', 'json', 'pt']) {
  const src = path.join(ROOT, 'data', 'models', `yolov8n.${ext}`);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dataDir, 'models', `yolov8n.${ext}`));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const ADMIN_USER = 'admin';
const ADMIN_PASSWORD = process.env.VF_ADMIN_PASSWORD || `vf-test-${process.pid}`;
const port = await freePort();
const child = spawn(process.execPath, ['index.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    VF_DATA_DIR: dataDir,
    VF_ENABLE_MOCK_CAMERA: '1',
    VF_ADMIN_USER: ADMIN_USER,
    VF_ADMIN_PASSWORD: ADMIN_PASSWORD,
    VF_MODULES: 'acquire,vision,ai,datasets,training,templates,onnx,recipes,records,plc,auto,simulator'
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true
});
let serverLog = '';
child.stdout.on('data', d => { serverLog += d.toString(); });
child.stderr.on('data', d => { serverLog += d.toString(); });

const base = `http://127.0.0.1:${port}`;
const anonFetch = globalThis.fetch;
async function waitReady() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error(`测试服务提前退出：${serverLog}`);
    try {
      const r = await anonFetch(base + '/api/health');
      if (r.status === 200 || r.status === 503) return;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`测试服务启动超时：${serverLog}`);
}
await waitReady();

const login = await anonFetch(base + '/api/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASSWORD })
});
if (!login.ok) throw new Error(`测试登录失败：${login.status} ${await login.text()}`);
const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
if (!cookie.includes('vf_session=')) throw new Error('测试登录未返回会话 Cookie');

// 同源请求自动带会话 Cookie，测试用例无需关心鉴权。
globalThis.fetch = (input, init = {}) => {
  const url = typeof input === 'string' ? input : (input?.url || '');
  if (!url.startsWith(base)) return anonFetch(input, init);
  const headers = { ...(init.headers || {}), cookie };
  return anonFetch(input, { ...init, headers });
};

async function stopServer() {
  if (child.exitCode == null) {
    child.kill();
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 2000))
    ]);
  }
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响测试结论 */ }
}
after(stopServer);

async function j(pathname, options) {
  const response = await fetch(base + pathname, options);
  const body = await response.json().catch(() => ({}));
  return { response, body };
}
const post = (pathname, body) => j(pathname, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});
const get = pathname => j(pathname);

export { base, dataDir, serverLog, j, get, post, stopServer, anonFetch, cookie, ADMIN_USER, ADMIN_PASSWORD };
