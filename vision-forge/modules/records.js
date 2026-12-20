// 记录模块：查询、CSV 导出、详情、图像归档访问、统计、清空。
// 记录本体在 data/records/*.jsonl（见 core.js 的 appendRecord/queryRecords），这里只做接口适配。
module.exports = (k) => {
  const { route, path, DATA, queryRecords, findRecord, recordStats, clearRecords, iterateRecordsNewestFirst } = k;

  route('get', '/api/records', (req, res) => {
    const paged = req.query.paged === '1';
    const result = queryRecords({
      limit: req.query.limit || 100,
      offset: req.query.offset || 0,
      source: req.query.source,
      decision: req.query.decision,
      q: req.query.q,
      from: req.query.from,
      to: req.query.to,
      count: paged
    });
    if (paged) return res.json({ total: result.total, offset: result.offset, limit: result.limit, items: result.items });
    res.json(result.items);
  });

  route('get', '/api/records/:id', (req, res) => {
    const record = findRecord(req.params.id);
    if (!record) return res.status(404).json({ error: '记录不存在' });
    res.json(record);
  });

  function csvRow(r, verbose) {
    const row = verbose
      ? [r.id, r.time, r.recipeId, r.recipe, r.decision, r.count, r.defects, r.ms, r.width, r.height,
        r.frameId, r.frameSource || r.source, r.cameraId, r.trigger, r.measurement?.unit || r.unit,
        r.measurement?.calibrated ?? r.calibrated, r.pixelScale, r.frameHash,
        (r.features || []).length, (r.components || []).length, r.contours || 0,
        (r.defectList || []).map(d => `${d.type || 'defect'}@(${d.x ?? ''},${d.y ?? ''})`).join('; '),
        r.file, r.rawFile, r.persistError, r.plcError]
      : [r.id, r.time, r.recipe, r.decision, r.count, r.defects, r.ms, r.frameId, r.frameSource || r.source,
        r.measurement?.unit || r.unit, r.measurement?.calibrated ?? r.calibrated];
    return row.map(v => `"${String(v ?? '').replaceAll('"', '""')}"`).join(',');
  }

  route('get', '/api/records.csv', async (req, res) => {
    const verbose = req.query.verbose === '1';
    const head = verbose
      ? 'id,time,recipeId,recipe,decision,count,defects,ms,width,height,frameId,frameSource,cameraId,trigger,unit,calibrated,pixelScale,frameHash,features,components,contours,defectList,imageFile,rawFile,persistError,plcError'
      : 'id,time,recipe,decision,count,defects,ms,frameId,frameSource,unit,calibrated';
    res.header('Content-Type', 'text/csv; charset=utf-8').attachment('inspection-records.csv');
    res.write('\uFEFF' + head + '\r\n');
    for (const record of iterateRecordsNewestFirst()) {
      if (!res.write(csvRow(record, verbose) + '\r\n')) {
        await new Promise(resolve => res.once('drain', resolve));
      }
    }
    res.end();
  });

  route('get', '/api/records.json', (req, res) => {
    const limit = Math.min(2000, Math.max(1, Number(req.query.limit || 500)));
    const out = [];
    for (const record of iterateRecordsNewestFirst()) {
      out.push(record);
      if (out.length >= limit) break;
    }
    res.attachment('inspection-records.json').json(out);
  });

  route('get', '/api/stats/trend', (req, res) => {
    const hours = Math.min(168, Math.max(1, Number(req.query.hours || 24)));
    const now = Date.now();
    const start = now - hours * 3600e3;
    const buckets = [];
    const byHour = new Map();
    for (let i = hours - 1; i >= 0; i--) {
      const begin = Math.floor((now - i * 3600e3) / 3600e3) * 3600e3;
      const bucket = { hour: new Date(begin).toISOString().slice(0, 13) + ':00', total: 0, ok: 0, ng: 0, yield: null, defects: 0 };
      buckets.push(bucket);
      byHour.set(bucket.hour, bucket);
    }
    for (const record of iterateRecordsNewestFirst()) {
      const time = new Date(record.time).getTime();
      if (time < start) break; // 由新到旧，越界即可结束
      const key = new Date(Math.floor(time / 3600e3) * 3600e3).toISOString().slice(0, 13) + ':00';
      const bucket = byHour.get(key);
      if (!bucket) continue;
      bucket.total += 1;
      if (record.decision === 'OK') bucket.ok += 1; else bucket.ng += 1;
      bucket.defects += record.defects || 0;
    }
    for (const bucket of buckets) bucket.yield = bucket.total ? +(bucket.ok / bucket.total * 100).toFixed(1) : null;
    res.json({ hours, buckets });
  });

  route('delete', '/api/records', (_req, res) => { clearRecords(); res.json({ ok: true }); });

  route('get', '/api/images/:file', (req, res) => {
    const file = path.basename(req.params.file);
    if (!/\.(jpg|png|bmp|gif|webp)$/i.test(file)) return res.status(400).json({ error: '非法文件名' });
    res.sendFile(path.join(DATA, 'images', file), err => { if (err) res.status(404).json({ error: '图像不存在' }); });
  });

  route('get', '/api/stats', (req, res) => {
    const stats = recordStats({ since: req.query.since, recipeId: req.query.recipeId, recipe: req.query.recipe });
    const since24h = Date.now() - 86400e3;
    let last24h = 0;
    let last24hNg = 0;
    for (const record of iterateRecordsNewestFirst()) {
      if (new Date(record.time).getTime() < since24h) break;
      last24h += 1;
      if (record.decision !== 'OK') last24hNg += 1;
    }
    res.json({
      total: stats.total, ok: stats.ok, ng: stats.ng,
      yield: stats.total ? +(stats.ok / stats.total * 100).toFixed(1) : null,
      defects: stats.defects, avgMs: stats.avgMs, last24h, last24hNg
    });
  });
};
