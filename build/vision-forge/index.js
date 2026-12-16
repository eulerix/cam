// 入口：加载微内核并按 modules/ 目录装配功能模块
const { app, kernel, loadModules, loadErrors } = require('./core');

const loaded = loadModules();

// 环境自检：Python / OpenCV / 模型 / 数据目录，供 /api/health 与界面告警条使用。
require('./lib/health')(kernel, loaded, loadErrors);

// API 统一 JSON 错误，避免 Express 默认 HTML 错误让前端解析失败。
app.use('/api', (req, res) => res.status(404).json({ error: `接口不存在：${req.method} ${req.originalUrl}`, code: 'API_NOT_FOUND' }));
app.use((err, req, res, next) => {
  if (!req.path.startsWith('/api')) return next(err);
  const status = err.type === 'entity.too.large' ? 413 : (err.status && err.status >= 400 && err.status < 500 ? err.status : 500);
  const message = err.type === 'entity.too.large' ? '请求体超过 25MB 限制，请压缩图片或改用文件归档/批量目录' : (status >= 500 ? '服务器内部错误' : err.message);
  if (status >= 500) console.error('[api]', err);
  res.status(status).json({ error: message, code: err.type || 'API_ERROR' });
});

const { port, host } = kernel.state.config;
const server = app.listen(port, host, () => {
  const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  console.log(`视觉检测工作台：http://${shown}:${port}`);
  console.log(`监听地址：${host}${host === '0.0.0.0' ? '（局域网可访问，需要登录）' : '（仅本机）'}`);
  console.log(`已加载功能：${loaded.join(', ')}`);
  if (loadErrors.length) console.warn(`加载失败模块：${loadErrors.map(e => e.name).join(', ')}（详见 /api/health）`);
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`[kernel] 收到 ${signal}，正在退出…`);
  try { server.close(); } catch { /* ignore */ }
  kernel.shutdown();
  setTimeout(() => process.exit(0), 300); // 给正在返回的响应留出收尾时间
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
