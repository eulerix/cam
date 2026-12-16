// 算法基准：对比「现有 vision.js 默认参数」与「modules/algo 自适应算法」的精度与耗时。
// 覆盖：单帧预处理/分割/测量、模板匹配、ONNX 推理、条码容错。
//
// 用法：
//   node scripts/bench-algo.mjs                 # 默认 5 次取中位数，输出 docs/algo-bench.json
//   node scripts/bench-algo.mjs --reps=8 --out docs/algo-bench.json
//
// 说明：
// - 基线直接调用 modules/vision.js 的 runVision（通过桩内核注入常驻 Python worker），不是复制一份参数模拟；
// - 优化侧调用 modules/algo 的流水线，阈值/形态学参数由算法自动选择；
// - 条码部分不依赖 pyzbar：模拟扫描器“长度正确但某位误读”的输出，对比严格校验、盲目修复与多帧投票修复；
// - ONNX 部分若缺少 onnxruntime 或 data/models/yolov8n.onnx，会自动标记 skipped 而不是失败。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');

const { createScriptRunner } = require('../modules/algo/runtime');
const { createPipeline } = require('../modules/algo/pipeline');
const { createInfer } = require('../modules/algo/infer');
const templateAlgo = require('../modules/algo/template');
const barcodeAlgo = require('../modules/algo/barcode');

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const hit = args.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};
const REPS = Math.max(3, Number(argValue('reps', 5)) || 5);
const OUT = path.resolve(ROOT, argValue('out', 'docs/algo-bench.json'));

const runner = createScriptRunner({ timeoutMs: 180000 });
const pipeline = createPipeline({ runner });
const infer = createInfer({ runner });

const round = (v, digits = 2) => {
  const num = Number(v);
  if (!Number.isFinite(num)) return null;
  const factor = 10 ** digits;
  return Math.round(num * factor) / factor;
};
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.floor(sorted.length / 2)];
};

async function timed(fn, reps = REPS) {
  const times = [];
  let last = null;
  for (let i = 0; i < reps; i++) {
    const start = performance.now();
    last = await fn();
    times.push(performance.now() - start);
  }
  return { first: times[0], median: median(times), min: Math.min(...times), max: Math.max(...times), result: last, times };
}

// 桩内核：让 modules/vision.js 与 modules/onnx.js 以真实代码路径运行，不修改共享文件。
const stubKernel = {
  route() {},
  state: { frame: null, yoloModel: 'yolov8n.pt' },
  db: { recipes: [] },
  persist() {},
  crypto: require('node:crypto'),
  fs,
  path,
  DATA,
  ROOT,
  runPythonWorker: runner,
  runPython: async () => ''
};
require('../modules/vision.js')(stubKernel);
const onnxKernel = { ...stubKernel, route() {} };
require('../modules/onnx.js')(onnxKernel);

const GEN_SCRIPT = `
import cv2, numpy as np, base64

def enc_jpg(im, q=90):
    return base64.b64encode(cv2.imencode('.jpg', im, [cv2.IMWRITE_JPEG_QUALITY, q])[1]).decode()

def enc_png(im):
    return base64.b64encode(cv2.imencode('.png', im)[1]).decode()

def raw_gray(im):
    g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)
    return {'width': int(g.shape[1]), 'height': int(g.shape[0]),
            'data': base64.b64encode(g.tobytes()).decode()}

def marker(size, seed):
    m = np.zeros((size, size, 3), np.uint8)
    rng = np.random.default_rng(seed)
    for y in range(size):
        for x in range(size):
            base = 225 if ((x // 4) + (y // 4)) % 2 == 0 else 28
            v = int(np.clip(base + rng.integers(-12, 13), 0, 255))
            m[y, x] = (v, v, v)
    return m

def scene(w, h, fg=62, bg=232, noise=5, seed=3):
    im = np.full((h, w, 3), bg, np.uint8)
    im = cv2.GaussianBlur(im, (9, 9), 0)
    s = min(w, h)
    # 零件尺寸按像素固定（60/55/58），便于跨分辨率比较处理耗时而不是面积阈值差异
    parts = [(int(w * 0.27), int(h * 0.36), min(int(s * 0.125), 60)),
             (int(w * 0.67), int(h * 0.31), min(int(s * 0.115), 55)),
             (int(w * 0.47), int(h * 0.72), min(int(s * 0.12), 58))]
    for cx, cy, r in parts:
        cv2.circle(im, (cx, cy), r, (fg, fg, fg), -1)
    rng = np.random.default_rng(seed)
    im = np.clip(im.astype(np.int16) + rng.normal(0, noise, im.shape).astype(np.int16), 0, 255).astype(np.uint8)
    im = cv2.GaussianBlur(im, (3, 3), 0)
    gt = np.zeros((h, w), np.uint8)
    for cx, cy, r in parts:
        cv2.circle(gt, (cx, cy), r, 255, -1)
    return im, gt, parts

frames = {}
for label, (w, h) in {'640x480': (640, 480), '1280x720': (1280, 720), '1920x1080': (1920, 1080)}.items():
    im, gt, parts = scene(w, h)
    frames[label] = {'image': enc_jpg(im), 'gtMask': enc_png(gt), 'width': w, 'height': h, 'gtParts': len(parts)}

marker_im, marker_gt, _ = scene(1280, 720, seed=9)
mk = marker(48, 31)
marker_im[361:409, 742:790] = mk
small_im, _, _ = scene(320, 240, seed=11)
small_mk = marker(32, 47)
small_im[91:123, 137:169] = small_mk

result = {
  'frames': frames,
  'opencvTemplate': {'image': enc_jpg(marker_im), 'template': enc_png(cv2.cvtColor(mk, cv2.COLOR_BGR2GRAY)),
                     'truth': {'x': 742, 'y': 361, 'width': 48, 'height': 48}},
  'jsTemplate': {'image': raw_gray(small_im), 'template': raw_gray(small_mk),
                 'truth': {'x': 137, 'y': 91, 'width': 32, 'height': 32}},
};
`;

const BASELINE_RECIPE = {
  id: 'bench-baseline', name: '基准：固定阈值 115',
  minArea: 20, maxArea: 12000, targetDiameter: 120, tolerance: 18,
  rejectArea: 420, minCircularity: 0.38, pixelScale: 1,
  operators: [
    { id: 'gaussian', ksize: 5 },
    { id: 'threshold', value: 115, inverse: true },
    { id: 'open', ksize: 3, iterations: 1 }
  ]
};

const ALGO_RECIPE = { minArea: 20, maxArea: 12000, targetDiameter: 120, tolerance: 18, rejectArea: 420, minCircularity: 0.38 };
const ALGO_CONFIG = {
  threshold: { method: 'auto' },
  morphology: { openKsize: 3, closeKsize: 1 },
  barcode: { enabled: false },
  performance: { annotate: false, maxWorkingWidth: 1280 }
};

const BASELINE_MASK_SCRIPT = `
import cv2, numpy as np, base64, json, time
d = json.loads(r'''__INPUT__''')
t = time.perf_counter()
im = cv2.imdecode(np.frombuffer(base64.b64decode(d['image']), np.uint8), cv2.IMREAD_COLOR)
g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)
g = cv2.GaussianBlur(g, (5, 5), 0)
_, binary = cv2.threshold(g, d['value'], 255, cv2.THRESH_BINARY_INV)
binary = cv2.morphologyEx(binary, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
gt = cv2.imdecode(np.frombuffer(base64.b64decode(d['gtMask']), np.uint8), cv2.IMREAD_GRAYSCALE)
gt = np.where(gt > 127, 255, 0).astype(np.uint8)
inter = int(np.count_nonzero(cv2.bitwise_and(binary, gt)))
union = int(np.count_nonzero(cv2.bitwise_or(binary, gt)))
result = {'iou': round(inter / float(union), 4) if union else None,
          'ms': round((time.perf_counter() - t) * 1000, 2)}
`;

const OPENCV_TEMPLATE_SCRIPT = `
import cv2, numpy as np, base64, json, time
d = json.loads(r'''__INPUT__''')
im = cv2.imdecode(np.frombuffer(base64.b64decode(d['image']), np.uint8), cv2.IMREAD_GRAYSCALE)
tpl = cv2.imdecode(np.frombuffer(base64.b64decode(d['template']), np.uint8), cv2.IMREAD_GRAYSCALE)
def run_full():
    res = cv2.matchTemplate(im, tpl, cv2.TM_CCOEFF_NORMED)
    _, score, _, loc = cv2.minMaxLoc(res)
    return loc, float(score)
def run_roi(roi):
    x, y, w, h = roi
    crop = im[y:y + h, x:x + w]
    res = cv2.matchTemplate(crop, tpl, cv2.TM_CCOEFF_NORMED)
    _, score, _, loc = cv2.minMaxLoc(res)
    return (loc[0] + x, loc[1] + y), float(score)
reps = int(d.get('reps', 5))
full_times = []
roi_times = []
loc_full = None; score_full = None; loc_roi = None; score_roi = None
for i in range(reps):
    t = time.perf_counter(); loc_full, score_full = run_full(); full_times.append((time.perf_counter() - t) * 1000)
# ROI 取真值附近 4 倍模板面积，模拟先粗定位再精匹配
tx, ty = d['truth']['x'], d['truth']['y']
tw, th = d['truth']['width'], d['truth']['height']
roi = (max(0, tx - tw), max(0, ty - th), min(im.shape[1], tx + 2 * tw), min(im.shape[0], ty + 2 * th))
roi = (roi[0], roi[1], roi[2] - roi[0], roi[3] - roi[1])
for i in range(reps):
    t = time.perf_counter(); loc_roi, score_roi = run_roi(roi); roi_times.append((time.perf_counter() - t) * 1000)
mid = lambda arr: sorted(arr)[len(arr) // 2]
result = {'full': {'ms': round(mid(full_times), 2), 'loc': list(loc_full), 'score': round(score_full, 4)},
          'roi': {'ms': round(mid(roi_times), 2), 'loc': list(loc_roi), 'score': round(score_roi, 4), 'rect': list(roi)},
          'reps': reps}
`;

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function corrupt(text, rnd, kind = 'substitution') {
  if (kind === 'transposition') {
    for (let attempt = 0; attempt < 20; attempt++) {
      const i = 1 + Math.floor(rnd() * (text.length - 2));
      if (text[i] !== text[i + 1]) return text.slice(0, i) + text[i + 1] + text[i] + text.slice(i + 2);
    }
    return text;
  }
  const i = Math.floor(rnd() * text.length);
  let digit = Math.floor(rnd() * 10);
  if (String(digit) === text[i]) digit = (digit + 3) % 10;
  return text.slice(0, i) + String(digit) + text.slice(i + 1);
}

function barcodeBenchmark(trials = 500, attempts = 3) {
  const truth = '4006381333931';
  const rnd = lcg(20261216);
  const stats = {
    substitution: { baseline: { recovered: 0, wrong: 0, rejected: 0 }, naiveRepair: { recovered: 0, wrong: 0, rejected: 0 }, consensus: { recovered: 0, wrong: 0, rejected: 0 } },
    transposition: { baseline: { recovered: 0, wrong: 0, rejected: 0 }, naiveRepair: { recovered: 0, wrong: 0, rejected: 0 }, consensus: { recovered: 0, wrong: 0, rejected: 0 } }
  };
  const consensusMs = [];
  for (const kind of ['substitution', 'transposition']) {
    for (let i = 0; i < trials; i++) {
      const decodes = [];
      for (let k = 0; k < attempts; k++) decodes.push({ text: corrupt(truth, rnd, kind), symbology: 'EAN-13' });
      // 基线：只看第一次解码，校验通过才采用
      const firstCheck = barcodeAlgo.validate(decodes[0].text, 'EAN-13');
      const baselineText = firstCheck.valid ? decodes[0].text : null;
      // 盲目修复：校验失败就把第一个修复候选当结果
      let naiveText;
      if (firstCheck.valid) naiveText = decodes[0].text;
      else {
        const fixed = barcodeAlgo.repair(decodes[0].text, 'EAN-13', { maxRepairDigits: 1 });
        naiveText = fixed.candidates.length ? fixed.candidates[0].text : null;
      }
      const start = performance.now();
      const merged = barcodeAlgo.consolidate(decodes, { minConfidence: 0.6, repair: true, maxRepairDigits: 1 });
      consensusMs.push(performance.now() - start);
      const consensusText = merged && merged.trusted ? merged.text : null;
      for (const [label, text] of [['baseline', baselineText], ['naiveRepair', naiveText], ['consensus', consensusText]]) {
        if (!text) stats[kind][label].rejected++;
        else if (text === truth) stats[kind][label].recovered++;
        else stats[kind][label].wrong++;
      }
    }
  }
  const rate = bucket => ({
    recoveryRate: round(bucket.recovered / trials, 3),
    wrongRate: round(bucket.wrong / trials, 3),
    rejectRate: round(bucket.rejected / trials, 3)
  });
  return {
    trials, attempts, truth,
    substitution: { baseline: rate(stats.substitution.baseline), naiveRepair: rate(stats.substitution.naiveRepair), consensus: rate(stats.substitution.consensus) },
    transposition: { baseline: rate(stats.transposition.baseline), naiveRepair: rate(stats.transposition.naiveRepair), consensus: rate(stats.transposition.consensus) },
    consensusMsMedian: round(median(consensusMs), 3)
  };
}

async function run() {
  const startedAt = new Date().toISOString();
  const report = {
    meta: {
      generatedAt: startedAt,
      node: process.version,
      python: process.env.VF_PYTHON || 'python',
      platform: `${os.platform()}-${os.arch()}`,
      reps: REPS,
      note: '基线通过桩内核直接执行 modules/vision.js 与 modules/onnx.js 的真实脚本；优化侧执行 modules/algo。'
    },
    pipeline: {},
    template: {},
    onnx: {},
    barcode: null,
    errors: []
  };

  let frames;
  try {
    frames = await runner(GEN_SCRIPT);
  } catch (e) {
    report.errors.push(`合成帧生成失败：${e.message}`);
    console.error(report.errors[report.errors.length - 1]);
    return report;
  }

  for (const [label, frame] of Object.entries(frames.frames)) {
    const entry = { size: label, pixels: frame.width * frame.height, baseline: {}, algo: {}, algoRoi: {} };
    try {
      const baselineTimer = await timed(() => stubKernel.runVision(frame.image, BASELINE_RECIPE));
      const baseline = baselineTimer.result;
      const opMs = (baseline.opTimings || []).reduce((sum, item) => sum + item.ms, 0);
      const baselineMask = await runner(BASELINE_MASK_SCRIPT.replace('__INPUT__', JSON.stringify({ image: frame.image, gtMask: frame.gtMask, value: 115 })));
      entry.baseline = {
        totalMs: round(baselineTimer.median),
        firstMs: round(baselineTimer.first),
        opsMs: round(opMs),
        opTimings: baseline.opTimings,
        parts: baseline.parts.length,
        decision: baseline.decision,
        maskIoU: baselineMask.iou,
        segmentationMs: baselineMask.ms
      };
    } catch (e) {
      entry.baseline.error = e.message;
    }
    for (const [key, config] of [['algo', ALGO_CONFIG], ['algoRoi', { ...ALGO_CONFIG, preprocess: { roi: { auto: true, padding: 8 } } }]]) {
      try {
        // 计时不含 IoU 评估：评估只在算法之外做一次，避免把基准自身的开销算到算法头上。
        const timer = await timed(() => pipeline.run(frame.image, { recipe: ALGO_RECIPE, config }));
        const result = timer.result;
        let maskIoU = null;
        try {
          const evaluated = await pipeline.run(frame.image, { recipe: ALGO_RECIPE, config, gtMask: frame.gtMask });
          maskIoU = evaluated.maskIoU;
        } catch { /* IoU 评估失败不影响耗时结论 */ }
        entry[key] = {
          totalMs: round(timer.median),
          firstMs: round(timer.first),
          stageMs: {
            analyze: result.stageMs.analyze,
            decode: result.stageMs.decode,
            preprocess: result.stageMs.preprocess,
            threshold: result.stageMs.threshold,
            morphology: result.stageMs.morphology,
            detect: result.stageMs.detect,
            total: result.stageMs.total
          },
          imageCacheHit: result.imageCacheHit,
          parts: result.parts.length,
          decision: result.decision,
          threshold: result.plan.threshold.value,
          thresholdMethod: result.plan.threshold.detail?.selected || 'triangle',
          roi: result.roi,
          maskIoU
        };
      } catch (e) {
        entry[key].error = e.message;
      }
    }
    if (entry.baseline.totalMs && entry.algo.totalMs) {
      entry.speedup = round(entry.baseline.totalMs / entry.algo.totalMs, 2);
    }
    report.pipeline[label] = entry;
  }

  // 模板匹配
  try {
    const ocv = await runner(OPENCV_TEMPLATE_SCRIPT.replace('__INPUT__', JSON.stringify({
      image: frames.opencvTemplate.image,
      template: frames.opencvTemplate.template,
      truth: frames.opencvTemplate.truth,
      reps: REPS
    })));
    const truth = frames.opencvTemplate.truth;
    const err = loc => round(Math.hypot(loc[0] - truth.x, loc[1] - truth.y), 2);
    const js = frames.jsTemplate;
    const toGray = raw => ({
      data: new Uint8Array(Buffer.from(raw.data, 'base64')),
      width: raw.width, height: raw.height
    });
    const image = toGray(js.image);
    const tpl = toGray(js.template);
    const jsTruth = js.truth;
    const pyramidTimer = await timed(() => templateAlgo.match(image, tpl, { threshold: 0.6, nmsRadius: 0.6 }), Math.max(3, REPS));
    const naiveTimer = await timed(() => templateAlgo.matchNaive(image, tpl, { threshold: 0.6 }), 3);
    report.template = {
      opencv: {
        fullFrame: { ms: ocv.full.ms, score: ocv.full.score, loc: ocv.full.loc, errorPx: err(ocv.full.loc) },
        roi: { ms: ocv.roi.ms, score: ocv.roi.score, loc: ocv.roi.loc, errorPx: err(ocv.roi.loc), rect: ocv.roi.rect },
        speedup: ocv.roi.ms > 0 ? round(ocv.full.ms / ocv.roi.ms, 2) : null
      },
      js: {
        truth: jsTruth,
        naive: { ms: round(naiveTimer.median), evaluations: naiveTimer.result.stats.evaluations, errorPx: round(Math.hypot(naiveTimer.result.best.x - jsTruth.x, naiveTimer.result.best.y - jsTruth.y), 2), score: naiveTimer.result.best.score },
        pyramid: { ms: round(pyramidTimer.median), evaluations: pyramidTimer.result.stats.evaluations, errorPx: round(Math.hypot(pyramidTimer.result.best.x - jsTruth.x, pyramidTimer.result.best.y - jsTruth.y), 2), score: pyramidTimer.result.best.score },
        speedup: pyramidTimer.median > 0 ? round(naiveTimer.median / pyramidTimer.median, 2) : null
      }
    };
  } catch (e) {
    report.template.error = e.message;
  }

  // ONNX 推理
  const ONNX_THREADS = Math.max(1, Math.min(4, (os.cpus()?.length || 4) - 1));
  const onnxPath = path.join(DATA, 'models', 'yolov8n.onnx');
  const namesPath = path.join(DATA, 'models', 'yolov8n.json');
  if (!fs.existsSync(onnxPath)) {
    report.onnx.skipped = '未找到 data/models/yolov8n.onnx';
  } else {
    let names = [];
    try {
      const raw = JSON.parse(fs.readFileSync(namesPath, 'utf8'));
      names = Array.isArray(raw) ? raw : Object.keys(raw).sort((a, b) => Number(a) - Number(b)).map(k => raw[k]);
    } catch { /* 类别名缺失时使用空数组，仅影响类别标签 */ }
    for (const label of ['640x480', '1280x720']) {
      const frame = frames.frames[label];
      if (!frame) continue;
      const entry = {};
      try {
        const firstStart = performance.now();
        const first = await onnxKernel.runYOLOOnnx(frame.image, { onnx: 'yolov8n.onnx', conf: 0.25 });
        const firstMs = performance.now() - firstStart;
        const steady = await timed(() => onnxKernel.runYOLOOnnx(frame.image, { onnx: 'yolov8n.onnx', conf: 0.25 }));
        entry.baseline = {
          threads: 0, firstMs: round(firstMs), totalMs: round(steady.median),
          count: steady.result.count, classes: steady.result.classes,
          stageMs: steady.result.ms
        };
        const algoFirstStart = performance.now();
        const algoFirst = await infer.run(frame.image, { onnx: onnxPath, conf: 0.25, names, threads: ONNX_THREADS });
        const algoFirstMs = performance.now() - algoFirstStart;
        const algoSteady = await timed(() => infer.run(frame.image, { onnx: onnxPath, conf: 0.25, names, threads: ONNX_THREADS }));
        entry.optimized = {
          threads: ONNX_THREADS, firstMs: round(algoFirstMs), totalMs: round(algoSteady.median),
          count: algoSteady.result.count, classes: algoSteady.result.classes,
          stageMs: algoSteady.result.stageMs,
          warmupMs: algoFirst.warmupMs,
          sessionCreated: algoFirst.sessionCreated
        };
        // ROI 推理：先跑一次算法流水线拿到前景框，再在半幅区域内推理
        const roiRun = await pipeline.run(frame.image, { recipe: ALGO_RECIPE, config: { ...ALGO_CONFIG, preprocess: { roi: { auto: true, padding: 16 } } } });
        const roi = roiRun.roi && roiRun.roi.width > 0 ? roiRun.roi : null;
        if (roi) {
          const roiSteady = await timed(() => infer.run(frame.image, { onnx: onnxPath, conf: 0.25, names, roi, warmup: false, threads: ONNX_THREADS }));
          entry.roi = {
            totalMs: round(roiSteady.median),
            rect: roi,
            pixels: roi.width * roi.height,
            ratio: round((roi.width * roi.height) / (frame.width * frame.height), 3),
            count: roiSteady.result.count,
            stageMs: roiSteady.result.stageMs
          };
          entry.roi.speedup = round(entry.optimized.totalMs / entry.roi.totalMs, 2);
        }
        entry.speedup = entry.optimized.totalMs > 0 ? round(entry.baseline.totalMs / entry.optimized.totalMs, 2) : null;
        entry.parity = {
          baselineCount: entry.baseline.count,
          optimizedCount: entry.optimized.count,
          sameClasses: JSON.stringify(entry.baseline.classes) === JSON.stringify(entry.optimized.classes)
        };
      } catch (e) {
        entry.error = /onnxruntime|No module|未找到 ONNX/.test(e.message) ? `依赖缺失：${e.message}` : e.message;
      }
      report.onnx[label] = entry;
    }
  }

  report.barcode = barcodeBenchmark(500, 3);

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

  printSummary(report);
  console.log(`\n基准结果已写入：${OUT}`);
  return report;
}

function printSummary(report) {
  console.log('\n=== 单帧预处理/检测（中位数，ms） ===');
  console.log('分辨率      基线总耗时  基线算子  算法总耗时  自动ROI耗时  加速比  基线IoU  算法IoU  目标数(基线/算法)');
  for (const [label, e] of Object.entries(report.pipeline)) {
    if (e.baseline.error || e.algo.error) { console.log(`${label}  失败：${e.baseline.error || e.algo.error}`); continue; }
    console.log([
      label.padEnd(11),
      String(e.baseline.totalMs).padStart(10),
      String(e.baseline.opsMs).padStart(9),
      String(e.algo.totalMs).padStart(11),
      String(e.algoRoi.totalMs ?? '-').padStart(11),
      String(e.speedup ?? '-').padStart(7),
      String(e.baseline.maskIoU ?? '-').padStart(8),
      String(e.algo.maskIoU ?? '-').padStart(8),
      `  ${e.baseline.parts}/${e.algo.parts}`
    ].join(' '));
  }
  if (report.template.opencv) {
    console.log('\n=== 模板匹配 ===');
    console.log(`OpenCV 全幅 ${report.template.opencv.fullFrame.ms}ms（误差 ${report.template.opencv.fullFrame.errorPx}px） / ROI ${report.template.opencv.roi.ms}ms（误差 ${report.template.opencv.roi.errorPx}px）`);
    console.log(`JS ZNCC 全量 ${report.template.js.naive.ms}ms（${report.template.js.naive.evaluations} 次） / 金字塔 ${report.template.js.pyramid.ms}ms（${report.template.js.pyramid.evaluations} 次），加速 ${report.template.js.speedup}x`);
  }
  if (Object.keys(report.onnx).length) {
    console.log('\n=== ONNX 推理 ===');
    for (const [label, e] of Object.entries(report.onnx)) {
      if (typeof e === 'string') { console.log(`${label}: ${e}`); continue; }
      if (e.error) { console.log(`${label}: ${e.error}`); continue; }
      console.log(`${label}: 基线 ${e.baseline.totalMs}ms / 优化 ${e.optimized.totalMs}ms（加速 ${e.speedup}x）` +
        (e.roi ? ` / ROI ${e.roi.totalMs}ms（${e.roi.ratio * 100}% 像素，加速 ${e.roi.speedup}x）` : '') +
        `，检出 ${e.parity.baselineCount}/${e.parity.optimizedCount}`);
    }
  }
  if (report.barcode) {
    console.log('\n=== 条码容错（500 次模拟解码 × 3 次尝试） ===');
    for (const kind of ['substitution', 'transposition']) {
      const b = report.barcode[kind];
      console.log(`${kind}: 基线 恢复 ${(b.baseline.recoveryRate * 100).toFixed(1)}% / 错码 ${(b.baseline.wrongRate * 100).toFixed(1)}%` +
        ` | 盲目修复 恢复 ${(b.naiveRepair.recoveryRate * 100).toFixed(1)}% / 错码 ${(b.naiveRepair.wrongRate * 100).toFixed(1)}%` +
        ` | 投票修复 恢复 ${(b.consensus.recoveryRate * 100).toFixed(1)}% / 错码 ${(b.consensus.wrongRate * 100).toFixed(1)}%`);
    }
  }
}

try {
  await run();
} catch (e) {
  console.error('基准执行失败：', e);
  process.exitCode = 1;
} finally {
  runner.close();
}
