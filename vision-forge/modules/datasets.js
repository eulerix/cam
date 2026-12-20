// 数据集：历史原图 / 本地图片 / 文件夹导入，类别增删改、单张与批量标注、进度统计。
// 数据集保存在 data/datasets/<id>/，不改动配方与检测记录存储。
const fs = require('node:fs');
const path = require('node:path');

const PALETTE = ['#4c8dff', '#35c988', '#ef6673', '#f0b25e', '#a78bfa', '#22c7d6', '#f472b6', '#84cc16'];
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.bmp', '.webp']);

module.exports = (k) => {
  const { route, DATA, crypto } = k;
  const ROOT = path.join(DATA, 'datasets');
  if (!fs.existsSync(ROOT)) fs.mkdirSync(ROOT, { recursive: true });

  const validId = id => /^[A-Za-z0-9_-]{4,64}$/.test(String(id || ''));
  const clampName = (v, label = '名称') => {
    const name = String(v ?? '').trim();
    if (!name) throw new Error(`${label}不能为空`);
    if (name.length > 40) throw new Error(`${label}不能超过 40 个字符`);
    return name;
  };
  const colorOf = (v, fallback = PALETTE[0]) => {
    const color = String(v || fallback).trim();
    return /^#[0-9a-fA-F]{6}$/.test(color) ? color : fallback;
  };
  const datasetDir = id => path.join(ROOT, id);
  const dataFile = id => path.join(datasetDir(id), 'dataset.json');

  function read(id) {
    if (!validId(id)) throw new Error('数据集编号无效');
    const file = dataFile(id);
    if (!fs.existsSync(file)) {
      const e = new Error(`数据集不存在：${id}，请刷新列表后重试`);
      e.status = 404;
      throw e;
    }
    let ds;
    try { ds = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      throw new Error(`数据集索引损坏：${file}：${e.message}`);
    }
    if (!Array.isArray(ds.categories)) ds.categories = [];
    if (!Array.isArray(ds.images)) ds.images = [];
    return ds;
  }

  function write(ds) {
    ds.updatedAt = new Date().toISOString();
    const dir = datasetDir(ds.id);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${dataFile(ds.id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ds, null, 2), 'utf8');
    fs.renameSync(tmp, dataFile(ds.id));
    return ds;
  }

  function statsOf(ds) {
    const counts = Object.fromEntries(ds.categories.map(c => [c.id, 0]));
    let labeled = 0;
    for (const img of ds.images) {
      if (img.categoryId && counts[img.categoryId] != null) {
        counts[img.categoryId] += 1;
        labeled += 1;
      }
    }
    const total = ds.images.length;
    return {
      total, labeled, unlabeled: total - labeled,
      percent: total ? Math.round(labeled / total * 1000) / 10 : 0,
      categories: ds.categories.map(c => ({ ...c, count: counts[c.id] || 0 }))
    };
  }

  function list() {
    const items = [];
    for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || !validId(entry.name)) continue;
      try {
        const ds = read(entry.name);
        const stats = statsOf(ds);
        items.push({
          id: ds.id, name: ds.name, createdAt: ds.createdAt, updatedAt: ds.updatedAt,
          categories: stats.categories, total: stats.total, labeled: stats.labeled,
          unlabeled: stats.unlabeled, percent: stats.percent
        });
      } catch { /* 跳过损坏的数据集目录，不影响其他数据集 */ }
    }
    return items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  function categoryRef(ds, value) {
    const id = value == null || value === '' ? null : String(value);
    if (id === null) return null;
    const hit = ds.categories.find(c => c.id === id);
    if (!hit) throw new Error(`类别不存在：${id}，请刷新类别列表后重试`);
    return hit;
  }

  function addImages(ds, payloads, source) {
    const dir = path.join(datasetDir(ds.id), 'images');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const added = [];
    const skipped = [];
    for (const payload of payloads.slice(0, 60)) {
      try {
        const raw = payload?.data || payload?.image || payload;
        const norm = k.normalizeImage(raw);
        const dup = ds.images.find(img => img.hash === norm.hash);
        if (dup) { skipped.push({ name: payload?.name || '', reason: '与已有图片重复' }); continue; }
        const id = crypto.randomUUID();
        const file = id + norm.ext;
        fs.writeFileSync(path.join(dir, file), Buffer.from(norm.base64, 'base64'));
        const image = {
          id, file,
          name: String(payload?.name || `image${norm.ext}`).replace(/[\\/]+/g, '/').slice(0, 160),
          hash: norm.hash, width: norm.dimensions?.width || null, height: norm.dimensions?.height || null,
          ext: norm.ext, bytes: norm.bytes, source: source || payload?.source || 'upload',
          recordId: payload?.recordId ? String(payload.recordId) : null,
          categoryId: null, createdAt: new Date().toISOString(), annotatedAt: null
        };
        ds.images.push(image);
        added.push(image);
      } catch (e) {
        skipped.push({ name: payload?.name || '', reason: e.message });
      }
    }
    write(ds);
    return { added, skipped };
  }

  function publicDataset(ds) {
    const stats = statsOf(ds);
    return {
      ...ds,
      stats,
      images: ds.images.map(img => ({
        ...img,
        url: `/api/datasets/${encodeURIComponent(ds.id)}/images/${encodeURIComponent(img.file)}`,
        category: ds.categories.find(c => c.id === img.categoryId) || null
      }))
    };
  }

  // ---------- 数据集 ----------
  route('get', '/api/datasets', (_req, res) => res.json({ datasets: list() }));

  route('post', '/api/datasets', (req, res) => {
    try {
      const name = clampName(req.body?.name, '数据集名称');
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const ds = {
        id, name, createdAt: now, updatedAt: now,
        categories: [
          { id: 'ok', name: 'OK', color: '#35c988', createdAt: now },
          { id: 'ng', name: 'NG', color: '#ef6673', createdAt: now }
        ],
        images: []
      };
      fs.mkdirSync(path.join(datasetDir(id), 'images'), { recursive: true });
      write(ds);
      res.json(publicDataset(ds));
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('get', '/api/datasets/:id', (req, res) => {
    try { res.json(publicDataset(read(req.params.id))); }
    catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('patch', '/api/datasets/:id', (req, res) => {
    try {
      const ds = read(req.params.id);
      if (req.body?.name !== undefined) ds.name = clampName(req.body.name, '数据集名称');
      write(ds);
      res.json(publicDataset(ds));
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('delete', '/api/datasets/:id', (req, res) => {
    try {
      const ds = read(req.params.id);
      fs.rmSync(datasetDir(ds.id), { recursive: true, force: true });
      res.json({ ok: true, id: ds.id });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  // ---------- 类别 ----------
  route('post', '/api/datasets/:id/categories', (req, res) => {
    try {
      const ds = read(req.params.id);
      if (ds.categories.length >= 50) throw new Error('单个数据集最多 50 个类别');
      const name = clampName(req.body?.name, '类别名称');
      if (ds.categories.some(c => c.name.toLowerCase() === name.toLowerCase())) throw new Error(`类别名称已存在：${name}`);
      const category = {
        id: `c-${crypto.randomUUID().slice(0, 8)}`,
        name, color: colorOf(req.body?.color, PALETTE[ds.categories.length % PALETTE.length]),
        createdAt: new Date().toISOString()
      };
      ds.categories.push(category);
      write(ds);
      res.json({ category, dataset: publicDataset(ds) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('patch', '/api/datasets/:id/categories/:cid', (req, res) => {
    try {
      const ds = read(req.params.id);
      const category = categoryRef(ds, req.params.cid);
      if (req.body?.name !== undefined) {
        const name = clampName(req.body.name, '类别名称');
        if (ds.categories.some(c => c.id !== category.id && c.name.toLowerCase() === name.toLowerCase())) {
          throw new Error(`类别名称已存在：${name}`);
        }
        category.name = name;
      }
      if (req.body?.color !== undefined) category.color = colorOf(req.body.color, category.color);
      write(ds);
      res.json({ category, dataset: publicDataset(ds) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('delete', '/api/datasets/:id/categories/:cid', (req, res) => {
    try {
      const ds = read(req.params.id);
      const category = categoryRef(ds, req.params.cid);
      if (ds.categories.length <= 2) throw new Error('至少保留 2 个类别（OK / NG）');
      ds.categories = ds.categories.filter(c => c.id !== category.id);
      let cleared = 0;
      for (const img of ds.images) {
        if (img.categoryId === category.id) { img.categoryId = null; img.annotatedAt = null; cleared += 1; }
      }
      write(ds);
      res.json({ ok: true, cleared, dataset: publicDataset(ds) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  // ---------- 图片导入 ----------
  route('post', '/api/datasets/:id/images', (req, res) => {
    try {
      const ds = read(req.params.id);
      const images = Array.isArray(req.body?.images) ? req.body.images : (req.body?.image ? [req.body] : []);
      if (!images.length) throw new Error('请选择至少一张图片');
      if (images.length > 60) throw new Error('单次最多导入 60 张图片，请分批导入');
      const result = addImages(ds, images, req.body?.source || 'upload');
      res.json({ ...result, dataset: publicDataset(ds) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('post', '/api/datasets/:id/from-records', (req, res) => {
    try {
      const ds = read(req.params.id);
      const ids = Array.isArray(req.body?.recordIds) ? [...new Set(req.body.recordIds.map(String))].slice(0, 60) : [];
      if (!ids.length) throw new Error('请选择至少一条历史记录');
      const images = [];
      const skipped = [];
      for (const id of ids) {
        const record = k.findRecord(id);
        if (!record) { skipped.push({ name: id, reason: '记录不存在' }); continue; }
        const name = `history-${id.slice(0, 8)}`;
        const archived = record.rawFile || record.file;
        if (archived) {
          const file = path.join(DATA, 'images', path.basename(archived));
          if (fs.existsSync(file)) {
            const ext = path.extname(file).toLowerCase();
            images.push({ name: name + ext, data: fs.readFileSync(file).toString('base64'), recordId: id });
            continue;
          }
        }
        if (record.image) {
          images.push({ name, data: record.image, recordId: id });
          continue;
        }
        skipped.push({ name: id, reason: '记录没有可用原图（归档文件缺失）' });
      }
      const result = images.length ? addImages(ds, images, 'history') : { added: [], skipped };
      res.json({ ...result, skipped: [...skipped, ...result.skipped], dataset: publicDataset(ds) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('delete', '/api/datasets/:id/images', (req, res) => {
    try {
      const ds = read(req.params.id);
      const ids = new Set(Array.isArray(req.body?.imageIds) ? req.body.imageIds.map(String) : []);
      if (!ids.size) throw new Error('请选择要删除的图片');
      const removed = ds.images.filter(img => ids.has(img.id));
      ds.images = ds.images.filter(img => !ids.has(img.id));
      for (const img of removed) {
        try { fs.unlinkSync(path.join(datasetDir(ds.id), 'images', img.file)); } catch { /* 文件已丢失不影响索引 */ }
      }
      write(ds);
      res.json({ ok: true, removed: removed.length, dataset: publicDataset(ds) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  // ---------- 标注 ----------
  route('post', '/api/datasets/:id/annotate', (req, res) => {
    try {
      const ds = read(req.params.id);
      const ids = new Set(Array.isArray(req.body?.imageIds) ? req.body.imageIds.map(String) : []);
      if (!ids.size) throw new Error('请先选择图片');
      const category = categoryRef(ds, req.body?.categoryId);
      let changed = 0;
      for (const img of ds.images) {
        if (!ids.has(img.id)) continue;
        img.categoryId = category ? category.id : null;
        img.annotatedAt = category ? new Date().toISOString() : null;
        changed += 1;
      }
      if (!changed) throw new Error('所选图片不属于该数据集');
      write(ds);
      res.json({ ok: true, changed, dataset: publicDataset(ds) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('get', '/api/datasets/:id/stats', (req, res) => {
    try { res.json(statsOf(read(req.params.id))); }
    catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  route('get', '/api/datasets/:id/images/:file', (req, res) => {
    try {
      if (!validId(req.params.id)) return res.status(400).json({ error: '数据集编号无效' });
      const file = path.basename(req.params.file);
      if (!IMAGE_EXT.has(path.extname(file).toLowerCase())) return res.status(400).json({ error: '非法图片文件' });
      const full = path.join(datasetDir(req.params.id), 'images', file);
      if (!fs.existsSync(full)) return res.status(404).json({ error: '图片不存在' });
      res.sendFile(full, err => { if (err) res.status(404).json({ error: '图片读取失败' }); });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  // 供训练模块复用：按已标注类别生成样本清单（绝对路径）。
  function manifest(ds, categoryIds) {
    const selected = Array.isArray(categoryIds) && categoryIds.length
      ? ds.categories.filter(c => categoryIds.includes(c.id))
      : ds.categories;
    if (selected.length < 2) throw new Error('训练至少需要选择 2 个类别');
    const classes = selected.map((c, i) => ({ index: i, id: c.id, name: c.name, color: c.color }));
    const byId = new Map(classes.map(c => [c.id, c]));
    const samples = [];
    for (const img of ds.images) {
      const cls = byId.get(img.categoryId);
      if (!cls) continue;
      samples.push({
        path: path.join(datasetDir(ds.id), 'images', img.file),
        label: cls.index, imageId: img.id
      });
    }
    const counts = Object.fromEntries(classes.map(c => [c.name, 0]));
    for (const s of samples) counts[classes[s.label].name] += 1;
    const missing = classes.filter(c => !samples.some(s => s.label === c.index));
    if (missing.length) throw new Error(`以下类别没有已标注图片：${missing.map(c => c.name).join('、')}`);
    return { classes, samples, counts };
  }

  k.datasets = { root: ROOT, list, read, write, statsOf, datasetDir, manifest, publicDataset };
};
