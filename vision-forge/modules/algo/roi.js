// ROI 预处理：矩形归一化、越界裁剪、外扩、对齐、自动前景框。
// 目的：把“ROI 超出图像 / 宽高为负 / ROI 太小”这类在 Python 侧静默截断的问题提前在 JS 侧显式化；
// 自动 ROI 用 Otsu + 行/列投影，适合定位工件大致区域，先缩小搜索范围再做精检。
'use strict';

const { histogram, otsu, stats, chooseThreshold } = require('./threshold');

function toInt(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num) : fallback;
}

// 将 ROI 裁剪到图像范围内，返回实际可用矩形；完全落在图像外时返回宽度 0。
function clampRect(rect = {}, width, height) {
  const W = Math.max(0, toInt(width, 0));
  const H = Math.max(0, toInt(height, 0));
  let x = toInt(rect.x, 0);
  let y = toInt(rect.y, 0);
  let w = toInt(rect.width, 0);
  let h = toInt(rect.height, 0);
  const clipped = x < 0 || y < 0 || x + w > W || y + h > H;
  if (x < 0) { w += x; x = 0; }
  if (y < 0) { h += y; y = 0; }
  if (x > W) { x = W; w = 0; }
  if (y > H) { y = H; h = 0; }
  w = Math.max(0, Math.min(w, W - x));
  h = Math.max(0, Math.min(h, H - y));
  return { x, y, width: w, height: h, clipped };
}

function expandRect(rect, padding = 0, width = 0, height = 0) {
  const pad = Math.max(0, toInt(padding, 0));
  if (!pad) return { ...rect };
  return clampRect({
    x: rect.x - pad, y: rect.y - pad,
    width: rect.width + pad * 2, height: rect.height + pad * 2
  }, width, height);
}

// 把 ROI 的左上角对齐到 align 的整数倍，右/下边界同样对齐并裁剪回图像内。
function alignRect(rect, align = 1, width = 0, height = 0) {
  const step = Math.max(1, toInt(align, 1));
  if (step === 1) return { ...rect };
  const x = Math.floor(rect.x / step) * step;
  const y = Math.floor(rect.y / step) * step;
  const right = Math.ceil((rect.x + rect.width) / step) * step;
  const bottom = Math.ceil((rect.y + rect.height) / step) * step;
  return clampRect({ x, y, width: right - x, height: bottom - y }, width, height);
}

/**
 * 解析 ROI 配置：宽或高为 0 表示全图（沿用 vision.js 语义），越界自动裁剪，
 * 外扩与对齐在裁剪后执行，最后校验最小边长。
 */
function resolveRoi(roi = {}, width, height, options = {}) {
  const W = Math.max(0, toInt(width, 0));
  const H = Math.max(0, toInt(height, 0));
  const warnings = [];
  if (!roi || (!toInt(roi.width, 0) && !toInt(roi.height, 0) && !roi.auto)) {
    return { x: 0, y: 0, width: W, height: H, full: true, warnings };
  }
  if (!W || !H) throw new Error('图像尺寸无效，无法解析 ROI');
  let rect = clampRect(roi, W, H);
  if (rect.clipped) warnings.push('ROI 超出图像范围，已按实际边界裁剪');
  if (options.padding) rect = expandRect(rect, options.padding, W, H);
  if (options.align && options.align > 1) rect = alignRect(rect, options.align, W, H);
  const minSize = Math.max(1, toInt(options.minSize, 16));
  if (rect.width < minSize || rect.height < minSize) {
    warnings.push(`ROI 仅 ${rect.width}×${rect.height}，小于最小边长 ${minSize}，已回退全图`);
    return { x: 0, y: 0, width: W, height: H, full: true, fallback: true, warnings };
  }
  const area = rect.width * rect.height;
  return { ...rect, full: rect.width === W && rect.height === H, area, areaRatio: area / (W * H), warnings };
}

// 由前景掩码的行/列投影求包围盒：投影计数低于 minCount 的行列视为背景，抑制零星噪点。
function projectionBounds(mask, width, height, options = {}) {
  const opts = { minCount: 1, padding: 0, minForegroundRatio: 0.0005, align: 1, ...options };
  const W = toInt(width), H = toInt(height);
  if (!W || !H || !mask) return null;
  const rows = new Uint32Array(H);
  const cols = new Uint32Array(W);
  let foreground = 0;
  for (let y = 0; y < H; y++) {
    const base = y * W;
    for (let x = 0; x < W; x++) {
      if ((mask[base + x] || 0) > 0) { rows[y]++; cols[x]++; foreground++; }
    }
  }
  const ratio = foreground / (W * H);
  if (ratio < opts.minForegroundRatio) return { x: 0, y: 0, width: 0, height: 0, foregroundRatio: ratio, empty: true };
  const rowMin = Math.max(1, Math.floor(W * 0.005), toInt(opts.minCount, 1));
  const colMin = Math.max(1, Math.floor(H * 0.005), toInt(opts.minCount, 1));
  let y0 = -1, y1 = -1, x0 = -1, x1 = -1;
  for (let y = 0; y < H; y++) if (rows[y] >= rowMin) { if (y0 < 0) y0 = y; y1 = y; }
  for (let x = 0; x < W; x++) if (cols[x] >= colMin) { if (x0 < 0) x0 = x; x1 = x; }
  if (y0 < 0 || x0 < 0) return { x: 0, y: 0, width: 0, height: 0, foregroundRatio: ratio, empty: true };
  let rect = { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
  if (opts.padding) rect = expandRect(rect, opts.padding, W, H);
  if (opts.align > 1) rect = alignRect(rect, opts.align, W, H);
  return { ...rect, foregroundRatio: ratio, empty: false };
}

/**
 * 自动 ROI：在灰度图上按 Otsu（或 triangle 兜底）分割前景，再用投影求包围盒。
 * gray 支持 Uint8Array 或 {data,width,height}。
 */
function autoRoi(gray, width, height, options = {}) {
  const opts = { inverse: true, padding: 0, align: 1, minForegroundRatio: 0.0005, minSeparation: 0.2, ...options };
  const W = toInt(width), H = toInt(height);
  const data = gray.data || gray;
  if (!W || !H || data.length < W * H) throw new Error('灰度数据与尺寸不匹配');
  const hist = histogram(data);
  const global = stats(hist);
  if (!global.total || global.contrast === 0) {
    return { roi: null, threshold: 0, method: 'none', foregroundRatio: 0, empty: true, warnings: ['图像为单一灰度，无法自动定位前景'] };
  }
  const o = otsu(hist);
  const picked = chooseThreshold(hist, { minSeparation: opts.minSeparation, minContrast: 4, fallback: 'triangle' });
  const method = picked.method;
  const threshold = picked.value;
  const mask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const value = data[i];
    mask[i] = opts.inverse ? (value <= threshold ? 1 : 0) : (value > threshold ? 1 : 0);
  }
  const bounds = projectionBounds(mask, W, H, opts);
  if (!bounds || bounds.empty) {
    return { roi: null, threshold, method, foregroundRatio: bounds?.foregroundRatio || 0, empty: true, warnings: ['未找到有效前景，自动 ROI 回退全图'] };
  }
  return {
    roi: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    threshold, method, eta: o.eta, foregroundRatio: bounds.foregroundRatio, empty: false, warnings: []
  };
}

// ROI 内坐标 → 全图坐标，用于把检测结果映射回原图。
function offsetPoint(point = {}, roi = {}) {
  return { ...point, x: (Number(point.x) || 0) + (Number(roi.x) || 0), y: (Number(point.y) || 0) + (Number(roi.y) || 0) };
}

function offsetRect(rect = {}, roi = {}) {
  return { ...rect, x: (Number(rect.x) || 0) + (Number(roi.x) || 0), y: (Number(rect.y) || 0) + (Number(roi.y) || 0) };
}

module.exports = {
  clampRect, expandRect, alignRect, resolveRoi,
  projectionBounds, autoRoi, offsetPoint, offsetRect
};
