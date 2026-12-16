// ONNX 推理（优化版）：会话复用 + 首次 warmup + ROI 裁剪 + numpy letterbox。
// 与 modules/onnx.js 的 INFER_SCRIPT 行为保持一致（YOLOv8 输出解析、NMS、坐标映射），
// 差异只在性能路径：会话参数显式设置、避免重复创建会话、下行缩放用 INTER_AREA、可在 ROI 上推理。
// 限制：不修改模型本身，不联网下载模型；精度收益来自预处理与 ROI，不改变网络权重。
'use strict';

const INFER_SCRIPT = `
import json, time, base64
import cv2, numpy as np
import onnxruntime as ort

req = json.loads(r'''__INPUT__''')
def elapsed(t):
    return round((time.perf_counter() - t) * 1000, 2)
t_all = time.perf_counter()
ms = {}
t = time.perf_counter()
im = cv2.imdecode(np.frombuffer(base64.b64decode(req['image'].split(',', 1)[-1]), np.uint8), cv2.IMREAD_COLOR)
if im is None: raise ValueError('无效图像')
H, W = im.shape[:2]
roi = req.get('roi')
if roi and roi.get('width') and roi.get('height'):
    pad = int(req.get('roiPadding') or 0)
    x0 = max(0, int(roi['x']) - pad); y0 = max(0, int(roi['y']) - pad)
    x1 = min(W, int(roi['x']) + int(roi['width']) + pad); y1 = min(H, int(roi['y']) + int(roi['height']) + pad)
    crop = im[y0:y1, x0:x1]
    ox, oy = x0, y0
else:
    crop = im
    ox, oy = 0, 0
ms['decode'] = elapsed(t)

t = time.perf_counter()
# 会话缓存必须放在 __main__：core.js 每个请求用新的 scope 执行 exec，
# 用 globals() 存缓存会随 scope 重建而丢失（现有 onnx.js 每帧都重建会话，约 80ms/帧）。
import __main__
sessions = getattr(__main__, '_algo_onnx_sessions', None)
if sessions is None:
    sessions = {}
    setattr(__main__, '_algo_onnx_sessions', sessions)
threads = int(req.get('threads') or 0)
key = (req['onnx'], threads)
created = False
if key not in sessions:
    so = ort.SessionOptions()
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    so.log_severity_level = 3
    if threads > 0:
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
    sessions[key] = ort.InferenceSession(req['onnx'], so, providers=['CPUExecutionProvider'])
    created = True
sess = sessions[key]
input_meta = sess.get_inputs()[0]
input_name = input_meta.name
shape = input_meta.shape
imgsz = int(shape[2]) if len(shape) > 2 and isinstance(shape[2], int) else 640
ms['session'] = elapsed(t)

t = time.perf_counter()
h0, w0 = crop.shape[:2]
scale = min(imgsz / float(h0), imgsz / float(w0))
nw, nh = max(1, round(w0 * scale)), max(1, round(h0 * scale))
interp = cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR
resized = cv2.resize(crop, (nw, nh), interpolation=interp)
canvas = np.full((imgsz, imgsz, 3), 114, np.uint8)
top, left = (imgsz - nh) // 2, (imgsz - nw) // 2
canvas[top:top + nh, left:left + nw] = resized
blob = np.ascontiguousarray(canvas[:, :, ::-1].transpose(2, 0, 1)[None]).astype(np.float32) / 255.0
ms['preprocess'] = elapsed(t)

warmup_ms = None
if created and req.get('warmup', True):
    tw = time.perf_counter()
    sess.run(None, {input_name: blob})
    warmup_ms = elapsed(tw)

t = time.perf_counter()
pred = sess.run(None, {input_name: blob})[0]
ms['infer'] = elapsed(t)

t = time.perf_counter()
pred = np.squeeze(pred, 0)
if pred.shape[0] > pred.shape[1]:
    pred = pred.T
conf_thres = float(req.get('conf', 0.5))
confs = pred[4:, :]
cls_ids = np.argmax(confs, 0)
scores = confs.max(0)
keep = scores >= conf_thres
boxes = pred[:4, keep].T.astype(float).tolist()
scores_l = scores[keep].astype(float).tolist()
cls_ids_k = cls_ids[keep]
idx = cv2.dnn.NMSBoxes(boxes, scores_l, conf_thres, 0.45) if boxes else []
detections = []
names = req.get('names') or []
for i in (np.array(idx).flatten() if len(idx) else []):
    x, y, w, h = boxes[i]
    x1, y1 = (x - w / 2 - left) / scale + ox, (y - h / 2 - top) / scale + oy
    x2, y2 = (x + w / 2 - left) / scale + ox, (y + h / 2 - top) / scale + oy
    x1, y1 = max(x1, 0), max(y1, 0)
    x2, y2 = min(x2, W), min(y2, H)
    cls_index = int(cls_ids_k[i])
    detections.append({'cls': names[cls_index] if cls_index < len(names) else str(cls_index),
                       'conf': round(float(scores_l[i]), 3),
                       'x': round(x1, 1), 'y': round(y1, 1),
                       'width': round(x2 - x1, 1), 'height': round(y2 - y1, 1)})
ms['postprocess'] = elapsed(t)
ms['total'] = elapsed(t_all)
result = {'detections': detections, 'count': len(detections),
          'classes': sorted({d['cls'] for d in detections}), 'onnx': req['onnx'],
          'imgsz': imgsz, 'sessionCreated': created, 'warmupMs': warmup_ms,
          'roi': {'x': ox, 'y': oy, 'width': crop.shape[1], 'height': crop.shape[0]},
          'ms': ms['total'], 'stageMs': ms}
`;

function embed(obj) {
  return JSON.stringify(obj).replace(/\\/g, '\\\\').replace(/'''/g, "\\'\\'\\'");
}

function buildInferScript(input) {
  return INFER_SCRIPT.replace('__INPUT__', embed(input));
}

function createInfer(deps = {}) {
  const { runner } = deps;
  if (typeof runner !== 'function') throw new Error('createInfer 需要 runner(script) 执行器');
  return {
    async run(image, options = {}) {
      if (!options.onnx) throw new Error('缺少 onnx 模型路径');
      return runner(buildInferScript({
        image,
        onnx: options.onnx,
        conf: options.conf ?? 0.5,
        names: options.names || [],
        roi: options.roi || null,
        roiPadding: options.roiPadding ?? 0,
        threads: options.threads ?? 0,
        warmup: options.warmup !== false
      }));
    }
  };
}

module.exports = { createInfer, buildInferScript, INFER_SCRIPT };
