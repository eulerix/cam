// AI 视觉模块：YOLO 目标检测/分割、模型管理、常驻推理会话
const fs = require('node:fs');
const path = require('node:path');

module.exports = (k) => {
  const { route, state, runPythonWorker, db, persist, DATA } = k;
  const MODEL_DIR = path.join(DATA, 'models');
  if (!fs.existsSync(MODEL_DIR)) fs.mkdirSync(MODEL_DIR, { recursive: true });

  const localModels = () => fs.readdirSync(MODEL_DIR).filter(f => f.endsWith('.pt')).map(f => ({ name: f, path: path.join(MODEL_DIR, f), size: fs.statSync(path.join(MODEL_DIR, f)).size }));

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
    res.json({ models: localModels(), active: state.yoloModel || null, presets: ['yolov8n.pt', 'yolov8s.pt'] });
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
};
