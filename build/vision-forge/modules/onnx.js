// ONNX 推理：YOLO 模型导出 + onnxruntime CPU 前向（letterbox + NMS），不依赖 torch
const fs = require('node:fs');
const path = require('node:path');

module.exports = (k) => {
  const { route, runPythonWorker, state, DATA } = k;
  const MODEL_DIR = path.join(DATA, 'models');
  const confOf = (value) => {
    if (value === undefined || value === null || value === '') return 0.5;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error('置信度 conf 必须是 0~1 之间的数字');
    return n;
  };
  const iouOf = (value) => {
    if (value === undefined || value === null || value === '') return 0.45;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0 || n > 1) throw new Error('NMS 阈值 iou 必须是 0~1 之间的数字');
    return n;
  };
  const normalizeNames = (raw) => {
    if (raw === undefined || raw === null || raw === '') return null;
    if (Array.isArray(raw)) {
      const names = raw.map(v => String(v));
      return names.length ? names : null;
    }
    if (typeof raw === 'object') {
      const names = Object.keys(raw).sort((a, b) => Number(a) - Number(b)).map(key => String(raw[key]));
      return names.length ? names : null;
    }
    throw new Error('类别名 names 必须是数组或 {"0":"类别"} 对象');
  };

  const EXPORT_SCRIPT = `
import json, os
req = json.loads(r'''__INPUT__''')
model_path = req['model'] if os.path.isabs(req['model']) else os.path.join(req['modelDir'], req['model'])
if not os.path.exists(model_path):
    raise ValueError('未找到模型文件：' + model_path + '（离线环境不会自动下载）')
from ultralytics import YOLO
model = YOLO(model_path)
out = model.export(format='onnx', imgsz=int(req.get('imgsz', 640)), simplify=True)
result = {'onnx': out, 'model': req['model']}
`;

  const INFER_SCRIPT = `
import json, time, base64 as b64
import cv2, numpy as np
import onnxruntime as ort

req = json.loads(r'''__INPUT__''')
onnx_path = req['onnx']
sess_opts = ort.SessionOptions()
_sess = globals().setdefault('_onnx_sessions', {})
if onnx_path not in _sess:
    _sess[onnx_path] = ort.InferenceSession(onnx_path, sess_opts, providers=['CPUExecutionProvider'])
sess = _sess[onnx_path]
input_name = sess.get_inputs()[0].name
# 模型输入是固定尺寸（如 640），letterbox 尺寸必须跟随模型而非请求参数
imgsz = int(sess.get_inputs()[0].shape[2]) if isinstance(sess.get_inputs()[0].shape[2], int) else 640

img_bytes = b64.b64decode(req['image_b64'].split(',', 1)[-1])
im = cv2.imdecode(np.frombuffer(img_bytes, np.uint8), cv2.IMREAD_COLOR)
if im is None: raise ValueError('无效图像')
t0 = time.time()

h0, w0 = im.shape[:2]
scale = min(imgsz / h0, imgsz / w0)
nw, nh = round(w0 * scale), round(h0 * scale)
resized = cv2.resize(im, (nw, nh), interpolation=cv2.INTER_LINEAR)
canvas = np.full((imgsz, imgsz, 3), 114, np.uint8)
top, left = (imgsz - nh) // 2, (imgsz - nw) // 2
canvas[top:top + nh, left:left + nw] = resized
blob = cv2.dnn.blobFromImage(canvas, 1 / 255.0, (imgsz, imgsz), swapRB=True)
pred = sess.run(None, {input_name: blob})[0]
pred = np.squeeze(pred, 0)

confs = pred[4:, :]
num_classes = int(confs.shape[0])
names = req.get('names') or []
if not names:
    raise ValueError('未提供类别名：请在 data/models 放置同名 .json（{"0":"类别",...}），或在请求中通过 names 指定')
if len(names) < num_classes:
    raise ValueError('类别名数量（%d）少于模型输出类别数（%d）：请检查 .json 类别表或 names 参数' % (len(names), num_classes))
names = names[:num_classes]
cls_ids = np.argmax(confs, 0); scores = confs.max(0)
conf_thres = float(req.get('conf', 0.5))
iou_thres = float(req.get('iou', 0.45))
keep = scores >= conf_thres
boxes = pred[:4, keep].T.astype(float).tolist()
scores_l = scores[keep].astype(float).tolist()
cls_ids_k = cls_ids[keep]

idx = cv2.dnn.NMSBoxes(boxes, scores_l, conf_thres, iou_thres) if boxes else []

detections = []
for i in np.array(idx).flatten() if len(idx) else []:
    x, y, w, h = boxes[i]
    x1, y1 = (x - w / 2 - left) / scale, (y - h / 2 - top) / scale
    x2, y2 = (x + w / 2 - left) / scale, (y + h / 2 - top) / scale
    detections.append({'cls': names[int(cls_ids_k[i])], 'conf': round(float(scores_l[i]), 3),
        'x': round(max(x1, 0), 1), 'y': round(max(y1, 0), 1),
        'width': round(min(x2, w0) - max(x1, 0), 1), 'height': round(min(y2, h0) - max(y1, 0), 1)})

annotated = im.copy()
for d in detections:
    x, y = int(d['x']), int(d['y'])
    cv2.rectangle(annotated, (x, y), (x + int(d['width']), y + int(d['height'])), (60, 200, 120), 2)
    cv2.putText(annotated, f"{d['cls']} {d['conf']}", (x, max(18, y - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (60, 200, 120), 1)
out = cv2.imencode('.jpg', annotated, [cv2.IMWRITE_JPEG_QUALITY, 85])[1]
result = {'detections': detections, 'count': len(detections),
    'classes': sorted({d['cls'] for d in detections}), 'onnx': onnx_path,
    'ms': round((time.time() - t0) * 1000, 1), 'image': b64.b64encode(out).decode()}
`;

  k.runYOLOOnnx = async (image, opts = {}) => {
    const conf = confOf(opts.conf);
    const iou = iouOf(opts.iou);
    const requested = String(opts.onnx || path.basename(String(opts.model || state.yoloModel || 'yolov8n.pt')).replace(/\.pt$/i, '.onnx'))
      .trim().replace(/[\\/]+/g, '/');
    const onnxFile = path.basename(requested);
    if (!/\.onnx$/i.test(onnxFile)) throw new Error(`仅支持 .onnx 模型：${requested}`);
    if (requested !== onnxFile && path.dirname(path.resolve(requested)) !== path.resolve(MODEL_DIR)) {
      throw new Error(`ONNX 模型必须位于 data/models：${requested}。离线环境不会从其他目录加载或联网下载`);
    }
    const onnxPath = path.join(MODEL_DIR, onnxFile);
    if (!fs.existsSync(onnxPath)) throw new Error(`未找到 ONNX 模型：${onnxFile}，请先调用 /api/yolo/export-onnx 或把 .onnx 放入 data/models`);

    let meta = normalizeNames(opts.names);
    if (!meta) {
      const namesFile = onnxPath.replace(/\.onnx$/i, '.json');
      if (!fs.existsSync(namesFile)) {
        throw new Error(`缺少类别名文件 ${path.basename(namesFile)}：请在 data/models 提供类别名 JSON，或在请求中通过 names 指定（离线环境不会联网下载）`);
      }
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(namesFile, 'utf8'));
      } catch (e) {
        throw new Error(`类别名文件解析失败：${path.basename(namesFile)}：${e.message}`);
      }
      meta = normalizeNames(raw);
      if (!meta) throw new Error(`类别名文件为空：${path.basename(namesFile)}，请补充类别名或通过 names 参数指定`);
    }
    const input = INFER_SCRIPT.replace('__INPUT__', JSON.stringify({
      image_b64: `data:image/jpeg;base64,${image}`,
      onnx: onnxPath, conf, iou,
      names: meta
    }).replace(/\\/g, '\\\\').replace(/'''/g, "\\'\\'\\'"));
    try {
      const output = await runPythonWorker(input, opts.timeoutMs || 60000);
      return typeof output === 'string' ? JSON.parse(output) : output;
    } catch (e) {
      throw new Error(`ONNX 推理失败（${onnxFile}）：${e.message}。请确认模型输入输出格式、类别数与 onnxruntime 安装情况`);
    }
  };

  k.defaultCocoNames = () => ['person','bicycle','car','motorcycle','airplane','bus','train','truck','boat','traffic light','fire hydrant','stop sign','parking meter','bench','bird','cat','dog','horse','sheep','cow','elephant','bear','zebra','giraffe','backpack','umbrella','handbag','tie','suitcase','frisbee','skis','snowboard','sports ball','kite','baseball bat','baseball glove','skateboard','surfboard','tennis racket','bottle','wine glass','cup','fork','knife','spoon','bowl','banana','apple','sandwich','orange','broccoli','carrot','hot dog','pizza','donut','cake','chair','couch','potted plant','bed','dining table','toilet','tv','laptop','mouse','remote','keyboard','cell phone','microwave','oven','toaster','sink','refrigerator','book','clock','vase','scissors','teddy bear','hair drier','toothbrush'];

  route('post', '/api/yolo/export-onnx', async (req, res) => {
    try {
      const modelName = String(req.body.model || state.yoloModel || 'yolov8n.pt').trim().replace(/[\\/]+/g, '/');
      const base = path.basename(modelName);
      if (!/\.pt$/i.test(base)) throw new Error(`仅支持从 .pt 导出：${modelName}`);
      const modelPath = path.join(MODEL_DIR, base);
      if (!fs.existsSync(modelPath)) throw new Error(`未找到模型 ${base}：请将 .pt 放入 data/models（离线环境不会自动下载）`);
      const input = EXPORT_SCRIPT.replace('__INPUT__', JSON.stringify({
        model: modelPath, modelDir: MODEL_DIR, imgsz: req.body.imgsz
      }).replace(/\\/g, '\\\\').replace(/'''/g, "\\'\\'\\'"));
      let output;
      try {
        output = await runPythonWorker(input, 300000);
      } catch (e) {
        throw new Error(`ONNX 导出失败（${base}）：${e.message}。请确认已安装 ultralytics/torch 且模型文件完整`);
      }
      const result = typeof output === 'string' ? JSON.parse(output) : output;
      let namesWarning = null;
      const namesScript = `import json, os
from ultralytics import YOLO
p = ${JSON.stringify(modelPath)}
if not os.path.exists(p): raise ValueError('未找到模型文件：' + p)
print(json.dumps(YOLO(p).names))`;
      try {
        const namesRaw = await k.runPython(namesScript);
        const lastLine = namesRaw.trim().split('\n').pop();
        const names = JSON.parse(lastLine);
        const onnxPath = result.onnx.endsWith('.onnx') ? result.onnx : result.onnx + '.onnx';
        fs.writeFileSync(onnxPath.replace(/\.onnx$/i, '.json'), JSON.stringify(names));
      } catch (e) {
        namesWarning = `导出成功，但类别名文件写入失败：${e.message}。ONNX 推理前请手动补充同名 .json 或通过 names 参数指定`;
      }
      res.json(namesWarning ? { ...result, warning: namesWarning, namesWarning } : result);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('post', '/api/yolo/detect-onnx', async (req, res) => {
    try {
      const image = String(req.body.image || state.frame.image || '').replace(/^data:image\/\w+;base64,/, '');
      if (!image) throw new Error('请先上传图像');
      res.json(await k.runYOLOOnnx(image, req.body));
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
};
