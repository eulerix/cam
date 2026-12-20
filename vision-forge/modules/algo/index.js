// 算法模块入口：统一导出 + 可选内核注册（需把 algo 加入 VF_MODULES 才生效）。
// 不修改 core.js / vision.js，接入方式见 docs/algo-report.md。
'use strict';

const config = require('./config');
const roi = require('./roi');
const threshold = require('./threshold');
const morphology = require('./morphology');
const template = require('./template');
const barcode = require('./barcode');
const pipeline = require('./pipeline');
const infer = require('./infer');
const runtime = require('./runtime');

// 关键算法适用场景与限制，供界面提示与验收文档引用。
const OPERATOR_INFO = [
  {
    id: 'roi', name: 'ROI 预处理', module: 'modules/algo/roi.js',
    applies: '工件位置相对稳定、画面中存在大面积背景；需要先缩小处理区域以降低节拍',
    limits: '自动 ROI 依赖 Otsu 前景占比，背景纹理丰富或前景贴边时可能裁掉目标；不支持旋转 ROI',
    params: ['preprocess.roi.auto', 'preprocess.roi.padding', 'preprocess.roi.align', 'preprocess.roi.minSize']
  },
  {
    id: 'threshold', name: '阈值（Otsu/Triangle/自适应）', module: 'modules/algo/threshold.js',
    applies: '光照基本均匀优先 Otsu；单峰/弱对比（如磨砂金属、低反差印刷）自动退化为 Triangle；光照不均用 adaptive',
    limits: '双峰分离度低时任何全局阈值都不稳，需配合光源或改用局部阈值；自适应阈值对大面积纯色区域会放大噪声',
    params: ['threshold.method', 'threshold.auto.minSeparation', 'threshold.auto.minContrast', 'threshold.adaptive.blockSize']
  },
  {
    id: 'morphology', name: '形态学开闭', module: 'modules/algo/morphology.js',
    applies: '去除毛刺/噪点（开）、填补孔洞/断线（闭）；圆形目标优先椭圆结构元',
    limits: '核尺寸超过目标短边一半会吞掉目标；高迭代次数线性增加耗时，需按节拍限制 maxIterations',
    params: ['morphology.openKsize', 'morphology.closeKsize', 'morphology.iterations', 'morphology.shape']
  },
  {
    id: 'edges', name: 'Canny 自适应边缘', module: 'modules/algo/threshold.js',
    applies: '缺陷/轮廓完整性检查；梯度中位数自适应阈值可减少换批次重新调参',
    limits: '低对比度边缘会漏检；纹理噪声大时中位数偏高，建议先滤波再算梯度',
    params: ['edges.enabled', 'edges.lowerRatio', 'edges.upperRatio', 'edges.sigma']
  },
  {
    id: 'template', name: 'ZNCC 模板匹配', module: 'modules/algo/template.js',
    applies: '定位标记点/丝印/固定图形；ZNCC 对整体亮度与对比度线性变化不敏感',
    limits: '不支持旋转与明显缩放；模板纹理过少（方差≈0）时拒绝匹配；遮挡超过 30% 会显著降分',
    params: ['template.threshold', 'template.pyramid', 'template.coarseFactor', 'template.subpixel']
  },
  {
    id: 'barcode', name: '条码校验与容错', module: 'modules/algo/barcode.js',
    applies: 'EAN-13/EAN-8/UPC-A/Code39 的产线读码；多帧多角度解码后投票可显著降低错码率',
    limits: '不解码图像本身（解码依赖 pyzbar/libzbar）；Code128 校验需符号值，文本层无法复核；修复仅在单位误读可解时启用',
    params: ['barcode.enabled', 'barcode.minConfidence', 'barcode.repair', 'barcode.maxRepairDigits']
  }
];

function createApi(deps = {}) {
  if (typeof deps.runner !== 'function') throw new Error('createApi 需要 deps.runner(script) 执行器');
  return {
    config, roi, threshold, morphology, template, barcode, runtime,
    pipeline: pipeline.createPipeline({ runner: deps.runner }),
    infer: infer.createInfer({ runner: deps.runner }),
    OPERATOR_INFO
  };
}

// 可选内核注册：core.js 的模块列表加入 algo 后才会执行；不改动现有模块。
function register(k) {
  const runner = runtime.createKernelRunner(k);
  const api = createApi({ runner });
  k.algo = api;
  k.runAlgoPipeline = (image, recipe = {}, options = {}) => api.pipeline.run(image, {
    config: options.config || recipe.algo || {},
    recipe,
    templateImage: options.templateImage,
    decodeBarcode: recipe.operators?.some(o => o.id === 'barcode'),
    annotate: options.annotate
  });
  k.route('get', '/api/algo/params', (_req, res) => res.json({
    defaults: config.DEFAULT_CONFIG,
    params: config.describeParams(),
    operators: OPERATOR_INFO
  }));
  k.route('post', '/api/algo/inspect', async (req, res) => {
    try {
      const image = String(req.body.image || k.state.frame?.image || '');
      if (!image) return res.status(409).json({ error: '请先拍照或上传图像', code: 'NO_FRAME' });
      const recipe = req.body.recipe || {};
      res.json(await k.runAlgoPipeline(image, recipe, req.body));
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
}

module.exports = {
  config, roi, threshold, morphology, template, barcode, pipeline, infer, runtime,
  OPERATOR_INFO, createApi, register,
  DEFAULT_CONFIG: config.DEFAULT_CONFIG,
  PARAM_SPEC: config.PARAM_SPEC,
  resolveConfig: config.resolveConfig,
  describeParams: config.describeParams,
  createPipeline: pipeline.createPipeline,
  createInfer: infer.createInfer,
  createScriptRunner: runtime.createScriptRunner
};
