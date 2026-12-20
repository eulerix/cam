// Micro-kernel: state pool, python runner, persistence, module loader.
// Everything else lives in modules/ and can be added or removed freely.
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const ROOT = __dirname;
const DATA = process.env.VF_DATA_DIR ? path.resolve(process.env.VF_DATA_DIR) : path.join(ROOT, 'data');
const PYTHON = process.env.VF_PYTHON || 'python';

// ---------- persistence ----------
const dbPath = path.join(DATA, 'db.json');
const defaults = {
  recipes: [{
    id: 'default', name: '标准零件检测', exposure: 12000, threshold: 115,
    minArea: 20, maxArea: 12000, edgeMin: 55, edgeMax: 140,
    rejectArea: 420, targetDiameter: 120, tolerance: 18
  }],
  records: []
};
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
let db;
try {
  db = fs.existsSync(dbPath) ? JSON.parse(fs.readFileSync(dbPath, 'utf8')) : defaults;
} catch (e) {
  throw new Error(`数据库读取失败，已停止启动以免覆盖原文件：${dbPath}: ${e.message}`);
}
if (!Array.isArray(db.recipes)) db.recipes = [];
if (!Array.isArray(db.records)) db.records = [];

// 临时文件 + 原子替换，避免写盘中途失败留下半截 db.json。
const persist = () => {
  const tmp = `${dbPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmp, dbPath);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new Error(`配置/记录保存失败：${e.message}`);
  }
};

// ---------- 记录存储：按月分片 JSONL + 内存窗口 + 聚合索引 ----------
// db.json 只保留配方/标定/meta；检测记录追加到 data/records/YYYY-MM.jsonl，
// 内存只保留最近 RECORD_WINDOW 条供界面轮询，统计走 index.json 聚合值。
const RECORDS_DIR = path.join(DATA, 'records');
const RECORD_WINDOW = Math.max(200, Math.min(200000, Number(process.env.VF_RECORD_WINDOW || 2000)));
const INDEX_FILE = path.join(RECORDS_DIR, 'index.json');

const RECORD_FILES = () => {
  try { return fs.readdirSync(RECORDS_DIR).filter(f => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort(); } catch { return []; }
};
const ensureRecordsDir = () => { if (!fs.existsSync(RECORDS_DIR)) fs.mkdirSync(RECORDS_DIR, { recursive: true }); };
const monthOf = iso => (/^\d{4}-\d{2}/.test(String(iso || '')) ? String(iso).slice(0, 7) : new Date().toISOString().slice(0, 7));
const dayOf = iso => (/^\d{4}-\d{2}-\d{2}/.test(String(iso || '')) ? String(iso).slice(0, 10) : new Date().toISOString().slice(0, 10));

const emptyIndex = () => ({ version: 1, updatedAt: null, total: 0, ok: 0, ng: 0, defects: 0, msSum: 0, days: {}, recipes: {} });
function bumpBucket(bucket, record, sign) {
  bucket.total += sign;
  if (record.decision === 'OK') bucket.ok += sign; else bucket.ng += sign;
  bucket.defects += sign * (record.defects || 0);
  bucket.msSum += sign * (record.ms || 0);
}
function applyToIndex(target, record, sign) {
  target.total += sign;
  if (record.decision === 'OK') target.ok += sign; else target.ng += sign;
  target.defects += sign * (record.defects || 0);
  target.msSum += sign * (record.ms || 0);
  const day = dayOf(record.time);
  const recipeKey = record.recipeId || record.recipe || 'unknown';
  if (!target.days[day]) target.days[day] = { total: 0, ok: 0, ng: 0, defects: 0, msSum: 0 };
  if (!target.recipes[recipeKey]) target.recipes[recipeKey] = { total: 0, ok: 0, ng: 0, defects: 0, msSum: 0 };
  bumpBucket(target.days[day], record, sign);
  bumpBucket(target.recipes[recipeKey], record, sign);
}
function writeIndex() {
  ensureRecordsDir();
  index.updatedAt = new Date().toISOString();
  const tmp = `${INDEX_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(index), 'utf8');
    fs.renameSync(tmp, INDEX_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    console.error(`[records] 索引写入失败：${e.message}`);
  }
}
function rebuildIndexFromFiles() {
  const fresh = emptyIndex();
  for (const file of RECORD_FILES()) {
    for (const line of fs.readFileSync(path.join(RECORDS_DIR, file), 'utf8').split('\n')) {
      if (!line) continue;
      try { applyToIndex(fresh, JSON.parse(line), 1); } catch { /* 跳过损坏行 */ }
    }
  }
  return fresh;
}

let index = (() => {
  try { return fs.existsSync(INDEX_FILE) ? JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')) : emptyIndex(); }
  catch { return emptyIndex(); }
})();

function loadWindowRecords() {
  const window = [];
  for (const file of RECORD_FILES().reverse()) {
    if (window.length >= RECORD_WINDOW) break;
    const lines = fs.readFileSync(path.join(RECORDS_DIR, file), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0 && window.length < RECORD_WINDOW; i--) {
      if (!lines[i]) continue;
      try { window.push(JSON.parse(lines[i])); } catch { /* 跳过损坏行 */ }
    }
  }
  return window;
}

// 老版本把记录存在 db.json 里：首次启动迁移到分片文件，并备份原 db.json。
function migrateLegacyRecords(legacy) {
  ensureRecordsDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try { fs.copyFileSync(dbPath, path.join(DATA, `db.json.bak-${stamp}`)); } catch { /* 备份失败不阻断迁移 */ }
  const byMonth = new Map();
  for (const record of [...legacy].reverse()) {
    const key = monthOf(record.time);
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key).push(JSON.stringify(record));
  }
  for (const [month, lines] of byMonth) {
    fs.appendFileSync(path.join(RECORDS_DIR, `${month}.jsonl`), lines.join('\n') + '\n', 'utf8');
  }
  db.records = [];
  persist();
  console.log(`[records] 已迁移 ${legacy.length} 条历史记录到 data/records/，db.json 已瘦身`);
}

(function initRecords() {
  ensureRecordsDir();
  const legacy = Array.isArray(db.records) ? db.records.slice(0) : [];
  if (legacy.length) migrateLegacyRecords(legacy);
  if (!fs.existsSync(INDEX_FILE) || legacy.length) { index = rebuildIndexFromFiles(); writeIndex(); }
  db.records = loadWindowRecords();
})();

function appendRecord(record) {
  ensureRecordsDir();
  try {
    fs.appendFileSync(path.join(RECORDS_DIR, `${monthOf(record.time)}.jsonl`), JSON.stringify(record) + '\n', 'utf8');
  } catch (e) {
    record.persistError = `记录写入失败：${e.message}`;
  }
  db.records.unshift(record);
  if (db.records.length > RECORD_WINDOW) db.records.length = RECORD_WINDOW;
  applyToIndex(index, record, 1);
  writeIndex();
  return record;
}

// 从新到旧遍历：先内存窗口，再按月份文件倒序读取（用于超出窗口的历史查询）。
function* iterateRecordsNewestFirst() {
  const seen = new Set();
  for (const record of db.records) { seen.add(record.id); yield record; }
  for (const file of RECORD_FILES().reverse()) {
    const lines = fs.readFileSync(path.join(RECORDS_DIR, file), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      let record;
      try { record = JSON.parse(lines[i]); } catch { continue; }
      if (seen.has(record.id)) continue;
      yield record;
    }
  }
}

function matchRecord(record, filter) {
  const { source, decision, q, from, to } = filter;
  const time = new Date(record.time).getTime();
  if (from && time < from) return false;
  if (to && time > to) return false;
  if (source && (record.source || record.frameSource) !== source) return false;
  if (decision && record.decision !== decision) return false;
  if (q) {
    const hay = [record.id, record.recipe, record.frameHash, record.cameraId].map(v => String(v || '').toLowerCase());
    if (!hay.some(v => v.includes(q))) return false;
  }
  return true;
}

// count=false 时提前结束（total 为已扫描到的匹配数下界），count=true 时精确统计但需扫完。
function queryRecords(options = {}) {
  const limit = Math.min(2000, Math.max(1, Number(options.limit || 100)));
  const offset = Math.max(0, Number(options.offset || 0));
  const filter = {
    source: options.source ? String(options.source) : null,
    decision: options.decision ? String(options.decision).toUpperCase() : null,
    q: options.q ? String(options.q).toLowerCase() : null,
    from: options.from ? new Date(options.from).getTime() : 0,
    to: options.to ? new Date(options.to).getTime() : 0
  };
  const items = [];
  let total = 0;
  let seenMatches = 0;
  for (const record of iterateRecordsNewestFirst()) {
    if (filter.from && new Date(record.time).getTime() < filter.from) break; // 文件按时间倒序，可提前结束
    if (!matchRecord(record, filter)) continue;
    seenMatches += 1;
    if (seenMatches > offset && items.length < limit) items.push(recordListItem(record));
    if (items.length >= limit && !options.count) { total = seenMatches; break; }
  }
  if (options.count || !total) total = seenMatches;
  return { total, items, offset, limit };
}

function findRecord(id) {
  const hit = db.records.find(r => r.id === id);
  if (hit) return hit;
  for (const record of iterateRecordsNewestFirst()) if (record.id === id) return record;
  return null;
}

function recordStats(options = {}) {
  const since = options.since ? new Date(options.since).getTime() : 0;
  let bucket = null;
  if (options.recipeId) bucket = index.recipes[options.recipeId] || null;
  if (!bucket && options.recipe) bucket = index.recipes[options.recipe] || null;
  bucket = bucket || index;
  if (!since) {
    return { total: bucket.total, ok: bucket.ok, ng: bucket.ng, defects: bucket.defects, avgMs: bucket.total ? Math.round(bucket.msSum / bucket.total) : 0 };
  }
  // 指定 since 时按天聚合（日粒度），足够支撑界面统计与趋势。
  const fromDay = dayOf(new Date(since).toISOString());
  const acc = { total: 0, ok: 0, ng: 0, defects: 0, msSum: 0 };
  for (const [day, value] of Object.entries(index.days)) {
    if (day < fromDay) continue;
    acc.total += value.total; acc.ok += value.ok; acc.ng += value.ng;
    acc.defects += value.defects; acc.msSum += value.msSum;
  }
  return { total: acc.total, ok: acc.ok, ng: acc.ng, defects: acc.defects, avgMs: acc.total ? Math.round(acc.msSum / acc.total) : 0 };
}

function clearRecords() {
  ensureRecordsDir();
  for (const file of RECORD_FILES()) {
    try { fs.unlinkSync(path.join(RECORDS_DIR, file)); } catch { /* ignore */ }
  }
  db.records.length = 0;
  index = emptyIndex();
  writeIndex();
}

function imageDimensions(bytes, ext) {
  try {
    if (ext === '.png' && bytes.length >= 24) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    if (ext === '.gif' && bytes.length >= 10) return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    if (ext === '.bmp' && bytes.length >= 26) return { width: Math.abs(bytes.readInt32LE(18)), height: Math.abs(bytes.readInt32LE(22)) };
    if (ext === '.jpg') {
      let offset = 2;
      const sof = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) { offset++; continue; }
        let marker = bytes[offset + 1];
        while (marker === 0xff && offset + 2 < bytes.length) { offset++; marker = bytes[offset + 1]; }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { offset += 2; continue; }
        if (offset + 4 >= bytes.length) break;
        const len = bytes.readUInt16BE(offset + 2);
        if (len < 2) break;
        if (sof.has(marker) && offset + 9 < bytes.length) return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
        offset += 2 + len;
      }
    }
    if (ext === '.webp' && bytes.length >= 30 && bytes.toString('ascii', 12, 16) === 'VP8X') {
      return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    }
  } catch { /* 尺寸读取失败不阻断，OpenCV 解码仍会校验 */ }
  return null;
}

function normalizeImage(image) {
  let base64 = String(image || '').trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  base64 = base64.replace(/\s/g, '');
  if (!base64 || base64.length > 24 * 1024 * 1024) throw new Error('图像为空或超过 18MB 限制');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) throw new Error('图像不是有效的 Base64 数据');
  let bytes;
  try { bytes = Buffer.from(base64, 'base64'); } catch { throw new Error('图像 Base64 解码失败'); }
  if (bytes.length < 16) throw new Error('图像数据过短');
  const signatures = [
    { ext: '.jpg', mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
    { ext: '.png', mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
    { ext: '.bmp', mime: 'image/bmp', bytes: [0x42, 0x4d] },
    { ext: '.gif', mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
    { ext: '.webp', mime: 'image/webp', offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] }
  ];
  const matched = signatures.find(({ offset = 0, bytes: sig }) => sig.every((b, i) => bytes[offset + i] === b));
  if (!matched) throw new Error('仅支持 JPEG/PNG/BMP/GIF/WebP 图像');
  return { base64: bytes.toString('base64'), hash: require('node:crypto').createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, ext: matched.ext, mime: matched.mime, dimensions: imageDimensions(bytes, matched.ext) };
}

function recordListItem(r) {
  return {
    id: r.id, time: r.time, recipeId: r.recipeId || null, recipe: r.recipe,
    decision: r.decision, count: r.count, defects: r.defects, ms: r.ms,
    width: r.width, height: r.height, frameId: r.frameId ?? null,
    frameSession: r.frameSession || null,
    frameSource: r.frameSource || null, cameraId: r.cameraId ?? null,
    file: r.file || null, rawFile: r.rawFile || null,
    trigger: r.trigger || null, unit: r.measurement?.unit || r.unit || null,
    calibrated: r.measurement?.calibrated ?? null, persistError: r.persistError || null,
    plcError: r.plcError || null, archiveError: r.archiveError || null
  };
}

// ---------- shared state pool (mutable, single source of truth) ----------
const FRAME_SESSION = require('node:crypto').randomUUID();
const state = {
  frame: { id: 0, session: FRAME_SESSION, image: null, time: null, source: null },
  yoloModel: process.env.YOLO_MODEL || 'yolov8n.pt',
  camera: null,
  plc: { connected: false, host: '', port: 502, unitId: 1 },
  lastResult: null,
  visionFlowId: null,
  config: {
    port: Number(process.env.PORT || 3000),
    host: process.env.VF_BIND_LOCAL === '1' ? '127.0.0.1' : (process.env.VF_HOST || '0.0.0.0')
  }
};

function publishFrame(image, meta = {}) {
  const normalized = normalizeImage(image);
  state.frame = {
    id: (state.frame.id || 0) + 1,
    session: FRAME_SESSION,
    image: normalized.base64,
    hash: normalized.hash,
    bytes: normalized.bytes,
    ext: normalized.ext,
    mime: normalized.mime,
    time: new Date().toISOString(),
    capturedAt: meta.capturedAt || new Date().toISOString(),
    source: meta.source || 'api',
    cameraId: meta.cameraId ?? null,
    width: meta.width || normalized.dimensions?.width || null,
    height: meta.height || normalized.dimensions?.height || null
  };
  return state.frame;
}

function frameSummary(f = state.frame) {
  if (!f) return null;
  const { image, ...meta } = f;
  return { ...meta, hasImage: Boolean(image) };
}

// ---------- persistent Python worker ----------
function createPythonWorker() {
  const worker = spawn(PYTHON, ['-u', '-c', `import sys, json, traceback
scope = {'json': json, 'base64': __import__('base64'), 'cv2': __import__('cv2'), 'np': __import__('numpy'), 'os': __import__('os'), 'time': __import__('time')}
scope = {'json': json, 'base64': __import__('base64'), 'cv2': __import__('cv2'), 'np': __import__('numpy'), 'os': __import__('os'), 'time': __import__('time')}
inp = sys.stdin.buffer
out = sys.stdout
while True:
    header = inp.readline()
    if not header: break
    try:
        size = int(header.strip())
        raw = inp.read(size)
        req = json.loads(raw.decode('utf-8'))
        scope = {'json': json, 'base64': __import__('base64'), 'cv2': __import__('cv2'), 'np': __import__('numpy'), 'os': __import__('os'), 'time': __import__('time')}
        exec(req['script'], scope)
        result = scope.get('result')
        if result is None: result = scope.get('output', '')
        payload = json.dumps({'id': req['id'], 'result': result}, ensure_ascii=False).encode('utf-8')
    except Exception as e:
        payload = json.dumps({'id': req.get('id'), 'error': str(e), 'trace': traceback.format_exc()}, ensure_ascii=False).encode('utf-8')
    out.write(str(len(payload)) + '\\n')
    out.flush()
    out.buffer.write(payload)
    out.buffer.write(b'\\n')
    out.flush()
`], { windowsHide: true });
  let buffer = Buffer.alloc(0);
  let expected = null;
  let workerError = '';
  const pending = new Map();
  worker.stderr.on('data', chunk => { workerError += chunk.toString(); });
  worker.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      if (expected === null) {
        const newline = buffer.indexOf(10);
        if (newline < 0) return;
        expected = Number(buffer.slice(0, newline).toString().trim());
        buffer = buffer.slice(newline + 1);
      }
      if (buffer.length < expected + 1) return;
      const line = buffer.slice(0, expected).toString('utf8');
      buffer = buffer.slice(expected + 1);
      expected = null;
      try {
        const message = JSON.parse(line);
        const task = pending.get(message.id);
        if (!task) continue;
        pending.delete(message.id);
        clearTimeout(task.timer);
        message.error ? task.reject(new Error(message.error)) : task.resolve(message.result);
      } catch { /* malformed output is ignored */ }
    }
  });
  const fail = error => {
    for (const task of pending.values()) {
      clearTimeout(task.timer);
      task.reject(error);
    }
    pending.clear();
  };
  worker.on('error', fail);
  worker.on('exit', code => fail(new Error(`Python worker exited (${code}): ${workerError.trim()}`)));
  return { worker, pending, fail };
}

let pythonWorker = createPythonWorker();
let taskId = 0;
function runPythonWorker(script, timeoutMs = 30000) {
  const current = pythonWorker;
  const id = ++taskId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      current.pending.delete(id);
      current.worker.kill();
      pythonWorker = createPythonWorker();
      reject(new Error('Python worker 超时，已自动重启'));
    }, timeoutMs);
    current.pending.set(id, { resolve, reject, timer });
    const payload = Buffer.from(JSON.stringify({ id, script }), 'utf8');
    current.worker.stdin.write(String(payload.length) + '\n');
    current.worker.stdin.write(payload);
  });
}

// ---------- one-shot Python runner (for camera discovery and compatibility) ----------
function runPython(script, input, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, ['-c', script], { windowsHide: true });
    let output = '', error = '', settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(reject, new Error(`Python 操作超时（${timeoutMs}ms）`));
    }, timeoutMs);
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { error += d; });
    child.on('error', e => finish(reject, e));
    child.on('close', code => {
      if (code !== 0) return finish(reject, new Error(error.trim() || `Python 进程失败（${code}）`));
      finish(resolve, output.trim());
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// ---------- kernel ----------
const shutdownHandlers = [];
const kernel = {
  express, path, fs, crypto: require('node:crypto'),
  ROOT, DATA, db, persist, state, runPython,
  normalizeImage, publishFrame, frameSummary, recordListItem,
  runPythonWorker,
  appendRecord, queryRecords, findRecord, recordStats, clearRecords, iterateRecordsNewestFirst,
  recordWindow: RECORD_WINDOW, recordsDir: RECORDS_DIR,
  use: (...args) => app.use(...args),
  route: (method, url, handler) => app[method](url, handler),
  onShutdown: fn => { if (typeof fn === 'function') shutdownHandlers.push(fn); },
  shutdown: () => {
    for (const fn of shutdownHandlers) {
      try { fn(); } catch { /* 退出清理失败不阻塞进程 */ }
    }
    try { pythonWorker.worker.kill(); } catch { /* ignore */ }
  },
  app: null // set below
};

const app = express();
kernel.app = app;
// 只解析工作站 API；Node-RED 已移除，其余静态资源走鉴权后分发。
app.use('/api', express.json({ limit: '25mb' }));
// 鉴权必须先于静态资源注册：局域网访问时页面与接口都要登录。
require('./lib/auth')(kernel);
app.use(express.static(path.join(ROOT, 'public')));

// ---------- module loader ----------
const MODULES = (process.env.VF_MODULES || 'acquire,vision,ai,datasets,training,templates,onnx,recipes,records,plc,auto,simulator,algo').split(',').map(s => s.trim()).filter(Boolean);
const loadErrors = [];
function loadModules() {
  const loaded = [];
  for (const name of MODULES) {
    let file = path.join(ROOT, 'modules', name + '.js');
    if (!fs.existsSync(file)) {
      // 支持目录式模块：modules/algo/index.js
      const dirIndex = path.join(ROOT, 'modules', name, 'index.js');
      if (fs.existsSync(dirIndex)) file = dirIndex;
    }
    if (!fs.existsSync(file)) {
      console.warn(`[kernel] 模块跳过: ${name}（不存在）`);
      loadErrors.push({ name, message: '模块文件不存在' });
      continue;
    }
    try {
      const mod = require(file);
      // 模块可以导出注册函数，也可以导出带 register(k) 的对象（如 modules/algo）。
      if (typeof mod === 'function') mod(kernel);
      else if (mod && typeof mod.register === 'function') mod.register(kernel);
      else throw new Error('模块未导出注册函数');
      loaded.push(name);
      console.log(`[kernel] 模块加载: ${name}`);
    } catch (e) {
      console.error(`[kernel] 模块失败: ${name}: ${e.message}`);
      loadErrors.push({ name, message: e.message });
    }
  }
  return loaded;
}

module.exports = { app, kernel, loadModules, loadErrors };
