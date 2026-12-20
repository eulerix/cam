// 阈值与边缘阈值自适应：
// - Otsu（类间方差最大化）+ 双峰分离度评估，单峰直方图自动切换到 triangle，避免固定阈值在低对比度场景整幅丢失；
// - 自适应阈值窗口按图像短边约束，防止 blockSize 大于图像导致 OpenCV 异常；
// - Canny 高低阈值按 Scharr 梯度中位数推导，替代写死的 50/150。
'use strict';

const HIST_SIZE = 256;

function histogram(gray) {
  const hist = new Uint32Array(HIST_SIZE);
  if (!gray) return hist;
  const data = gray.data || gray;
  for (let i = 0; i < data.length; i++) hist[data[i] & 0xff]++;
  return hist;
}

function stats(hist) {
  let total = 0, sum = 0, first = -1, last = -1;
  for (let i = 0; i < HIST_SIZE; i++) {
    const count = hist[i] || 0;
    if (!count) continue;
    if (first < 0) first = i;
    last = i;
    total += count;
    sum += i * count;
  }
  const mean = total ? sum / total : 0;
  let variance = 0;
  for (let i = 0; i < HIST_SIZE; i++) variance += (hist[i] || 0) * (i - mean) * (i - mean);
  variance = total ? variance / total : 0;
  return { total, sum, mean, variance, first, last, contrast: total ? last - first : 0 };
}

// 返回 threshold 为分割点（0~255），eta = 类间方差 / 总方差（0~1），越大越接近理想双峰。
function otsu(hist) {
  const global = stats(hist);
  if (!global.total || global.contrast === 0) {
    return { threshold: Math.round(global.mean) || 0, eta: 0, betweenClassVariance: 0, contrast: global.contrast, total: global.total };
  }
  let weightBg = 0, sumBg = 0, best = -1, bestThreshold = global.first, bestBetween = 0;
  for (let t = 0; t < HIST_SIZE; t++) {
    weightBg += hist[t] || 0;
    if (!weightBg) continue;
    const weightFg = global.total - weightBg;
    if (weightFg <= 0) break;
    sumBg += t * (hist[t] || 0);
    const meanBg = sumBg / weightBg;
    const meanFg = (global.sum - sumBg) / weightFg;
    const between = weightBg * weightFg * (meanBg - meanFg) * (meanBg - meanFg);
    if (between > best) { best = between; bestThreshold = t; bestBetween = between; }
  }
  // eta = 类间方差 / 总方差：between 用像素计数计算，需除以 total² 归一到概率尺度。
  const eta = global.variance > 0 && global.total > 0
    ? bestBetween / (global.variance * global.total * global.total)
    : 0;
  return { threshold: bestThreshold, eta: Math.max(0, Math.min(1, eta)), betweenClassVariance: bestBetween, contrast: global.contrast, total: global.total };
}

// Triangle 法：对单峰/偏斜直方图（弱对比、亮背景占主导）比 Otsu 更稳。
function triangle(hist) {
  const global = stats(hist);
  if (!global.total || global.contrast === 0) return { threshold: Math.round(global.mean) || 0, distance: 0, contrast: global.contrast };
  let peak = global.first;
  for (let i = global.first; i <= global.last; i++) if ((hist[i] || 0) > (hist[peak] || 0)) peak = i;
  const leftSpan = peak - global.first;
  const rightSpan = global.last - peak;
  const useLeft = leftSpan > rightSpan;
  const x0 = peak;
  const y0 = hist[peak] || 0;
  const x1 = useLeft ? global.first : global.last;
  const y1 = 0;
  let best = -1, bestDistance = 0;
  const denom = Math.hypot(y0 - y1, x1 - x0) || 1;
  const from = useLeft ? global.first : peak;
  const to = useLeft ? peak : global.last;
  for (let i = from; i <= to; i++) {
    const h = hist[i] || 0;
    // 点到直线距离（直线由峰值点与远端 (first|last, 0) 确定）
    const distance = Math.abs((y0 - y1) * i + (x1 - x0) * h + (x0 * y1 - x1 * y0)) / denom;
    if (distance > bestDistance) { bestDistance = distance; best = i; }
  }
  return { threshold: best < 0 ? Math.round(global.mean) || 0 : best, distance: bestDistance, contrast: global.contrast };
}

// 迭代（isodata）阈值，作为对照/兜底实现，便于验证 Otsu 结果是否漂移。
function isodata(hist) {
  if (!stats(hist).total) return 0;
  let t = Math.round(stats(hist).mean) || 128;
  for (let iter = 0; iter < 50; iter++) {
    let w0 = 0, s0 = 0, w1 = 0, s1 = 0;
    for (let i = 0; i < HIST_SIZE; i++) {
      const count = hist[i] || 0;
      if (i <= t) { w0 += count; s0 += i * count; }
      else { w1 += count; s1 += i * count; }
    }
    const next = Math.round(((w0 ? s0 / w0 : 0) + (w1 ? s1 / w1 : 255)) / 2);
    if (next === t) break;
    t = next;
  }
  return t;
}

// 双峰系数 BC=(偏度²+1)/(超额峰度+3)：高斯≈0.33，双峰≈1，是区分“可分割双峰”和“单峰偏斜”的常用判据。
// Otsu 的 eta 对任意宽分布都偏高（单峰高斯也有 0.6），只看 eta 会误判，必须结合 BC。
function bimodality(hist) {
  const global = stats(hist);
  if (!global.total || global.variance <= 0) return { coefficient: 0, skewness: 0, excessKurtosis: 0 };
  let m3 = 0, m4 = 0;
  for (let i = 0; i < HIST_SIZE; i++) {
    const count = hist[i] || 0;
    if (!count) continue;
    const delta = i - global.mean;
    m3 += count * delta * delta * delta;
    m4 += count * delta * delta * delta * delta;
  }
  m3 /= global.total;
  m4 /= global.total;
  const sd = Math.sqrt(global.variance);
  const skewness = m3 / (sd * sd * sd);
  const excessKurtosis = m4 / (sd * sd * sd * sd) - 3;
  const denominator = excessKurtosis + 3;
  const coefficient = denominator > 1e-6 ? (skewness * skewness + 1) / denominator : 0;
  return { coefficient, skewness, excessKurtosis };
}

/**
 * 自动选择阈值方式。
 * @returns {{method:string,value:number,eta:number,confidence:number,reason:string,warnings:string[]}}
 */
function chooseThreshold(hist, options = {}) {
  const opts = {
    minSeparation: 0.35, minContrast: 12, fallback: 'triangle',
    minBimodality: 0.55, fixedValue: 115, ...options
  };
  const global = stats(hist);
  const warnings = [];
  if (!global.total) {
    return { method: 'fixed', value: opts.fixedValue, eta: 0, confidence: 0, reason: 'histogram-empty', warnings: ['直方图为空，沿用固定阈值'] };
  }
  if (global.contrast < opts.minContrast) {
    const value = Math.round((global.first + global.last) / 2);
    warnings.push(`灰度动态范围仅 ${global.contrast}，低于最小对比度 ${opts.minContrast}；阈值退化为中值 ${value}`);
    return { method: 'fixed', value, eta: 0, confidence: 0.2, reason: 'low-contrast', warnings };
  }
  const o = otsu(hist);
  const bc = bimodality(hist);
  if (o.eta >= opts.minSeparation && bc.coefficient >= opts.minBimodality) {
    return {
      method: 'otsu', value: o.threshold, eta: o.eta, bimodality: bc.coefficient,
      confidence: Math.min(1, 0.5 + o.eta / 2), reason: 'bimodal', warnings
    };
  }
  if (opts.fallback === 'fixed') {
    warnings.push(`双峰系数 ${bc.coefficient.toFixed(2)} / 分离度 ${o.eta.toFixed(2)} 不达标，退回固定阈值 ${opts.fixedValue}`);
    return { method: 'fixed', value: opts.fixedValue, eta: o.eta, bimodality: bc.coefficient, confidence: 0.3, reason: 'unimodal-fixed', warnings };
  }
  const tri = triangle(hist);
  const value = Math.max(global.first + 1, Math.min(global.last - 1, tri.threshold));
  warnings.push(`双峰系数 ${bc.coefficient.toFixed(2)} 偏低，改用 triangle 阈值 ${value}`);
  return { method: 'triangle', value, eta: o.eta, bimodality: bc.coefficient, confidence: 0.55, reason: 'unimodal-triangle', warnings };
}

// 自适应阈值窗口：奇数、≥3、且不超过短边（OpenCV 要求 blockSize 小于图像尺寸）。
function adaptiveBlockSize(width, height, blockSize = 31) {
  const limit = Math.max(3, Math.min(width, height));
  let size = Math.max(3, Math.round(Number(blockSize) || 31));
  if (size % 2 === 0) size += 1;
  if (size >= limit) size = limit % 2 === 1 ? limit : limit - 1;
  return Math.max(3, size);
}

// Scharr 梯度幅值中位数，作为 Canny 自适应阈值的统计依据（抗噪声优于均值）。
function gradientMedian(gray, width, height) {
  const data = gray.data || gray;
  const mags = new Uint16Array(width * height);
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const gx = (data[i - width + 1] + 2 * data[i + 1] + data[i + width + 1]) -
                 (data[i - width - 1] + 2 * data[i - 1] + data[i + width - 1]);
      const gy = (data[i + width - 1] + 2 * data[i + width] + data[i + width + 1]) -
                 (data[i - width - 1] + 2 * data[i - width] + data[i - width + 1]);
      const value = Math.min(65535, Math.round(Math.hypot(gx, gy)));
      mags[count++] = value;
    }
  }
  if (!count) return 0;
  const sorted = Array.prototype.slice.call(mags, 0, count).sort((a, b) => a - b);
  return sorted[Math.floor(count / 2)];
}

function autoCannyThresholds(median, options = {}) {
  const opts = { lowerRatio: 0.66, upperRatio: 1.33, min: 8, max: 255, ...options };
  const low = Math.max(opts.min, Math.min(opts.max - 1, Math.round(median * opts.lowerRatio)));
  const high = Math.max(low + 1, Math.min(opts.max, Math.round(median * opts.upperRatio)));
  return { low, high };
}

module.exports = {
  HIST_SIZE, histogram, stats, otsu, triangle, isodata, bimodality,
  chooseThreshold, adaptiveBlockSize, gradientMedian, autoCannyThresholds
};
