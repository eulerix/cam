// 检测流水线：两阶段（分析 → 决策 → 执行），把阈值/形态学/边缘参数的选择放到可测试的 JS 侧。
// 阶段一 analyze：解一次图，返回直方图、梯度中位数、Otsu 参考值与前景包围盒；
// 阶段二 execute：按 JS 决定的计划做 ROI 裁剪、滤波、阈值、形态学、轮廓测量、模板匹配、条码解码。
// 与 vision.js 的区别：阈值不再写死 115，ROI 先裁剪再处理，参数全部显式校验且可配置。
'use strict';

const { resolveConfig } = require('./config');
const { resolveRoi } = require('./roi');
const { histogram, chooseThreshold, otsu, triangle, autoCannyThresholds, adaptiveBlockSize } = require('./threshold');
const morphology = require('./morphology');
const barcodeAlgo = require('./barcode');
const { offsetPoint } = require('./roi');

const INPUT_SLOT = '__INPUT__';

function embed(obj) {
  return JSON.stringify(obj).replace(/\\/g, '\\\\').replace(/'''/g, "\\'\\'\\'");
}

const ANALYZE_SCRIPT = `
import cv2, numpy as np, base64, json, time, hashlib, __main__
d = json.loads(r'''__INPUT__''')
t0 = time.perf_counter()
raw = base64.b64decode(d['image'])
im = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
if im is None: raise ValueError('无效图像')
# 解码结果留在 Python 进程内，执行阶段按 imageKey 复用，避免同一帧重复解码与重复传输。
image_key = hashlib.sha1(raw).hexdigest()[:16]
cache = getattr(__main__, '_algo_image_cache', None)
if cache is None:
    cache = {}
    setattr(__main__, '_algo_image_cache', cache)
cache[image_key] = im
while len(cache) > 2:
    cache.pop(next(iter(cache)))
h, w = im.shape[:2]
gray_full = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)
scale = 1.0
max_w = int(d.get('maxWorkingWidth') or 0)
if max_w and w > max_w:
    scale = max_w / float(w)
    gray = cv2.resize(gray_full, (max_w, max(1, int(round(h * scale)))), interpolation=cv2.INTER_AREA)
else:
    gray = gray_full
hist = cv2.calcHist([gray], [0], None, [256], [0, 256]).flatten().astype(np.int64)
hist_list = [int(v) for v in hist]
gx = cv2.Scharr(gray, cv2.CV_16S, 1, 0)
gy = cv2.Scharr(gray, cv2.CV_16S, 0, 1)
mag = cv2.convertScaleAbs(cv2.magnitude(gx.astype(np.float32), gy.astype(np.float32)))
mag_hist = cv2.calcHist([mag], [0], None, [256], [0, 256]).flatten()
mag_cum = np.cumsum(mag_hist)
median_grad = float(np.searchsorted(mag_cum, float(mag.size) / 2.0))
otsu_value, _ = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)
_, mask = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)
clean = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
cnts, _ = cv2.findContours(clean, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
foreground = None
fg_ratio = 0.0
if cnts:
    x, y, bw, bh = cv2.boundingRect(np.vstack(cnts))
    fg_ratio = float(sum(cv2.contourArea(c) for c in cnts)) / float(clean.size)
    foreground = {'x': int(round(x / scale)), 'y': int(round(y / scale)),
                  'width': int(round(bw / scale)), 'height': int(round(bh / scale))}
result = {'width': w, 'height': h, 'analyzeScale': round(scale, 4), 'imageKey': image_key,
          'hist': hist_list, 'meanGray': round(float(gray.mean()), 2), 'stdGray': round(float(gray.std()), 2),
          'medianGradient': round(median_grad, 2), 'otsuValue': int(otsu_value),
          'foreground': foreground, 'foregroundRatio': round(fg_ratio, 4),
          'ms': round((time.perf_counter() - t0) * 1000, 2)}
`;

const EXECUTE_SCRIPT = `
import cv2, numpy as np, base64, json, time, __main__
d = json.loads(r'''__INPUT__''')
def elapsed(t):
    return round((time.perf_counter() - t) * 1000, 2)
t_total = time.perf_counter()
t = time.perf_counter()
im = None
if d.get('imageKey'):
    cache = getattr(__main__, '_algo_image_cache', {})
    im = cache.get(d['imageKey'])
cache_hit = im is not None
if im is None:
    if not d.get('image'):
        raise ValueError('图像缓存未命中且未提供图像')
    im = cv2.imdecode(np.frombuffer(base64.b64decode(d['image']), np.uint8), cv2.IMREAD_COLOR)
if im is None: raise ValueError('无效图像')
ms = {'decode': elapsed(t)}
H, W = im.shape[:2]
plan = d['plan']
roi = plan['roi']
rx, ry, rw, rh = int(roi['x']), int(roi['y']), int(roi['width']), int(roi['height'])
if rw <= 0 or rh <= 0: raise ValueError('ROI 尺寸无效')
crop = im[ry:ry + rh, rx:rx + rw]
t = time.perf_counter()
gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
blur = d.get('blur') or {}
b_method = blur.get('method', 'gaussian')
ksize = int(blur.get('ksize', 5) or 1)
if ksize % 2 == 0: ksize += 1
if b_method == 'gaussian' and ksize > 1:
    gray = cv2.GaussianBlur(gray, (ksize, ksize), float(blur.get('sigma', 0) or 0))
elif b_method == 'median' and ksize > 1:
    gray = cv2.medianBlur(gray, ksize)
ms['preprocess'] = elapsed(t)
thr = plan['threshold']
inverse = bool(thr.get('inverse', True))
mode = cv2.THRESH_BINARY_INV if inverse else cv2.THRESH_BINARY
t = time.perf_counter()
if thr.get('method') == 'adaptive':
    limit = max(3, min(rw, rh))
    block = int(thr['adaptive']['blockSize'])
    if block % 2 == 0: block += 1
    if block >= limit: block = limit - 1 if limit % 2 == 0 else limit
    block = max(3, block)
    binary = cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, mode, block, float(thr['adaptive']['c']))
else:
    _, binary = cv2.threshold(gray, float(thr['value']), 255, mode)
ms['threshold'] = elapsed(t)
t = time.perf_counter()
shape_name = plan.get('morphology', {}).get('shape', 'rect')
for step in plan.get('morphology', {}).get('steps', []):
    k = int(step.get('ksize', 3))
    if k % 2 == 0: k += 1
    k = max(1, k)
    if shape_name == 'ellipse':
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
    elif shape_name == 'cross':
        kernel = cv2.getStructuringElement(cv2.MORPH_CROSS, (k, k))
    else:
        kernel = np.ones((k, k), np.uint8)
    op = cv2.MORPH_OPEN if step.get('op') == 'open' else cv2.MORPH_CLOSE
    binary = cv2.morphologyEx(binary, op, kernel, iterations=max(1, int(step.get('iterations', 1))))
ms['morphology'] = elapsed(t)
edges_px = None
if plan.get('edges', {}).get('enabled'):
    t = time.perf_counter()
    edges = cv2.Canny(gray, float(plan['edges']['low']), float(plan['edges']['high']), apertureSize=3, L2gradient=True)
    edges_px = int(cv2.countNonZero(edges))
    ms['edges'] = elapsed(t)
detect = d['detect']
calibrated = bool(detect.get('calibrated'))
target_unit = detect.get('targetUnit') or 'px'
if target_unit == 'mm' and not calibrated:
    raise ValueError('目标单位为 mm 但未标定，请先完成像素标定或改用 px 判定')
scale = float(detect.get('pixelScale') or 1.0) if calibrated else 1.0
if calibrated and scale <= 0: scale = 1.0
min_area = float(detect.get('minArea', 20))
max_area = float(detect.get('maxArea', 12000))
target = float(detect.get('targetDiameter', 120))
tolerance = float(detect.get('tolerance', 18))
reject_area = float(detect.get('rejectArea', 420))
min_circularity = float(detect.get('minCircularity', 0.38))
t = time.perf_counter()
cnts, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
parts = []
defects = []
ignored = 0
for c in cnts:
    area = cv2.contourArea(c)
    if area < min_area or area > max_area:
        ignored += 1
        continue
    x, y, cw, ch = cv2.boundingRect(c)
    peri = cv2.arcLength(c, True)
    circular = 4 * np.pi * area / (peri * peri) if peri else 0.0
    (cx, cy), rad = cv2.minEnclosingCircle(c)
    diameter_px = rad * 2
    diameter = diameter_px * scale
    width_value = cw * scale
    height_value = ch * scale
    check_value = diameter if (target_unit == 'mm' and calibrated) else diameter_px
    target_value = target
    reasons = []
    if abs(check_value - target_value) > tolerance: reasons.append('diameter_out_of_tolerance')
    if area > reject_area and circular < min_circularity: reasons.append('low_circularity')
    status = 'NG' if reasons else 'OK'
    item = {'x': round(float(cx), 1), 'y': round(float(cy), 1),
            'diameter': round(float(diameter), 3), 'diameterPx': round(float(diameter_px), 3),
            'width': round(float(width_value), 3), 'height': round(float(height_value), 3),
            'widthPx': int(cw), 'heightPx': int(ch),
            'unit': 'mm' if (calibrated and target_unit != 'px') else 'px',
            'circularity': round(float(circular), 3), 'areaPx': round(float(area), 2),
            'status': status, 'reasons': reasons}
    parts.append(item)
    if reasons:
        defects.append(dict(item, type=reasons[0]))
ms['detect'] = elapsed(t)
match = None
if d.get('templateImage'):
    t = time.perf_counter()
    tb = np.frombuffer(base64.b64decode(d['templateImage']), np.uint8)
    timg = cv2.imdecode(tb, cv2.IMREAD_GRAYSCALE)
    if timg is not None and timg.shape[0] <= gray.shape[0] and timg.shape[1] <= gray.shape[1]:
        res = cv2.matchTemplate(gray, timg, cv2.TM_CCOEFF_NORMED)
        _, score, _, loc = cv2.minMaxLoc(res)
        match = {'x': int(loc[0]), 'y': int(loc[1]), 'width': int(timg.shape[1]), 'height': int(timg.shape[0]),
                 'score': round(float(score), 4),
                 'passed': bool(float(score) >= float(d.get('templateThreshold', 0.75)))}
    ms['template'] = elapsed(t)
barcodes = []
barcode_error = None
if (d.get('barcode') or {}).get('enabled'):
    t = time.perf_counter()
    try:
        from pyzbar.pyzbar import decode as zdecode
        for z in zdecode(crop):
            rect = z.rect
            barcodes.append({'text': z.data.decode('utf-8', 'ignore'), 'type': z.type,
                             'rect': {'x': int(rect.left), 'y': int(rect.top), 'width': int(rect.width), 'height': int(rect.height)}})
    except ImportError:
        barcode_error = 'pyzbar 未安装，条码算子未执行'
    except Exception as e:
        barcode_error = '条码解码失败：' + str(e)[:140]
    ms['barcode'] = elapsed(t)
annotated = None
if d.get('annotate'):
    t = time.perf_counter()
    canvas = crop.copy()
    for p in parts:
        color = (60, 200, 120) if p['status'] == 'OK' else (50, 70, 245)
        cx, cy = int(p['x']), int(p['y'])
        r = max(2, int(p['diameterPx'] / 2))
        cv2.circle(canvas, (cx, cy), r, color, 2)
    ok_enc, enc = cv2.imencode('.jpg', canvas, [cv2.IMWRITE_JPEG_QUALITY, 80])
    if ok_enc: annotated = base64.b64encode(enc).decode()
    ms['annotate'] = elapsed(t)
mask_iou = None
if d.get('gtMask'):
    t = time.perf_counter()
    gtb = np.frombuffer(base64.b64decode(d['gtMask']), np.uint8)
    gt = cv2.imdecode(gtb, cv2.IMREAD_GRAYSCALE)
    if gt is not None:
        if gt.shape[0] != H or gt.shape[1] != W:
            gt = cv2.resize(gt, (W, H), interpolation=cv2.INTER_NEAREST)
        gt = gt[ry:ry + rh, rx:rx + rw]
        gt_bin = np.where(gt > 127, 255, 0).astype(np.uint8)
        inter = int(np.count_nonzero(cv2.bitwise_and(binary, gt_bin)))
        union = int(np.count_nonzero(cv2.bitwise_or(binary, gt_bin)))
        mask_iou = round(inter / float(union), 4) if union else None
    ms['evaluate'] = elapsed(t)
mask_png = None
if d.get('returnMask'):
    ok_mask, mask_enc = cv2.imencode('.png', binary)
    if ok_mask: mask_png = base64.b64encode(mask_enc).decode()
ok = bool(parts) and all(p['status'] == 'OK' for p in parts) and not defects
fg_ratio = round(float(cv2.countNonZero(binary)) / float(binary.size), 4)
ms['total'] = elapsed(t_total)
result = {'width': W, 'height': H, 'roi': roi, 'parts': parts, 'defects': defects,
          'decision': 'OK' if ok else 'NG', 'ignoredByArea': ignored, 'contourCount': int(len(cnts)),
          'foregroundRatio': fg_ratio, 'match': match, 'barcodes': barcodes,
          'barcodeError': barcode_error, 'edgesPx': edges_px, 'annotated': annotated,
          'maskIoU': mask_iou, 'mask': mask_png, 'imageCacheHit': bool(cache_hit), 'stageMs': ms}
`;

function buildAnalyzeScript(input) {
  return ANALYZE_SCRIPT.replace(INPUT_SLOT, embed(input));
}

function buildExecuteScript(input) {
  return EXECUTE_SCRIPT.replace(INPUT_SLOT, embed(input));
}

/**
 * 根据分析结果和配置生成可执行计划（纯函数，便于单测）。
 */
function resolvePlan(analysis, config, options = {}) {
  const warnings = [];
  const width = Number(analysis.width) || 0;
  const height = Number(analysis.height) || 0;
  if (!width || !height) throw new Error('分析结果缺少图像尺寸');
  const roiCfg = config.preprocess.roi;
  let roi;
  let roiSource = 'manual';
  if (roiCfg.auto && analysis.foreground && analysis.foreground.width > 0 && analysis.foreground.height > 0) {
    roi = resolveRoi(analysis.foreground, width, height, { padding: roiCfg.padding, align: roiCfg.align, minSize: roiCfg.minSize });
    roiSource = 'auto';
    warnings.push(`自动 ROI：${roi.width}×${roi.height} @ (${roi.x},${roi.y})，前景占比 ${(analysis.foregroundRatio * 100).toFixed(1)}%`);
  } else {
    roi = resolveRoi(roiCfg, width, height, { padding: roiCfg.padding, align: roiCfg.align, minSize: roiCfg.minSize });
    if (roi.full) roiSource = 'full';
  }
  warnings.push(...(roi.warnings || []));
  roi = { x: roi.x, y: roi.y, width: roi.width, height: roi.height, full: Boolean(roi.full) };

  const hist = analysis.hist || histogram([]);
  const tCfg = config.threshold;
  let threshold;
  if (tCfg.method === 'adaptive') {
    threshold = {
      method: 'adaptive', value: 0, inverse: tCfg.inverse,
      adaptive: { blockSize: adaptiveBlockSize(roi.width, roi.height, tCfg.adaptive.blockSize), c: tCfg.adaptive.c },
      detail: { reason: 'configured-adaptive' }
    };
  } else if (tCfg.method === 'fixed') {
    threshold = { method: 'fixed', value: tCfg.value, inverse: tCfg.inverse, detail: { reason: 'configured-fixed' } };
  } else if (tCfg.method === 'otsu') {
    const value = otsu(hist).threshold;
    threshold = { method: 'fixed', value, inverse: tCfg.inverse, detail: { reason: 'configured-otsu', eta: otsu(hist).eta } };
  } else if (tCfg.method === 'triangle') {
    const value = triangle(hist).threshold;
    threshold = { method: 'fixed', value, inverse: tCfg.inverse, detail: { reason: 'configured-triangle' } };
  } else {
    const picked = chooseThreshold(hist, {
      minSeparation: tCfg.auto.minSeparation,
      minContrast: tCfg.auto.minContrast,
      minBimodality: tCfg.auto.minBimodality,
      fallback: tCfg.auto.fallback,
      fixedValue: tCfg.value
    });
    threshold = {
      method: 'fixed', value: picked.value, inverse: tCfg.inverse,
      detail: {
        reason: picked.reason, eta: picked.eta, bimodality: picked.bimodality,
        confidence: picked.confidence, selected: picked.method
      }
    };
    warnings.push(...(picked.warnings || []));
  }

  const morph = morphology.plan(config.morphology);
  warnings.push(...(morph.warnings || []));
  const eCfg = config.edges;
  let edges = { enabled: Boolean(eCfg.enabled), method: eCfg.method, low: eCfg.low, high: eCfg.high };
  if (edges.enabled) {
    if (eCfg.method === 'auto-canny' || eCfg.low <= 0 || eCfg.high <= 0) {
      const auto = autoCannyThresholds(Number(analysis.medianGradient) || 0, { lowerRatio: eCfg.lowerRatio, upperRatio: eCfg.upperRatio });
      edges = { ...edges, ...auto, enabled: true, method: 'auto-canny' };
    }
  }
  const analysisInfo = {
    meanGray: analysis.meanGray, stdGray: analysis.stdGray,
    medianGradient: analysis.medianGradient, otsuValue: analysis.otsuValue,
    foregroundRatio: analysis.foregroundRatio, analyzeScale: analysis.analyzeScale
  };
  return { roi, roiSource, threshold, morphology: { shape: morph.shape, steps: morph.steps }, edges, analysis: analysisInfo, warnings };
}

function round2(value) { return Math.round((Number(value) || 0) * 100) / 100; }

// 把 barcode 原始解码按码制分组，再交给容错模块做校验/修复/投票。
function consolidateBarcodes(list, config) {
  if (!Array.isArray(list) || !list.length) return [];
  const groups = new Map();
  for (const item of list) {
    const sym = barcodeAlgo.normalizeSymbology(item.type || item.symbology || 'unknown');
    if (!groups.has(sym)) groups.set(sym, []);
    groups.get(sym).push({ text: item.text, symbology: sym, confidence: 0.7 });
  }
  const results = [];
  for (const [sym, decodes] of groups) {
    const merged = barcodeAlgo.consolidate(decodes, {
      minConfidence: config.barcode.minConfidence,
      repair: config.barcode.repair,
      maxRepairDigits: config.barcode.maxRepairDigits
    });
    if (merged) results.push({ ...merged, symbology: sym });
  }
  return results;
}

function pickDetect(source = {}) {
  const keys = ['minArea', 'maxArea', 'targetDiameter', 'tolerance', 'rejectArea', 'minCircularity', 'pixelScale', 'calibrated', 'targetUnit'];
  const out = {};
  for (const key of keys) if (source[key] !== undefined && source[key] !== null) out[key] = source[key];
  return out;
}

/**
 * 创建流水线执行器。
 * @param {{runner:(script:string)=>Promise<any>}} deps runner 负责执行 Python 脚本并返回 JSON
 */
function createPipeline(deps = {}) {
  const { runner } = deps;
  if (typeof runner !== 'function') throw new Error('createPipeline 需要 runner(script) 执行器');
  return {
    async run(image, options = {}) {
      const resolved = resolveConfig(options.config || {});
      const config = resolved.config;
      Object.assign(config.detect, pickDetect(options.recipe));
      const warnings = [...resolved.warnings];
      const start = Date.now();
      const analysis = await runner(buildAnalyzeScript({
        image,
        maxWorkingWidth: config.performance.maxWorkingWidth
      }));
      const plan = resolvePlan(analysis, config, options);
      warnings.push(...plan.warnings);
      const executed = await runner(buildExecuteScript({
        image: analysis.imageKey ? '' : image,
        imageKey: analysis.imageKey || '',
        plan,
        blur: config.preprocess.blur,
        detect: config.detect,
        templateImage: options.templateImage || '',
        templateThreshold: config.template.threshold,
        barcode: { ...config.barcode, enabled: Boolean(config.barcode.enabled || options.decodeBarcode) },
        annotate: options.annotate ?? config.performance.annotate,
        gtMask: options.gtMask || '',
        returnMask: Boolean(options.returnMask)
      }));
      const parts = (executed.parts || []).map(p => offsetPoint(p, plan.roi));
      const defects = (executed.defects || []).map(d => offsetPoint(d, plan.roi));
      const match = executed.match ? { ...offsetPoint(executed.match, plan.roi) } : null;
      const barcodeResults = consolidateBarcodes(executed.barcodes, config);
      for (const item of barcodeResults) warnings.push(...(item.warnings || []));
      const stageMs = {
        ...executed.stageMs,
        analyze: round2(analysis.ms),
        decodeTotal: round2((executed.stageMs?.decode || 0)),
        wall: Date.now() - start
      };
      if (executed.stageMs?.total) stageMs.total = round2(executed.stageMs.total + analysis.ms);
      return {
        width: executed.width, height: executed.height,
        roi: plan.roi, roiSource: plan.roiSource, plan,
        parts, defects, decision: executed.decision,
        ignoredByArea: executed.ignoredByArea, contourCount: executed.contourCount,
        foregroundRatio: executed.foregroundRatio,
        match, barcodes: executed.barcodes, barcodeResults,
        barcodeError: executed.barcodeError, edgesPx: executed.edgesPx,
        annotated: executed.annotated,
        maskIoU: executed.maskIoU ?? null,
        mask: executed.mask || null,
        imageCacheHit: Boolean(executed.imageCacheHit),
        stageMs, warnings
      };
    }
  };
}

module.exports = {
  createPipeline, resolvePlan, buildAnalyzeScript, buildExecuteScript,
  consolidateBarcodes, pickDetect, ANALYZE_SCRIPT, EXECUTE_SCRIPT
};
