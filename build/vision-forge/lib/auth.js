// 局域网访问的最小鉴权：scrypt 口令 + HMAC 签名 Cookie + Host 头校验 + 登录限速。
// 不引入第三方会话依赖，口令与签名密钥保存在 data/auth.json。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const COOKIE = 'vf_session';
const HOURS = Math.max(1, Math.min(72, Number(process.env.VF_SESSION_HOURS || 8)));
const TTL = HOURS * 3600e3;
const DISABLED = process.env.VF_AUTH === '0';
const PUBLIC_PATHS = new Set(['/api/login', '/api/health', '/login', '/favicon.ico']);

const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 64);
const sign = (payload, secret) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

module.exports = (k) => {
  const app = k.app;
  const file = path.join(k.DATA, 'auth.json');
  let auth;
  try {
    auth = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  } catch (e) {
    throw new Error(`鉴权配置读取失败，已停止启动以免覆盖：${file}: ${e.message}`);
  }

  if (!auth) {
    const username = process.env.VF_ADMIN_USER || 'admin';
    const generated = !process.env.VF_ADMIN_PASSWORD;
    const password = process.env.VF_ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    const salt = crypto.randomBytes(16).toString('hex');
    auth = {
      username, salt,
      hash: hashPassword(password, salt).toString('hex'),
      secret: crypto.randomBytes(32).toString('hex'),
      createdAt: new Date().toISOString()
    };
    fs.writeFileSync(file, JSON.stringify(auth, null, 2), { mode: 0o600 });
    if (generated) {
      fs.writeFileSync(path.join(k.DATA, 'auth.txt'),
        `账号：${username}\n密码：${password}\n（首次启动自动生成；修改口令后请删除本文件）\n`, { mode: 0o600 });
      console.log(`[auth] 已生成管理员口令：${username} / ${password}（同时写入 data/auth.txt）`);
    } else {
      console.log(`[auth] 已按 VF_ADMIN_PASSWORD 创建管理员：${username}`);
    }
  }

  const extraHosts = String(process.env.VF_HOST_NAMES || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

  function hostAllowed(header) {
    if (!header) return false;
    const name = String(header).toLowerCase().replace(/:\d+$/, '');
    if (name === 'localhost' || name === '127.0.0.1' || name === '::1' || name === '[::1]') return true;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return true;          // 局域网 IP 直连
    if (/^\[?[0-9a-f]+\]?(:[0-9a-f:]+)+$/i.test(name)) return true;   // IPv6 直连
    return extraHosts.includes(name);                                // 显式放行的域名
  }

  function issueToken() {
    const payload = Buffer.from(JSON.stringify({ u: auth.username, exp: Date.now() + TTL })).toString('base64url');
    return `${payload}.${sign(payload, auth.secret)}`;
  }

  function verifyToken(token) {
    if (!token || !token.includes('.')) return null;
    const [payload, signature] = token.split('.');
    if (!payload || !signature) return null;
    const expected = sign(payload, auth.secret);
    if (expected.length !== signature.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!data?.exp || data.exp < Date.now()) return null;
      return data;
    } catch {
      return null;
    }
  }

  const attempts = new Map();
  const locked = ip => (attempts.get(ip)?.until || 0) > Date.now();
  function noteFailure(ip) {
    const state = attempts.get(ip) || { fails: 0, until: 0 };
    state.fails += 1;
    if (state.fails >= 5) { state.until = Date.now() + 60000; state.fails = 0; }
    attempts.set(ip, state);
  }

  app.use((req, res, next) => {
    if (DISABLED) return next();
    if (!hostAllowed(req.headers.host)) {
      return res.status(403).json({ error: '拒绝访问：Host 不在允许列表（可用 VF_HOST_NAMES 追加）', code: 'HOST_NOT_ALLOWED' });
    }
    if (PUBLIC_PATHS.has(req.path)) return next();
    const session = verifyToken(parseCookies(req.headers.cookie)[COOKIE]);
    if (session) {
      res.setHeader('Set-Cookie', `${COOKIE}=${issueToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(TTL / 1000)}`);
      return next();
    }
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: '登录已失效，请重新登录', code: 'UNAUTHORIZED' });
    }
    return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl || '/')}`);
  });

  app.get('/login', (_req, res) => res.sendFile(path.join(k.ROOT, 'public', 'login.html')));

  app.post('/api/login', (req, res) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    if (locked(ip)) return res.status(429).json({ error: '登录失败次数过多，请 60 秒后再试', code: 'LOGIN_LOCKED' });
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!username || !password) return res.status(400).json({ error: '请输入账号和密码', code: 'LOGIN_REQUIRED' });
    const expected = hashPassword(password, auth.salt);
    const stored = Buffer.from(auth.hash, 'hex');
    if (username !== auth.username || expected.length !== stored.length || !crypto.timingSafeEqual(expected, stored)) {
      noteFailure(ip);
      return res.status(401).json({ error: '账号或密码错误', code: 'LOGIN_FAILED' });
    }
    attempts.delete(ip);
    res.setHeader('Set-Cookie', `${COOKIE}=${issueToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(TTL / 1000)}`);
    res.json({ ok: true, user: auth.username });
  });

  app.post('/api/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  k.auth = { username: auth.username, hours: HOURS, disabled: DISABLED, file };
};
