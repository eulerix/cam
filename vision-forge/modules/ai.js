// AI 视觉模块：YOLO 目标检测/分割、模型管理、常驻推理会话
const fs = require('node:fs');
const path = require('node:path');

module.exports = (k) => {
  const { route, state, runPythonWorker, db, persist, DATA } = k;
  const MODEL_DIR = path.join(DATA, 'models');
  if (!fs.existsSync(MODEL_DIR)) fs.mkdirSync(MODEL_DIR, { recursive: true });

  const localModels = () => fs.readdirSync(MODEL_DIR).filter(f => f.endsWith('.pt')).map(f => ({ name: f, path: path.join(MODEL_DIR, f), size: fs.statSync(path.join(MODEL_DIR, f)).size }));

  // ---------- 分类模型注册表：版本、指标、发布/回滚 ----------
  const REGISTRY_FILE = path.join(MODEL_DIR, 'registry.json');
  const emptyRegistry = () => ({ version: 1, updatedAt: null, models: [] });
  let registry;
  try {
    registry = fs.existsSync(REGISTRY_FILE) ? JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')) : emptyRegistry();
  } catch (e) {
    throw new Error(`分类模型注册表读取失败，已停止启动以免覆盖：${REGISTRY_FILE}: ${e.message}`);
  }
  if (!Array.isArray(registry.models)) registry.models = [];
  const saveRegistry = () => {
    registry.updatedAt = new Date().toISOString();
    const tmp = `${REGISTRY_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(registry, null, 2), 'utf8');
    fs.renameSync(tmp, REGISTRY_FILE);
  };
  const findModel = id => registry.models.find(m => m.id === String(id));
  const activeVersionOf = model => (model.versions || []).find(v => v.version === model.activeVersion) || null;
  const publicVersion = v => ({
    version: v.version, file: path.basename(v.file), createdAt: v.createdAt, publishedAt: v.publishedAt || null,
    metrics: v.metrics || null, confusionMatrix: v.confusionMatrix || null, classMetrics: v.classMetrics || [],
    classes: v.classes || [], datasetId: v.datasetId || null, datasetName: v.datasetName || null,
    samples: v.samples ?? null, trainSamples: v.trainSamples ?? null, valSamples: v.valSamples ?? null,
    epochs: v.epochs ?? null, inputSize: v.inputSize || 48, durationMs: v.durationMs ?? null
  });
  const publicModel = model => ({
    id: model.id, name: model.name, task: model.task || 'classification',
    createdAt: model.createdAt, updatedAt: model.updatedAt, activeVersion: model.activeVersion,
    versions: [...(model.versions || [])].sort((a, b) => b.version - a.version).map(publicVersion),
    active: activeVersionOf(model) ? publicVersion(activeVersionOf(model)) : null
  });
  const listClassificationModels = () => registry.models.map(publicModel);

  function prepareClassifier({ modelId, modelName, datasetName }) {
    let model = modelId ? findModel(modelId) : null;
    if (modelId && !model) throw new Error(`分类模型不存在：${modelId}`);
    if (!model) {
      const id = `clf-${k.crypto.randomUUID().slice(0, 8)}`;
      const name = String(modelName || datasetName || '分类模型').trim().slice(0, 40) || '分类模型';
      model = { id, name, task: 'classification', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), activeVersion: null, versions: [] };
    }
    const version = (model.versions || []).reduce((max, v) => Math.max(max, Number(v.version) || 0), 0) + 1;
    const base = `${model.id}-v${version}`;
    return {
      modelId: model.id, modelName: model.name, version,
      onnxFile: `${base}.onnx`, metaFile: `${base}.json`,
      onnxPath: path.join(MODEL_DIR, `${base}.onnx`), metaPath: path.join(MODEL_DIR, `${base}.json`),
      isNew: !findModel(model.id)
    };
  }

  function commitClassifier(prepared, meta) {
    let model = findModel(prepared.modelId);
    if (!model) {
      model = {
        id: prepared.modelId, name: prepared.modelName, task: 'classification',
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), activeVersion: null, versions: []
      };
      registry.models.push(model);
    }
    const version = {
      version: prepared.version, file: prepared.onnxPath, metaFile: prepared.metaPath,
      createdAt: new Date().toISOString(), publishedAt: new Date().toISOString(),
      metrics: meta.metrics || null, confusionMatrix: meta.confusionMatrix || null,
      classMetrics: meta.classMetrics || [], classes: meta.classes || [],
      datasetId: meta.datasetId || null, datasetName: meta.datasetName || null,
      samples: meta.samples ?? null, trainSamples: meta.trainSamples ?? null, valSamples: meta.valSamples ?? null,
      epochs: meta.epochs ?? null, bestEpoch: meta.bestEpoch ?? null, inputSize: meta.inputSize || 48,
      durationMs: meta.durationMs ?? null
    };
    model.versions.push(version);
    model.activeVersion = version.version;
    model.updatedAt = new Date().toISOString();
    saveRegistry();
    return { model: publicModel(model), version: publicVersion(version) };
  }

  // 解析算子引用：registry:<id>（发布版本）或 data/models 下的 .onnx 文件。
  function resolveClassifier(ref, version) {
    const raw = String(ref || '').trim();
    if (!raw) throw new Error('深度学习分类算子未选择模型：请先在“数据集与训练”中训练并发布模型');
    const modelId = raw.replace(/^registry:/i, '');
    const model = findModel(modelId);
    if (model) {
      const ver = model.versions.find(v => v.version === Number(version || model.activeVersion));
      if (!ver) throw new Error(`分类模型 ${model.name} 没有可用版本${version ? ` v${version}` : ''}，请先发布一个版本`);
      if (!fs.existsSync(ver.file)) throw new Error(`分类模型文件缺失：${path.basename(ver.file)}，请重新训练或检查 data/models 目录`);
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(ver.metaFile, 'utf8')); } catch (e) {
        throw new Error(`分类模型元数据读取失败：${path.basename(ver.metaFile)}：${e.message}`);
      }
      return {
        onnx: ver.file, modelId: model.id, modelName: model.name, version: ver.version,
        classes: ver.classes?.length ? ver.classes : (meta.classes || []),
        inputSize: ver.inputSize || meta.inputSize || 48
      };
    }
    const base = path.basename(raw.replace(/[\\/]+/g, '/'));
    if (!/\.onnx$/i.test(base)) throw new Error(`分类模型引用无效：${raw}。请选择已发布的分类模型，或使用 data/models 下的 .onnx 文件`);
    const onnx = path.join(MODEL_DIR, base);
    if (!fs.existsSync(onnx)) throw new Error(`未找到分类模型 ${base}：请先训练模型，或把 .onnx 与同名 .json 放入 data/models（离线环境不会联网下载）`);
    const metaFile = onnx.replace(/\.onnx$/i, '.json');
    if (!fs.existsSync(metaFile)) throw new Error(`缺少分类模型元数据 ${path.basename(metaFile)}：需要包含 classes 与 inputSize 的同名 JSON`);
    let meta;
    try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch (e) {
      throw new Error(`分类模型元数据解析失败：${path.basename(metaFile)}：${e.message}`);
    }
    const classes = Array.isArray(meta.classes) ? meta.classes.map(c => typeof c === 'string' ? { id: c, name: c } : { id: c.id || c.name, name: c.name || c.id }) : [];
    if (!classes.length) throw new Error(`分类模型元数据缺少 classes：${path.basename(metaFile)}`);
    return { onnx, modelId: null, modelName: base.replace(/\.onnx$/i, ''), version: null, classes, inputSize: Number(meta.inputSize) || 48 };
  }
  k.aiRegistry = { get: () => registry, list: listClassificationModels, prepareClassifier, commitClassifier, resolveClassifier };
  k.resolveClassifierModel = resolveClassifier;

  const confOf = (value) => {
    if (value === undefined || value === null || value === '') return 0.5;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error('置信度 conf 必须是 0~1 之间的数字');
    return n;
  };
  const imgszOf = (value) => {
    if (value === undefined || value === null || value === '') return 640;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 32 || n > 8192) throw new Error('输入尺寸 imgsz 必须是 32~8192 之间的数字');
    return Math.round(n);
  };

  // 离线产线：模型只从 data/models 解析，绝不触发 ultralytics 的联网下载。
  const resolveModel = (name) => {
    const requested = String(name || state.yoloModel || 'yolov8n.pt').trim().replace(/[\\/]+/g, '/');
    const base = path.basename(requested);
    if (!/\.pt$/i.test(base)) throw new Error(`仅支持 .pt 模型：${requested}`);
    if (requested !== base && path.dirname(path.resolve(requested)) !== path.resolve(MODEL_DIR)) {
      throw new Error(`模型必须位于 data/models：${requested}。离线环境不会从其他目录加载或联网下载`);
    }
    const full = path.join(MODEL_DIR, base);
    if (!fs.existsSync(full)) throw new Error(`未找到模型 ${base}：请将 .pt 放入 data/models 后重试（离线环境不会自动下载）`);
    return full;
  };
  k.resolveYoloModel = resolveModel;
  k.yoloConf = confOf;

  const SESSION_SCRIPT = `
import json, os, time, base64 as b64
import cv2, numpy as np
_models = globals().setdefault('_yolo_models', {})
def get_model(name):
    if name not in _models:
        from ultralytics import YOLO
        _models[name] = YOLO(name)
    return _models[name]

req = json.loads(r'''__INPUT__''')
t0 = time.time()
model = get_model(req['model'])
image_bytes = b64.b64decode(req['image_b64'].split(',', 1)[-1])
image = cv2.imdecode(np.frombuffer(image_bytes, np.uint8), cv2.IMREAD_COLOR)
if image is None: raise ValueError('无效图像')
results = model.predict(image, conf=float(req.get('conf', 0.5)), imgsz=int(req.get('imgsz', 640)), verbose=False)[0]
detections = []
names = results.names
annotated = results.plot()
import base64 as b64
for box in results.boxes:
    x1, y1, x2, y2 = [round(float(v), 1) for v in box.xyxy[0].tolist()]
    detections.append({
        'cls': names[int(box.cls)], 'conf': round(float(box.conf), 3),
        'x': round(min(x1, x2), 1), 'y': round(min(y1, y2), 1),
        'width': round(abs(x2 - x1), 1), 'height': round(abs(y2 - y1), 1)
    })
import cv2
out = cv2.imencode('.jpg', annotated, [cv2.IMWRITE_JPEG_QUALITY, 85])[1]
result = {
    'detections': detections,
    'count': len(detections),
    'classes': sorted({d['cls'] for d in detections}),
    'model': req['model'],
    'ms': round((time.time() - t0) * 1000, 1),
    'image': b64.b64encode(out).decode()
}
`;

  k.runYOLO = async (image, opts = {}) => {
    const modelPath = resolveModel(opts.model);
    const input = SESSION_SCRIPT.replace('__INPUT__', JSON.stringify({
      image_b64: `data:image/jpeg;base64,${image}`,
      model: modelPath,
      conf: confOf(opts.conf), imgsz: imgszOf(opts.imgsz)
    }).replace(/\\/g, '\\\\').replace(/'''/g, "\\'\\'\\'"));
    try {
      const output = await runPythonWorker(input, opts.timeoutMs || 120000);
      return typeof output === 'string' ? JSON.parse(output) : output;
    } catch (e) {
      throw new Error(`YOLO 推理失败（${path.basename(modelPath)}）：${e.message}。请确认已安装 ultralytics/torch，模型与类别匹配，且 GPU/CPU 内存充足`);
    }
  };

  // 模型库：列出 / 下载预训练模型
  route('get', '/api/yolo/models', async (_req, res) => {
    res.json({ models: localModels(), active: state.yoloModel || null, presets: ['yolov8n.pt', 'yolov8s.pt'], classification: listClassificationModels() });
  });

  // AI 模型管理：分类模型版本、指标、发布与回滚
  route('get', '/api/ai/models', (_req, res) => {
    res.json({ models: listClassificationModels(), yolo: localModels(), activeYolo: state.yoloModel || null });
  });

  route('get', '/api/ai/models/:id', (req, res) => {
    const model = findModel(req.params.id);
    if (!model) return res.status(404).json({ error: `分类模型不存在：${req.params.id}` });
    res.json(publicModel(model));
  });

  route('post', '/api/ai/models/:id/publish', (req, res) => {
    try {
      const model = findModel(req.params.id);
      if (!model) return res.status(404).json({ error: `分类模型不存在：${req.params.id}` });
      const version = model.versions.find(v => v.version === Number(req.body.version));
      if (!version) throw new Error(`模型 ${model.name} 没有版本 v${req.body.version}`);
      if (!fs.existsSync(version.file)) throw new Error(`版本文件缺失：${path.basename(version.file)}，无法发布`);
      model.activeVersion = version.version;
      version.publishedAt = new Date().toISOString();
      model.updatedAt = new Date().toISOString();
      saveRegistry();
      res.json({ ok: true, model: publicModel(model) });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('post', '/api/ai/models/:id/rollback', (req, res) => {
    try {
      const model = findModel(req.params.id);
      if (!model) return res.status(404).json({ error: `分类模型不存在：${req.params.id}` });
      const versions = [...model.versions].sort((a, b) => a.version - b.version);
      const current = versions.findIndex(v => v.version === model.activeVersion);
      if (current <= 0) throw new Error(`模型 ${model.name} 没有更早的版本可回滚${current === 0 ? '（当前已是 v' + versions[0].version + '）' : ''}`);
      const target = versions[current - 1];
      if (!fs.existsSync(target.file)) throw new Error(`回滚目标文件缺失：${path.basename(target.file)}`);
      model.activeVersion = target.version;
      target.publishedAt = new Date().toISOString();
      model.updatedAt = new Date().toISOString();
      saveRegistry();
      res.json({ ok: true, model: publicModel(model), rolledBackTo: target.version });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('post', '/api/ai/models/:id/export', (req, res) => {
    try {
      const model = findModel(req.params.id);
      if (!model) return res.status(404).json({ error: `分类模型不存在：${req.params.id}` });
      const version = model.versions.find(v => v.version === Number(req.body.version || model.activeVersion));
      if (!version) throw new Error(`模型 ${model.name} 没有可用版本，无法导出`);
      if (!fs.existsSync(version.file)) throw new Error(`模型文件缺失：${path.basename(version.file)}`);
      const exportDir = path.join(MODEL_DIR, 'exports');
      if (!fs.existsSync(exportDir)) fs.mkdirSync(exportDir, { recursive: true });
      const base = `${model.id}-v${version.version}`;
      const target = path.join(exportDir, `${base}.onnx`);
      fs.copyFileSync(version.file, target);
      if (fs.existsSync(version.metaFile)) fs.copyFileSync(version.metaFile, path.join(exportDir, `${base}.json`));
      res.json({ ok: true, file: path.basename(target), path: target, download: `/api/ai/models/${encodeURIComponent(model.id)}/versions/${version.version}/download` });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('get', '/api/ai/models/:id/versions/:version/download', (req, res) => {
    try {
      const model = findModel(req.params.id);
      if (!model) return res.status(404).json({ error: `分类模型不存在：${req.params.id}` });
      const version = model.versions.find(v => v.version === Number(req.params.version));
      if (!version) return res.status(404).json({ error: `版本不存在：v${req.params.version}` });
      if (!fs.existsSync(version.file)) return res.status(404).json({ error: `模型文件缺失：${path.basename(version.file)}` });
      res.download(version.file, `${model.id}-v${version.version}.onnx`);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('post', '/api/yolo/models/active', async (req, res) => {
    try {
      const model = String(req.body.model || '').trim();
      if (!model || model.length > 180 || /[\\/]/.test(model) || !/^[A-Za-z0-9._-]+$/.test(model)) {
        return res.status(400).json({ error: '模型名无效：只接受 data/models 下的文件名，不能带路径' });
      }
      const full = path.join(MODEL_DIR, model);
      if (!fs.existsSync(full)) return res.status(400).json({ error: `data/models 下未找到 ${model}；离线环境不会自动下载，请先把模型放入该目录` });
      state.yoloModel = model;
      res.json({ ok: true, active: model });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('post', '/api/yolo/detect', async (req, res) => {
    try {
      const image = String(req.body.image || state.frame.image || '').replace(/^data:image\/\w+;base64,/, '');
      if (!image) throw new Error('请先上传图像');
      res.json(await k.runYOLO(image, req.body));
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  k.inspectWithYOLO = async (image, recipe, options = {}) => {
    k.assertCalibrationForFrame?.(recipe, options.frame);
    const t0 = Date.now();
    const y = recipe.operators?.find(o => o.id === 'yolo');
    const [cv, yolo] = await Promise.all([
      k.runVision(image, { ...recipe, operators: recipe.operators.filter(o => o.id !== 'yolo') }),
      y ? k.runYOLO(image, y) : Promise.resolve(null)
    ]);
    const classes = yolo?.classes || [];
    const required = String(y?.required || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const forbidden = String(y?.forbidden || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const missing = required.filter(c => !classes.includes(c));
    const forbiddenFound = forbidden.filter(c => classes.includes(c));
    const decision = cv.decision === 'NG' || missing.length > 0 || forbiddenFound.length > 0 ? 'NG' : 'OK';
    const failureReasons = [...(cv.failureReasons || [])];
    if (missing.length) failureReasons.push({ code: 'YOLO_REQUIRED_MISSING', message: `缺少必检目标：${missing.join(', ')}` });
    if (forbiddenFound.length) failureReasons.push({ code: 'YOLO_FORBIDDEN_FOUND', message: `发现禁止目标：${forbiddenFound.join(', ')}` });
    const result = {
      ...cv, decision, failureReasons,
      defects: [...(cv.defects || []), ...missing.map(c => ({ type: 'requiredMissing', cls: c })), ...forbiddenFound.map(c => ({ type: 'forbiddenFound', cls: c }))],
      image: yolo?.image || cv.image,
      opTimings: [...(cv.opTimings || []), ...(yolo ? [{ id: 'yolo', ms: yolo.ms }] : [])]
    };
    return k.finalizeInspectionRecord(result, recipe, {
      ...options, ms: Date.now() - t0,
      yolo: yolo ? { model: yolo.model, detections: yolo.detections, classes } : null
    });
  };

  // 视觉流程中的分类算子：把注册表引用解析成 data/models 下的具体 ONNX 与类别表。
  // 只注入到本次执行的副本，不把绝对路径写回配方。
  k.prepareRecipeAI = (recipe) => {
    const ops = recipe?.operators || [];
    if (!ops.some(o => o && o.id === 'dlClassify' && !o.disabled && o.enabled !== false)) return recipe;
    return {
      ...recipe,
      operators: ops.map(op => {
        if (!op || op.id !== 'dlClassify' || op.disabled || op.enabled === false) return op;
        return { ...op, _dlModel: resolveClassifier(op.model, op.modelVersion) };
      })
    };
  };
};
