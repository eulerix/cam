// 算法参数集中配置：默认值、范围校验、说明元数据。
// 目标：把散落在 vision.js / 配方里的阈值、核尺寸、匹配阈值等收敛成一份可校验的配置，
// 避免非法参数（偶数核、块尺寸大于图像、负公差）直接把 OpenCV 调用打崩。
'use strict';

const DEFAULT_CONFIG = {
  preprocess: {
    roi: { auto: false, x: 0, y: 0, width: 0, height: 0, padding: 0, align: 1, minSize: 16 },
    blur: { method: 'gaussian', ksize: 5, sigma: 0 },
    gray: { method: 'bgr2gray' }
  },
  threshold: {
    method: 'auto', value: 115, inverse: true,
    auto: { minSeparation: 0.35, minContrast: 12, minBimodality: 0.55, fallback: 'triangle' },
    adaptive: { blockSize: 31, c: 7 }
  },
  morphology: {
    enabled: true, shape: 'rect', openKsize: 3, closeKsize: 5,
    iterations: 1, maxIterations: 5
  },
  edges: {
    enabled: false, method: 'auto-canny', low: 0, high: 0,
    sigma: 1.4, lowerRatio: 0.66, upperRatio: 1.33
  },
  template: {
    threshold: 0.75, pyramid: true, coarseFactor: 2, nmsRadius: 0.5,
    subpixel: true, maxCandidates: 5
  },
  barcode: {
    enabled: false,
    symbologies: ['EAN-13', 'EAN-8', 'UPC-A', 'Code128', 'Code39'],
    minConfidence: 0.6, repair: true, maxRepairDigits: 2
  },
  detect: {
    minArea: 20, maxArea: 12000, targetDiameter: 120, tolerance: 18,
    rejectArea: 420, minCircularity: 0.38, pixelScale: 1, calibrated: false, targetUnit: 'px'
  },
  performance: { maxWorkingWidth: 640, annotate: false }
};

// 每个参数的范围与用途说明，可直接用于界面渲染或报告表格。
const PARAM_SPEC = {
  'preprocess.roi.auto': { label: '自动 ROI', type: 'bool', default: false, desc: '按 Otsu 前景投影自动收缩检测区域，减少全幅扫描' },
  'preprocess.roi.x': { label: 'ROI 左上 X', type: 'int', min: 0, max: 100000, default: 0, desc: '像素；宽高为 0 时表示全图' },
  'preprocess.roi.y': { label: 'ROI 左上 Y', type: 'int', min: 0, max: 100000, default: 0, desc: '像素' },
  'preprocess.roi.width': { label: 'ROI 宽', type: 'int', min: 0, max: 100000, default: 0, desc: '像素；超出图像会自动裁剪' },
  'preprocess.roi.height': { label: 'ROI 高', type: 'int', min: 0, max: 100000, default: 0, desc: '像素；超出图像会自动裁剪' },
  'preprocess.roi.padding': { label: 'ROI 外扩', type: 'int', min: 0, max: 512, default: 0, desc: '给边缘目标留出余量，避免轮廓贴边被截断' },
  'preprocess.roi.align': { label: 'ROI 对齐', type: 'int', min: 1, max: 128, default: 1, desc: '对齐到 N 像素，便于分块并行/缓存' },
  'preprocess.roi.minSize': { label: 'ROI 最小边', type: 'int', min: 8, max: 4096, default: 16, desc: '裁剪后小于该边长的 ROI 判定为无效' },
  'preprocess.blur.method': { label: '滤波方式', type: 'enum', values: ['gaussian', 'median', 'none'], default: 'gaussian', desc: '高斯适合一般噪声；中值适合椒盐噪声' },
  'preprocess.blur.ksize': { label: '滤波核', type: 'int', min: 1, max: 63, default: 5, desc: '自动取奇数，1 表示不滤波' },
  'preprocess.blur.sigma': { label: '高斯 sigma', type: 'number', min: 0, max: 20, default: 0, desc: '0 表示由核尺寸自动推导' },
  'threshold.method': { label: '阈值方式', type: 'enum', values: ['auto', 'otsu', 'triangle', 'fixed', 'adaptive'], default: 'auto', desc: 'auto 按直方图双峰分离度在 otsu/triangle 间自动选择' },
  'threshold.value': { label: '固定阈值', type: 'int', min: 0, max: 255, default: 115, desc: '仅 fixed 方式使用' },
  'threshold.inverse': { label: '暗目标取反', type: 'bool', default: true, desc: '深色零件在浅色背景上时需要反相' },
  'threshold.auto.minSeparation': { label: '最小双峰分离度', type: 'number', min: 0, max: 1, default: 0.35, desc: 'Otsu 类间方差占比下限，与双峰系数共同决定是否使用 Otsu' },
  'threshold.auto.minBimodality': { label: '最小双峰系数', type: 'number', min: 0, max: 1, default: 0.55, desc: 'BC=(偏度²+1)/(峰度+3)，高斯单峰≈0.33、双峰≈1；低于该值改用 triangle' },
  'threshold.auto.minContrast': { label: '最小对比度', type: 'int', min: 0, max: 255, default: 12, desc: '灰度动态范围低于该值直接判定为低对比度，输出告警' },
  'threshold.adaptive.blockSize': { label: '自适应窗口', type: 'int', min: 3, max: 255, default: 31, desc: '自动取奇数且不超过短边，光照不均可显著提升稳定性' },
  'threshold.adaptive.c': { label: '自适应常数 C', type: 'number', min: -50, max: 50, default: 7, desc: '越大越容易把弱边缘判为背景' },
  'morphology.enabled': { label: '启用形态学', type: 'bool', default: true, desc: '开运算去毛刺 + 闭运算补孔' },
  'morphology.shape': { label: '结构元形状', type: 'enum', values: ['rect', 'ellipse', 'cross'], default: 'rect', desc: '圆形零件优先 ellipse，细长目标用 rect' },
  'morphology.openKsize': { label: '开运算核', type: 'int', min: 1, max: 63, default: 3, desc: '1 表示跳过开运算' },
  'morphology.closeKsize': { label: '闭运算核', type: 'int', min: 1, max: 63, default: 5, desc: '1 表示跳过闭运算' },
  'morphology.iterations': { label: '迭代次数', type: 'int', min: 1, max: 20, default: 1, desc: '过大将吞掉小目标，按最小目标尺寸约束' },
  'morphology.maxIterations': { label: '迭代上限', type: 'int', min: 1, max: 20, default: 5, desc: '配置校验上限，防止误填造成耗时失控' },
  'edges.enabled': { label: '输出边缘', type: 'bool', default: false, desc: '需要边缘计数/边缘缺陷判定时开启' },
  'edges.method': { label: '边缘方式', type: 'enum', values: ['auto-canny', 'canny'], default: 'auto-canny', desc: 'auto-canny 按梯度中位数自适应高低阈值' },
  'edges.low': { label: '低阈值', type: 'int', min: 0, max: 255, default: 0, desc: '0 表示自适应' },
  'edges.high': { label: '高阈值', type: 'int', min: 0, max: 255, default: 0, desc: '0 表示自适应' },
  'edges.sigma': { label: 'Canny sigma', type: 'number', min: 0.1, max: 10, default: 1.4, desc: '越小越灵敏也越易受噪声影响' },
  'edges.lowerRatio': { label: '低阈值系数', type: 'number', min: 0.1, max: 3, default: 0.66, desc: '低阈值 = 梯度中位数 × 系数' },
  'edges.upperRatio': { label: '高阈值系数', type: 'number', min: 0.2, max: 6, default: 1.33, desc: '高阈值 = 梯度中位数 × 系数' },
  'template.threshold': { label: '匹配阈值', type: 'number', min: 0, max: 1, default: 0.75, desc: 'ZNCC 归一化相关度，光照变化场景建议 0.7~0.85' },
  'template.pyramid': { label: '金字塔加速', type: 'bool', default: true, desc: '先 1/2 分辨率粗定位再全分辨率精修' },
  'template.coarseFactor': { label: '粗搜索倍数', type: 'int', min: 2, max: 8, default: 2, desc: '粗搜索降采样倍数，越大越快但依赖精修半径' },
  'template.nmsRadius': { label: '候选抑制半径', type: 'number', min: 0, max: 2, default: 0.5, desc: '相对于模板短边的比例，用于多点匹配去重' },
  'template.subpixel': { label: '亚像素精修', type: 'bool', default: true, desc: '抛物线拟合峰值，定位精度约 0.1px' },
  'template.maxCandidates': { label: '候选数', type: 'int', min: 1, max: 50, default: 5, desc: '粗搜索保留的候选峰数量' },
  'barcode.enabled': { label: '启用条码', type: 'bool', default: false, desc: '需要 pyzbar 与系统 libzbar；缺失时返回明确错误而非静默失败' },
  'barcode.minConfidence': { label: '最低置信度', type: 'number', min: 0, max: 1, default: 0.6, desc: '多帧投票/校验修复后的综合置信度下限' },
  'barcode.repair': { label: '校验位修复', type: 'bool', default: true, desc: 'EAN/UPC/Code39 校验位不匹配时尝试单字符纠正' },
  'barcode.maxRepairDigits': { label: '最大修复位数', type: 'int', min: 1, max: 3, default: 2, desc: '允许纠正的字符数，越大误纠正风险越高' },
  'detect.minArea': { label: '最小面积', type: 'int', min: 0, max: 10000000, default: 20, desc: '像素面积，过滤噪点' },
  'detect.maxArea': { label: '最大面积', type: 'int', min: 1, max: 100000000, default: 12000, desc: '像素面积，过滤背景/整幅' },
  'detect.targetDiameter': { label: '目标直径', type: 'number', min: 0, max: 100000, default: 120, desc: '单位由 targetUnit 决定' },
  'detect.tolerance': { label: '允许偏差', type: 'number', min: 0, max: 100000, default: 18, desc: '直径/宽高的绝对偏差' },
  'detect.rejectArea': { label: '形状判定面积', type: 'number', min: 0, max: 100000000, default: 420, desc: '超过该面积才参与圆形度判定' },
  'detect.minCircularity': { label: '最小圆形度', type: 'number', min: 0, max: 1, default: 0.38, desc: '4πA/P²，星形/毛刺会明显偏低' },
  'detect.pixelScale': { label: '像素比例', type: 'number', min: 0, max: 1000, default: 1, desc: 'mm/px，需显式标定后生效' },
  'detect.calibrated': { label: '已标定', type: 'bool', default: false, desc: '未标定时只输出像素值' },
  'performance.maxWorkingWidth': { label: '分析降采样宽度', type: 'int', min: 0, max: 10000, default: 640, desc: '仅用于阈值/前景分析阶段，0 表示不降采样；640 足够稳定且耗时最低' },
  'performance.annotate': { label: '输出标注图', type: 'bool', default: false, desc: '基准测试默认关闭，避免 JPEG 编码计入算法耗时' }
};

const plainObject = v => Object.prototype.toString.call(v) === '[object Object]';

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (plainObject(value)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = clone(val);
    return out;
  }
  return value;
}

function mergeDeep(base, patch) {
  if (!plainObject(patch)) return clone(base);
  const out = clone(base);
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    out[key] = plainObject(val) && plainObject(out[key]) ? mergeDeep(out[key], val) : clone(val);
  }
  return out;
}

function getPath(obj, path) {
  return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  let cursor = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!plainObject(cursor[keys[i]])) cursor[keys[i]] = {};
    cursor = cursor[keys[i]];
  }
  cursor[keys[keys.length - 1]] = value;
}

// 按 PARAM_SPEC 强制类型并裁剪范围；非法值不抛异常，避免一个坏参数中断整条产线，
// 而是回退到默认值并记录 warning，由界面/记录暴露出来。
function sanitize(config) {
  const warnings = [];
  for (const [path, spec] of Object.entries(PARAM_SPEC)) {
    const raw = getPath(config, path);
    let value = raw;
    if (value === undefined || value === null || value === '') {
      value = clone(spec.default);
      setPath(config, path, value);
      continue;
    }
    if (spec.type === 'bool') {
      value = typeof value === 'string' ? /^(1|true|yes|on)$/i.test(value) : Boolean(value);
    } else if (spec.type === 'int' || spec.type === 'number') {
      const num = Number(value);
      if (!Number.isFinite(num)) {
        warnings.push(`${path} 不是有效数字（${raw}），已回退默认值 ${spec.default}`);
        value = clone(spec.default);
      } else {
        value = spec.type === 'int' ? Math.round(num) : num;
        if (spec.min !== undefined && value < spec.min) { warnings.push(`${path} 小于下限 ${spec.min}，已裁剪`); value = spec.min; }
        if (spec.max !== undefined && value > spec.max) { warnings.push(`${path} 大于上限 ${spec.max}，已裁剪`); value = spec.max; }
      }
    } else if (spec.type === 'enum') {
      value = String(value);
      if (!spec.values.includes(value)) {
        warnings.push(`${path} 取值 ${value} 不在 ${spec.values.join('/')} 中，已回退 ${spec.default}`);
        value = spec.default;
      }
    } else if (spec.type === 'string') {
      value = String(value);
    }
    setPath(config, path, value);
  }
  // 核尺寸必须是奇数，OpenCV 对偶数核会直接抛错。
  for (const path of ['preprocess.blur.ksize', 'morphology.openKsize', 'morphology.closeKsize']) {
    const value = getPath(config, path);
    if (value > 1 && value % 2 === 0) {
      setPath(config, path, value + 1);
      warnings.push(`${path} 必须为奇数，已调整为 ${value + 1}`);
    }
  }
  const adaptive = config.threshold.adaptive.blockSize;
  if (adaptive % 2 === 0) {
    config.threshold.adaptive.blockSize = adaptive + 1;
    warnings.push(`threshold.adaptive.blockSize 必须为奇数，已调整为 ${adaptive + 1}`);
  }
  if (config.detect.maxArea < config.detect.minArea) {
    config.detect.maxArea = config.detect.minArea;
    warnings.push('detect.maxArea 小于 minArea，已提升到 minArea');
  }
  if (config.morphology.iterations > config.morphology.maxIterations) {
    config.morphology.iterations = config.morphology.maxIterations;
    warnings.push('morphology.iterations 超过上限，已裁剪到 maxIterations');
  }
  return warnings;
}

// partial 为上层覆盖（配方、界面、测试），返回深合并 + 校验后的完整配置。
function resolveConfig(partial = {}) {
  const config = mergeDeep(DEFAULT_CONFIG, partial);
  const warnings = sanitize(config);
  return { config, warnings };
}

function describeParams() {
  return Object.entries(PARAM_SPEC).map(([path, spec]) => ({ path, ...spec }));
}

module.exports = { DEFAULT_CONFIG, PARAM_SPEC, resolveConfig, mergeDeep, describeParams, clone };
