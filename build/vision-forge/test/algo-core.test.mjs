// 算法模块纯 JS 单测：参数、ROI、阈值、形态学、模板匹配、条码容错。
// 不依赖 Python 与 OpenCV，保证算法核心逻辑可快速回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const algo = require('../modules/algo');

const { config, roi, threshold, morphology, template, barcode } = algo;

function makeHist(entries) {
  const hist = new Uint32Array(256);
  for (const [value, count] of entries) hist[value] += count;
  return hist;
}

test('配置校验：偶数核、越界值、非法枚举都被裁剪并给出告警', () => {
  const { config: cfg, warnings } = config.resolveConfig({
    preprocess: { blur: { ksize: 4 } },
    morphology: { openKsize: 6, iterations: 99, maxIterations: 5 },
    threshold: { method: '不存在的阈值法' },
    detect: { minArea: 50, maxArea: 5 }
  });
  assert.equal(cfg.preprocess.blur.ksize % 2, 1);
  assert.equal(cfg.morphology.openKsize % 2, 1);
  assert.equal(cfg.morphology.iterations, 5);
  assert.equal(cfg.threshold.method, 'auto');
  assert.ok(cfg.detect.maxArea >= cfg.detect.minArea);
  assert.ok(warnings.length >= 4, `应产生多条告警，实际 ${warnings.length}`);
  assert.ok(algo.describeParams().some(p => p.path === 'template.threshold'));
});

test('ROI：越界裁剪、外扩、对齐与过小回退', () => {
  const clipped = roi.clampRect({ x: -10, y: -5, width: 100, height: 60 }, 80, 40);
  assert.deepEqual({ x: clipped.x, y: clipped.y, width: clipped.width, height: clipped.height }, { x: 0, y: 0, width: 80, height: 40 });
  assert.equal(clipped.clipped, true);

  const expanded = roi.expandRect({ x: 20, y: 20, width: 20, height: 10 }, 5, 100, 100);
  assert.deepEqual({ x: expanded.x, y: expanded.y, width: expanded.width, height: expanded.height }, { x: 15, y: 15, width: 30, height: 20 });

  const aligned = roi.alignRect({ x: 7, y: 9, width: 30, height: 31 }, 16, 200, 200);
  assert.equal(aligned.x % 16, 0);
  assert.equal(aligned.y % 16, 0);
  assert.equal((aligned.x + aligned.width) % 16, 0);

  const tiny = roi.resolveRoi({ x: 10, y: 10, width: 5, height: 5 }, 200, 100, { minSize: 16 });
  assert.equal(tiny.full, true);
  assert.equal(tiny.fallback, true);

  const full = roi.resolveRoi({}, 200, 100, {});
  assert.equal(full.width, 200);
  assert.equal(full.height, 100);
});

test('ROI：投影包围盒与自动 ROI 能定位暗目标', () => {
  const W = 120, H = 80;
  const mask = new Uint8Array(W * H);
  for (let y = 20; y < 50; y++) for (let x = 30; x < 70; x++) mask[y * W + x] = 1;
  const bounds = roi.projectionBounds(mask, W, H, { padding: 0 });
  assert.deepEqual({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, { x: 30, y: 20, width: 40, height: 30 });

  const gray = new Uint8Array(W * H).fill(210);
  for (let y = 18; y < 52; y++) for (let x = 28; x < 72; x++) gray[y * W + x] = 45;
  const auto = roi.autoRoi(gray, W, H, { inverse: true });
  assert.equal(auto.empty, false);
  assert.ok(Math.abs(auto.roi.x - 28) <= 1, `x=${auto.roi.x}`);
  assert.ok(Math.abs(auto.roi.y - 18) <= 1, `y=${auto.roi.y}`);
  assert.ok(Math.abs(auto.roi.width - 44) <= 2, `w=${auto.roi.width}`);
});

test('阈值：双峰用 Otsu，低对比度回退固定值并告警', () => {
  const bimodal = makeHist([[52, 900], [198, 1100]]);
  const picked = threshold.chooseThreshold(bimodal, { minSeparation: 0.35, minContrast: 12 });
  assert.equal(picked.method, 'otsu');
  assert.ok(picked.value >= 52 && picked.value < 198);
  assert.ok(picked.eta > 0.9);

  const lowContrast = makeHist([[120, 500], [125, 500]]);
  const low = threshold.chooseThreshold(lowContrast, { minSeparation: 0.35, minContrast: 12, fixedValue: 115 });
  assert.equal(low.method, 'fixed');
  assert.equal(low.reason, 'low-contrast');
  assert.ok(low.warnings.length > 0);

  const flat = makeHist([[128, 1000]]);
  const flatPicked = threshold.chooseThreshold(flat, {});
  assert.equal(flatPicked.reason, 'low-contrast');
});

test('阈值：单峰直方图自动切换到 triangle', () => {
  const hist = new Uint32Array(256);
  for (let v = 40; v <= 216; v++) hist[v] = Math.round(Math.exp(-((v - 128) ** 2) / (2 * 20 * 20)) * 1000);
  const picked = threshold.chooseThreshold(hist, { minSeparation: 0.35, minContrast: 12 });
  assert.notEqual(picked.method, 'otsu', `eta=${picked.eta}`);
  assert.ok(['triangle', 'fixed'].includes(picked.method));
  assert.ok(picked.warnings.length > 0);
});

test('阈值：自适应窗口受图像短边约束且保持奇数', () => {
  const small = threshold.adaptiveBlockSize(40, 30, 31);
  assert.ok(small % 2 === 1);
  assert.ok(small <= 29, `block=${small}`);
  const normal = threshold.adaptiveBlockSize(1920, 1080, 64);
  assert.equal(normal % 2, 1);
  assert.ok(normal >= 3);
});

test('边缘：梯度中位数与自适应 Canny 阈值', () => {
  const W = 40, H = 40;
  const gray = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) gray[y * W + x] = Math.min(255, x * 5 + y);
  const median = threshold.gradientMedian(gray, W, H);
  assert.ok(median > 0);
  const edges = threshold.autoCannyThresholds(median, { lowerRatio: 0.66, upperRatio: 1.33 });
  assert.ok(edges.low > 0 && edges.high > edges.low);
  assert.ok(edges.high <= 255);
});

test('形态学：结构元形状与开闭计划', () => {
  const rect = morphology.kernelMatrix('rect', 3);
  assert.equal(rect.length, 3);
  assert.equal(rect.flat().reduce((a, b) => a + b, 0), 9);
  const cross = morphology.kernelMatrix('cross', 3);
  assert.equal(cross.flat().reduce((a, b) => a + b, 0), 5);
  const ellipse = morphology.kernelMatrix('ellipse', 5);
  assert.equal(ellipse[0][0], 0);
  assert.equal(ellipse[2][2], 1);

  const planned = morphology.plan({ enabled: true, shape: 'ellipse', openKsize: 3, closeKsize: 5, iterations: 9, maxIterations: 5 });
  assert.deepEqual(planned.steps.map(s => s.op), ['open', 'close']);
  assert.equal(planned.iterations, 5);
  assert.ok(planned.warnings.length > 0);

  const disabled = morphology.plan({ enabled: false });
  assert.equal(disabled.steps.length, 0);

  assert.equal(morphology.sanitizeKsize(0, 3), 3);
  assert.equal(morphology.sanitizeKsize(100), 63);
  assert.equal(morphology.clampKsizeToTarget(9, 12), 5);
});

function pseudoRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function syntheticScene(targets = [[53, 41]]) {
  const W = 168, H = 168;
  const data = new Uint8Array(W * H).fill(185);
  const tw = 22, th = 20;
  const tplData = new Uint8Array(tw * th);
  const random = pseudoRandom(20261216);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const checker = (Math.floor(x / 3) + Math.floor(y / 3)) % 2 === 0 ? 210 : 35;
      const value = Math.max(0, Math.min(255, checker + Math.round((random() - 0.5) * 40)));
      tplData[y * tw + x] = value;
    }
  }
  const paste = (ox, oy) => {
    for (let y = 0; y < th; y++) {
      for (let x = 0; x < tw; x++) data[(oy + y) * W + ox + x] = tplData[y * tw + x];
    }
  };
  for (const [ox, oy] of targets) paste(ox, oy);
  const noise = pseudoRandom(7);
  for (let i = 0; i < data.length; i++) {
    data[i] = Math.max(0, Math.min(255, data[i] + 18 + Math.round((noise() - 0.5) * 6)));
  }
  return {
    image: { data, width: W, height: H },
    template: { data: tplData, width: tw, height: th },
    targets
  };
}

test('模板匹配：亮度偏移+噪声下仍能定位', () => {
  const { image, template: tpl } = syntheticScene();
  const result = template.match(image, tpl, { threshold: 0.6, subpixel: true });
  assert.ok(result.best, '应匹配到目标');
  assert.ok(Math.abs(result.best.x - 53) <= 1, `x=${result.best.x}`);
  assert.ok(Math.abs(result.best.y - 41) <= 1, `y=${result.best.y}`);
  assert.ok(result.best.score > 0.9, `score=${result.best.score}`);
  assert.ok(result.stats.scaled, '应启用金字塔粗定位');

  const naive = template.matchNaive(image, tpl, { threshold: 0.6 });
  assert.ok(naive.best);
  assert.ok(result.stats.evaluations < naive.stats.evaluations, `金字塔评估次数 ${result.stats.evaluations} 应小于全量 ${naive.stats.evaluations}`);
});

test('模板匹配：多目标按 NMS 半径保留', () => {
  const { image, template: tpl } = syntheticScene([[53, 41], [118, 112]]);
  const result = template.match(image, tpl, { threshold: 0.6, nmsRadius: 0.6 });
  assert.equal(result.matches.length, 2, `matches=${JSON.stringify(result.matches.map(m => [m.x, m.y]))}`);
  const hasFirst = result.matches.some(m => Math.abs(m.x - 53) <= 1 && Math.abs(m.y - 41) <= 1);
  const hasSecond = result.matches.some(m => Math.abs(m.x - 118) <= 1 && Math.abs(m.y - 112) <= 1);
  assert.ok(hasFirst && hasSecond);
});

test('模板匹配：纹理不足的模板被拒绝，超大模板返回空结果', () => {
  const W = 80, H = 80;
  const image = { data: new Uint8Array(W * H).fill(150), width: W, height: H };
  const flat = { data: new Uint8Array(12 * 12).fill(140), width: 12, height: 12 };
  const result = template.match(image, flat, { threshold: 0.5 });
  assert.equal(result.best, null);

  const large = { data: new Uint8Array(200 * 200), width: 200, height: 200 };
  const oversized = template.match(image, large, {});
  assert.equal(oversized.best, null);
  assert.equal(oversized.stats.reason, 'template-larger-than-image');
});

const TRUTH = '4006381333931';
const corrupt = (text, index, char) => text.slice(0, index) + char + text.slice(index + 1);

test('条码：EAN-13 / EAN-8 / UPC-A / Code39 校验位', () => {
  assert.equal(barcode.validate(TRUTH, 'EAN-13').valid, true);
  assert.equal(barcode.validate('96385074', 'EAN-8').valid, true);
  assert.equal(barcode.validate('036000291452', 'UPC-A').valid, true);
  assert.equal(barcode.validate('4006381333932', 'EAN-13').valid, false);
  assert.equal(barcode.validate('12345', 'EAN-13').reason.startsWith('length-'), true);
  const code39 = 'HELLO' + barcode.generateCheckChar('HELLO', 'Code39');
  assert.equal(barcode.validate(code39, 'Code39').valid, true);
  assert.equal(barcode.generateCheckChar(TRUTH.slice(0, 12), 'EAN-13'), TRUTH.slice(-1));
  assert.equal(barcode.normalizeSymbology('ean13'), 'EAN-13');
  assert.equal(barcode.validate('ABC', 'Code128').valid, null);
});

test('条码：单字符误读与邻位互换可被校验位修复', () => {
  const broken = corrupt(TRUTH, 3, '9');
  const fixed = barcode.repair(broken, 'EAN-13');
  assert.ok(fixed.candidates.some(c => c.text === TRUTH), '修复候选应包含真值');
  assert.equal(fixed.ambiguous, true, '单位误读通常存在多个可行解，必须标记歧义');

  const swapped = TRUTH.slice(0, 5) + TRUTH[6] + TRUTH[5] + TRUTH.slice(7);
  const swapFixed = barcode.repair(swapped, 'EAN-13');
  assert.ok(swapFixed.candidates.some(c => c.text === TRUTH && c.kind === 'transposition'));
});

test('条码：多次解码多数投票才改码，单次误读保持不可信', () => {
  const single = barcode.consolidate([{ text: corrupt(TRUTH, 3, '9'), symbology: 'EAN-13' }], { minConfidence: 0.6 });
  assert.equal(single.text, corrupt(TRUTH, 3, '9'), '不得凭单次解码改码');
  assert.equal(single.trusted, false);
  assert.equal(single.repaired, false);

  const decodes = [corrupt(TRUTH, 3, '9'), corrupt(TRUTH, 7, '0'), corrupt(TRUTH, 10, '4'), corrupt(TRUTH, 1, '7'), corrupt(TRUTH, 12, '5')]
    .map(text => ({ text, symbology: 'EAN-13' }));
  const merged = barcode.consolidate(decodes, { minConfidence: 0.6 });
  assert.equal(merged.text, TRUTH);
  assert.equal(merged.trusted, true);
  assert.equal(merged.repaired, true);
  assert.equal(merged.votes, 5);
  assert.ok(merged.warnings.length > 0);

  const withValid = barcode.consolidate([
    { text: corrupt(TRUTH, 3, '9'), symbology: 'EAN-13' },
    { text: TRUTH, symbology: 'EAN-13' }
  ], { minConfidence: 0.6 });
  assert.equal(withValid.text, TRUTH);
  assert.equal(withValid.trusted, true);
});

test('算法清单带适用场景与限制说明', () => {
  assert.ok(algo.OPERATOR_INFO.length >= 6);
  for (const info of algo.OPERATOR_INFO) {
    assert.ok(info.applies && info.limits && info.module, `${info.id} 缺少说明`);
  }
});
