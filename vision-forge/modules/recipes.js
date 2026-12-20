// 配方模块：校验、增删改查、导入导出、两点标定档案
module.exports = (k) => {
  const { route, db, persist, crypto } = k;

  function num(v, { fallback, min = -Infinity, max = Infinity, integer = false, name = '数值' } = {}) {
    const n = Number(v ?? fallback);
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
      throw new Error(`${name}无效：${v}（允许 ${min}~${max}${integer ? ' 的整数' : ''}）`);
    }
    return n;
  }

  const normalize = (v) => {
    if (!v || typeof v !== 'object') throw new Error('配方内容无效');
    const name = String(v.name ?? '').trim();
    if (!name) throw new Error('配方名称不能为空');
    const calibration = v.calibrationId ? (db.calibrations || []).find(c => c.id === v.calibrationId) : null;
    const pixelScale = num(calibration?.pixelScale ?? v.pixelScale, { fallback: 1, min: 1e-9, max: 100, name: '像素比例' });
    const calibrated = v.calibrated === true && v.unit === 'mm';
    let calibrationResolution = v.calibrationResolution || calibration?.resolution || null;
    if (calibrationResolution) {
      calibrationResolution = {
        width: num(calibrationResolution.width, { min: 1, max: 1e8, integer: true, name: '标定宽度' }),
        height: num(calibrationResolution.height, { min: 1, max: 1e8, integer: true, name: '标定高度' })
      };
    } else calibrationResolution = null;
    const targetUnit = v.targetUnit === 'mm' ? 'mm' : 'px';
    if (targetUnit === 'mm' && !calibrated) throw new Error('毫米判定必须先启用可信标定；未标定请使用 px 判定');
    const threshold = num(v.threshold, { fallback: 115, min: 0, max: 255, name: '阈值' });
    const minArea = num(v.minArea, { fallback: 20, min: 0, max: 1e8, name: '最小面积' });
    const maxArea = num(v.maxArea, { fallback: 12000, min: 0, max: 1e9, name: '最大面积' });
    if (maxArea < minArea) throw new Error('最大面积不能小于最小面积');
    const tolerance = num(v.tolerance, { fallback: 18, min: 0, max: 1e6, name: '公差' });
    let roi = null;
    if (v.roi && typeof v.roi === 'object' && [v.roi.x, v.roi.y, v.roi.width, v.roi.height].some(x => Number(x) > 0)) {
      roi = {
        x: num(v.roi.x, { fallback: 0, min: 0, max: 1e7, integer: true, name: 'ROI X' }),
        y: num(v.roi.y, { fallback: 0, min: 0, max: 1e7, integer: true, name: 'ROI Y' }),
        width: num(v.roi.width, { fallback: 0, min: 0, max: 1e7, integer: true, name: 'ROI 宽' }),
        height: num(v.roi.height, { fallback: 0, min: 0, max: 1e7, integer: true, name: 'ROI 高' })
      };
      if (!roi.width || !roi.height) throw new Error('ROI 宽高必须大于 0；如不使用 ROI，请将 X/Y/宽/高都设为 0');
    }
    return {
      id: String(v.id || crypto.randomUUID()).slice(0, 100),
      name: name.slice(0, 64),
      threshold, minArea, maxArea,
      edgeMin: num(v.edgeMin, { fallback: 55, min: 0, max: 255, name: '边缘低阈值' }),
      edgeMax: num(v.edgeMax, { fallback: 140, min: 0, max: 255, name: '边缘高阈值' }),
      rejectArea: num(v.rejectArea, { fallback: 420, min: 0, max: 1e9, name: '缺陷面积' }),
      targetDiameter: num(v.targetDiameter, { fallback: 120, min: 0, max: 1e9, name: '目标直径' }),
      tolerance,
      pixelScale, calibrated, unit: calibrated ? 'mm' : 'px',
      calibrationId: v.calibrationId ? String(v.calibrationId).slice(0, 100) : null,
      calibrationSource: calibrated ? (v.calibrationSource || calibration?.source || 'manual-confirmed') : null,
      calibrationResolution: calibrated ? calibrationResolution : null,
      targetUnit,
      flowLayout: v.flowLayout && typeof v.flowLayout === 'object' ? {
        positions: v.flowLayout.positions && typeof v.flowLayout.positions === 'object' ? v.flowLayout.positions : {},
        cameraPositions: v.flowLayout.cameraPositions && typeof v.flowLayout.cameraPositions === 'object' ? v.flowLayout.cameraPositions : {}
      } : null,
      operators: Array.isArray(v.operators) ? v.operators.slice(0, 200).map(op => {
        if (!op || typeof op !== 'object' || !/^[A-Za-z][A-Za-z0-9]*$/.test(String(op.id || ''))) throw new Error('算子配置无效');
        const clean = { ...op, id: String(op.id) };
        if (op._uid != null && /^[A-Za-z0-9_-]{1,80}$/.test(String(op._uid))) clean._uid = String(op._uid);
        if (op.position && Number.isFinite(Number(op.position.x)) && Number.isFinite(Number(op.position.y))) clean.position = { x: Number(op.position.x), y: Number(op.position.y) };
        return clean;
      }) : [],
      roi,
      exposure: num(v.exposure, { fallback: 12000, min: 0, max: 1e9, name: '曝光' })
    };
  };

  k.normalizeRecipe = normalize;

  route('get', '/api/recipes', (_req, res) => res.json(db.recipes));

  route('post', '/api/calibration/pixel-scale', (req, res) => {
    try {
      const pixelDistance = num(req.body.pixelDistance, { min: 2, max: 1e7, name: '像素距离' });
      const realDistance = num(req.body.realDistance, { min: 1e-6, max: 1e7, name: '实际距离' });
      const unit = req.body.unit === 'inch' ? 'inch' : 'mm';
      const pixelScale = realDistance / pixelDistance;
      if (!Number.isFinite(pixelScale) || pixelScale > 100) throw new Error('计算出的比例异常（>100/px），请检查实际距离单位和像素距离');
      const id = crypto.randomUUID();
      const calibration = {
        id, pixelScale, unit, pixelDistance, realDistance,
        cameraId: req.body.cameraId != null ? String(req.body.cameraId) : (k.state.camera?.id || null),
        resolution: req.body.width && req.body.height ? { width: Number(req.body.width), height: Number(req.body.height) } : null,
        createdAt: new Date().toISOString(), source: 'two-point'
      };
      if (!Array.isArray(db.calibrations)) db.calibrations = [];
      db.calibrations.unshift(calibration);
      db.calibrations = db.calibrations.slice(0, 100);
      persist();
      res.json({ ...calibration, calibrated: true, message: `已计算并保存：1 px = ${pixelScale} ${unit}。请在配方中启用该标定。` });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('get', '/api/calibrations', (_req, res) => res.json({ calibrations: db.calibrations || [] }));

  route('post', '/api/recipes', (req, res) => {
    try {
      const recipe = normalize(req.body);
      const i = db.recipes.findIndex(x => x.id === recipe.id);
      if (i < 0) db.recipes.push(recipe); else db.recipes[i] = recipe;
      persist();
      res.json(recipe);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('delete', '/api/recipes/:id', (req, res) => {
    if (req.params.id === 'default') return res.status(400).json({ error: '不能删除默认配方' });
    if (!db.recipes.some(r => r.id === req.params.id)) return res.status(404).json({ error: '配方不存在' });
    db.recipes = db.recipes.filter(r => r.id !== req.params.id);
    persist();
    res.json({ ok: true });
  });

  route('get', '/api/recipes/export', (_req, res) => {
    res.header('Content-Type', 'application/json; charset=utf-8').attachment('recipes.json').send(JSON.stringify({ recipes: db.recipes }, null, 2));
  });

  route('post', '/api/recipes/import', (req, res) => {
    // 兼容两种格式：{"recipes":[…]} 与直接导出/手写的数组。
    const list = Array.isArray(req.body) ? req.body : req.body?.recipes;
    if (!Array.isArray(list) || !list.length) return res.status(400).json({ error: '导入内容无效，需 {"recipes":[…]} 或配方数组' });
    try {
      let added = 0, updated = 0;
      for (const v of list) {
        if (!v || !v.name) continue;
        const clean = normalize(v);
        const i = db.recipes.findIndex(x => x.id === clean.id || x.name === clean.name);
        if (i < 0) { db.recipes.push(clean); added++; } else { db.recipes[i] = clean; updated++; }
      }
      persist();
      res.json({ ok: true, added, updated, total: db.recipes.length });
    } catch (e) { res.status(400).json({ error: '导入失败，原配方未被本次内容替换：' + e.message }); }
  });
};
