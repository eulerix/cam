// 形态学参数规划：结构元生成、核尺寸/迭代次数收敛、开闭序列编排。
// 现有流水线里 ksize 直接取配置，偶数核会让 cv2.morphologyEx 抛错；
// 迭代次数无上限时，大核高迭代会把小目标整体腐蚀掉并拖慢节拍。
'use strict';

const SHAPES = ['rect', 'ellipse', 'cross'];
const MAX_KSIZE = 63;

function sanitizeKsize(value, fallback = 3) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1) return fallback;
  let size = Math.round(num);
  if (size > MAX_KSIZE) size = MAX_KSIZE;
  if (size > 1 && size % 2 === 0) size += 1;
  return Math.min(MAX_KSIZE, size);
}

function kernelMatrix(shape, ksize) {
  const size = sanitizeKsize(ksize, 3);
  const rows = [];
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    const row = [];
    for (let x = 0; x < size; x++) {
      let on = 1;
      if (shape === 'ellipse') {
        const dx = (x - center) / (center + 0.5);
        const dy = (y - center) / (center + 0.5);
        on = dx * dx + dy * dy <= 1 ? 1 : 0;
      } else if (shape === 'cross') {
        on = x === center || y === center ? 1 : 0;
      }
      row.push(on);
    }
    rows.push(row);
  }
  return rows;
}

/**
 * 生成可执行的开/闭运算计划。
 * @param {{enabled?:boolean,shape?:string,openKsize?:number,closeKsize?:number,iterations?:number,maxIterations?:number}} cfg
 */
function plan(cfg = {}) {
  const warnings = [];
  const shape = SHAPES.includes(cfg.shape) ? cfg.shape : 'rect';
  if (cfg.shape && !SHAPES.includes(cfg.shape)) warnings.push(`未知结构元形状 ${cfg.shape}，已按 rect 处理`);
  const maxIterations = Math.max(1, Math.min(20, Math.round(Number(cfg.maxIterations) || 5)));
  let iterations = Math.round(Number(cfg.iterations) || 1);
  if (iterations < 1) iterations = 1;
  if (iterations > maxIterations) {
    warnings.push(`迭代次数 ${iterations} 超过上限 ${maxIterations}，已裁剪`);
    iterations = maxIterations;
  }
  const steps = [];
  if (cfg.enabled === false) return { steps, shape, iterations, warnings, skipped: true };
  const openKsize = sanitizeKsize(cfg.openKsize, 3);
  const closeKsize = sanitizeKsize(cfg.closeKsize, 5);
  if (openKsize > 1) steps.push({ op: 'open', shape, ksize: openKsize, iterations });
  if (closeKsize > 1) steps.push({ op: 'close', shape, ksize: closeKsize, iterations });
  return { steps, shape, iterations, openKsize, closeKsize, warnings };
}

// 根据最小目标尺寸约束核大小：核不应大于目标短边的一半，否则目标被吞掉。
function clampKsizeToTarget(ksize, targetShortSide) {
  const size = sanitizeKsize(ksize, 3);
  const shortSide = Number(targetShortSide) || 0;
  if (shortSide <= 0) return size;
  let limit = Math.max(3, Math.floor(shortSide / 2));
  if (limit % 2 === 0) limit -= 1;
  return Math.min(size, limit);
}

module.exports = { SHAPES, MAX_KSIZE, sanitizeKsize, kernelMatrix, plan, clampKsizeToTarget };
