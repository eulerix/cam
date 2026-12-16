// 模板匹配（ZNCC 归一化相关 + 金字塔粗定位 + 亚像素精修），纯 JS 实现，不依赖 OpenCV。
// 适用：位置/角度基本稳定、只需在 ROI 内找目标的场景；ZNCC 对整体亮度/对比度线性变化不敏感。
// 限制：不支持旋转与大幅缩放（需多尺度模板或改用特征点）；纹理过少（模板方差≈0）时会拒绝匹配。
'use strict';

function now() { return Number(process.hrtime.bigint() / 1000n) / 1000; }

function asImage(input, name) {
  if (!input) throw new Error(`${name} 为空`);
  const width = Number(input.width) || 0;
  const height = Number(input.height) || 0;
  const data = input.data || input;
  if (!width || !height) throw new Error(`${name} 尺寸无效`);
  if (!data || data.length < width * height) throw new Error(`${name} 数据长度与尺寸不匹配`);
  return { data, width, height };
}

function templateStats(tpl) {
  const n = tpl.width * tpl.height;
  let sum = 0, sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = tpl.data[i];
    sum += v;
    sumSq += v * v;
  }
  const variance = sumSq - (sum * sum) / n;
  return { n, sum, sumSq, variance, mean: sum / n };
}

function znccAt(img, tpl, ox, oy, stats) {
  const id = img.data, td = tpl.data;
  const iw = img.width, tw = tpl.width, th = tpl.height;
  let sumI = 0, sumI2 = 0, sumIT = 0;
  for (let y = 0; y < th; y++) {
    const ib = (oy + y) * iw + ox;
    const tb = y * tw;
    let s = 0, s2 = 0, sit = 0;
    for (let x = 0; x < tw; x++) {
      const v = id[ib + x];
      const t = td[tb + x];
      s += v;
      s2 += v * v;
      sit += v * t;
    }
    sumI += s;
    sumI2 += s2;
    sumIT += sit;
  }
  const varI = sumI2 - (sumI * sumI) / stats.n;
  if (varI <= 1e-6 || stats.variance <= 1e-6) return 0;
  const score = (sumIT - (sumI * stats.sum) / stats.n) / Math.sqrt(varI * stats.variance);
  return Math.max(-1, Math.min(1, score));
}

// 块平均降采样，factor=2 时等价于 2×2 均值，抑制混叠。
function downsample(img, factor) {
  const f = Math.max(2, Math.round(factor) || 2);
  const width = Math.floor(img.width / f);
  const height = Math.floor(img.height / f);
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let dy = 0; dy < f; dy++) {
        const row = (y * f + dy) * img.width + x * f;
        for (let dx = 0; dx < f; dx++) sum += img.data[row + dx];
      }
      out[y * width + x] = Math.round(sum / (f * f));
    }
  }
  return { data: out, width, height };
}

function insertCandidate(list, candidate, limit, minDistance) {
  for (const item of list) {
    if (Math.abs(item.x - candidate.x) < minDistance && Math.abs(item.y - candidate.y) < minDistance) {
      if (candidate.score <= item.score) return;
    }
  }
  list.push(candidate);
  list.sort((a, b) => b.score - a.score);
  if (list.length > limit) list.length = limit;
}

function nms(matches, radius) {
  const kept = [];
  for (const m of [...matches].sort((a, b) => b.score - a.score)) {
    if (kept.some(k => Math.hypot(k.x - m.x, k.y - m.y) < radius)) continue;
    kept.push(m);
  }
  return kept;
}

function subpixel(img, tpl, match, stats) {
  const maxX = img.width - tpl.width;
  const maxY = img.height - tpl.height;
  const { x, y } = match;
  if (x <= 0 || y <= 0 || x >= maxX || y >= maxY) return { ...match, subpixelX: x, subpixelY: y };
  const s0 = match.score;
  const sx1 = znccAt(img, tpl, x - 1, y, stats);
  const sx2 = znccAt(img, tpl, x + 1, y, stats);
  const sy1 = znccAt(img, tpl, x, y - 1, stats);
  const sy2 = znccAt(img, tpl, x, y + 1, stats);
  const dx = 0.5 * (sx1 - sx2) / (sx1 - 2 * s0 + sx2 || 1e-6);
  const dy = 0.5 * (sy1 - sy2) / (sy1 - 2 * s0 + sy2 || 1e-6);
  return {
    ...match,
    subpixelX: Math.round((x + Math.max(-0.5, Math.min(0.5, dx))) * 100) / 100,
    subpixelY: Math.round((y + Math.max(-0.5, Math.min(0.5, dy))) * 100) / 100
  };
}

// 全量滑窗搜索（对照基线，不做加速），用于基准对比与回归验证。
function matchNaive(image, template, options = {}) {
  const img = asImage(image, '图像');
  const tpl = asImage(template, '模板');
  const start = now();
  if (tpl.width > img.width || tpl.height > img.height) return { best: null, matches: [], stats: { evaluations: 0, ms: 0, reason: 'template-larger-than-image' } };
  const stats = templateStats(tpl);
  const matches = [];
  let evaluations = 0;
  for (let y = 0; y <= img.height - tpl.height; y++) {
    for (let x = 0; x <= img.width - tpl.width; x++) {
      const score = znccAt(img, tpl, x, y, stats);
      evaluations++;
      if (score >= (options.threshold ?? 0.5)) matches.push({ x, y, score: Math.round(score * 10000) / 10000 });
    }
  }
  const kept = nms(matches, options.nmsRadius || Math.max(2, Math.round(Math.min(tpl.width, tpl.height) * 0.5)));
  return {
    best: kept[0] || null, matches: kept,
    stats: { evaluations, ms: Math.round((now() - start) * 100) / 100, scaled: false }
  };
}

/**
 * 金字塔 ZNCC 模板匹配。
 * @param {{data:ArrayLike<number>,width:number,height:number}} image 灰度图
 * @param {{data:ArrayLike<number>,width:number,height:number}} template 灰度模板
 * @param {{threshold?:number,pyramid?:boolean,coarseFactor?:number,nmsRadius?:number,subpixel?:boolean,maxCandidates?:number}} options
 */
function match(image, template, options = {}) {
  const opts = {
    threshold: 0.5, pyramid: true, coarseFactor: 2, nmsRadius: 0,
    subpixel: true, maxCandidates: 5, ...options
  };
  const img = asImage(image, '图像');
  const tpl = asImage(template, '模板');
  const start = now();
  if (tpl.width > img.width || tpl.height > img.height) {
    return { best: null, matches: [], stats: { evaluations: 0, ms: 0, reason: 'template-larger-than-image' } };
  }
  const stats = templateStats(tpl);
  const maxX = img.width - tpl.width;
  const maxY = img.height - tpl.height;
  const usePyramid = opts.pyramid && img.width >= 96 && img.height >= 96 && tpl.width >= 8 && tpl.height >= 8;
  let evaluations = 0;
  let coarseEvaluations = 0;
  let candidates = [];
  let scaled = false;

  if (usePyramid) {
    const factor = Math.max(2, Math.min(8, Math.round(opts.coarseFactor) || 2));
    const smallImg = downsample(img, factor);
    const smallTpl = downsample(tpl, factor);
    const smallStats = templateStats(smallTpl);
    if (smallTpl.width >= 3 && smallTpl.height >= 3 && smallStats.variance > 1e-6) {
      scaled = true;
      const limit = Math.max(2, Math.round(opts.maxCandidates) * 2);
      for (let y = 0; y <= smallImg.height - smallTpl.height; y++) {
        for (let x = 0; x <= smallImg.width - smallTpl.width; x++) {
          const score = znccAt(smallImg, smallTpl, x, y, smallStats);
          coarseEvaluations++;
          if (score > 0.2) insertCandidate(candidates, { x: x * factor, y: y * factor, score }, limit, factor * 2);
        }
      }
    }
  }

  const radius = usePyramid && scaled ? Math.max(2, Math.round(opts.coarseFactor) * 2 + 1) : 0;
  const refined = [];
  if (!candidates.length) {
    for (let y = 0; y <= maxY; y++) {
      for (let x = 0; x <= maxX; x++) {
        const score = znccAt(img, tpl, x, y, stats);
        evaluations++;
        if (score >= opts.threshold) refined.push({ x, y, score: Math.round(score * 10000) / 10000 });
      }
    }
  } else {
    for (const candidate of candidates) {
      const x0 = Math.max(0, candidate.x - radius);
      const x1 = Math.min(maxX, candidate.x + radius);
      const y0 = Math.max(0, candidate.y - radius);
      const y1 = Math.min(maxY, candidate.y + radius);
      let best = null;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const score = znccAt(img, tpl, x, y, stats);
          evaluations++;
          if (!best || score > best.score) best = { x, y, score };
        }
      }
      if (best && best.score >= opts.threshold) refined.push({ ...best, score: Math.round(best.score * 10000) / 10000 });
    }
  }

  const nmsRadius = opts.nmsRadius > 0
    ? opts.nmsRadius * Math.min(tpl.width, tpl.height)
    : Math.max(2, Math.min(tpl.width, tpl.height) * 0.5);
  let matches = nms(refined, nmsRadius);
  if (opts.subpixel && matches.length) {
    matches = matches.map(m => (m.score >= opts.threshold ? subpixel(img, tpl, m, stats) : m));
    evaluations += matches.length * 4;
  }
  return {
    best: matches[0] || null,
    matches,
    stats: {
      evaluations, coarseEvaluations, scaled, coarseFactor: scaled ? opts.coarseFactor : 1,
      ms: Math.round((now() - start) * 100) / 100
    }
  };
}

module.exports = { match, matchNaive, znccAt, templateStats, downsample, nms, subpixel };
