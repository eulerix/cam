// 算法流水线集成测试：通过常驻 Python worker 在合成图上验证
// 阈值自适应、低对比度兜底、光照不均、自动 ROI、模板匹配与尺寸判定。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createScriptRunner } = require('../modules/algo/runtime');
const { createPipeline } = require('../modules/algo/pipeline');

const runner = createScriptRunner({ timeoutMs: 120000 });
after(() => runner.close());

const GEN_SCRIPT = `
import cv2, numpy as np, base64

def enc(im, q=90):
    return base64.b64encode(cv2.imencode('.jpg', im, [cv2.IMWRITE_JPEG_QUALITY, q])[1]).decode()

def scene(bg, fg, noise=6):
    im = np.full((480, 640, 3), bg, np.uint8)
    im = cv2.GaussianBlur(im, (9, 9), 0)
    for cx, cy, r in [(170, 170, 60), (430, 150, 55), (300, 340, 58)]:
        cv2.circle(im, (cx, cy), r, (fg, fg, fg), -1)
    rng = np.random.default_rng(20261216)
    im = np.clip(im.astype(np.int16) + rng.normal(0, noise, im.shape).astype(np.int16), 0, 255).astype(np.uint8)
    im = cv2.GaussianBlur(im, (3, 3), 0)
    return im

std = scene(232, 62)
low = scene(150, 125)

grad = np.zeros((480, 640, 3), np.uint8)
for i in range(640):
    grad[:, i] = int(165 + (i / 639.0) * 60)
grad = cv2.GaussianBlur(grad, (9, 9), 0)
for cx, cy, r in [(170, 170, 60), (430, 150, 55), (300, 340, 58)]:
    cv2.circle(grad, (cx, cy), r, (150, 150, 150), -1)
rng = np.random.default_rng(7)
grad = np.clip(grad.astype(np.int16) + rng.normal(0, 4, grad.shape).astype(np.int16), 0, 255).astype(np.uint8)

result = {'standard': enc(std), 'lowContrast': enc(low), 'gradient': enc(grad),
          'template': enc(std[120:220, 120:220], 95)}
`;

let framesPromise = null;
function frames() {
  framesPromise = framesPromise || runner(GEN_SCRIPT);
  return framesPromise;
}

const pipeline = createPipeline({ runner });
const RECIPE = { minArea: 20, maxArea: 12000, targetDiameter: 120, tolerance: 25 };

test('自动阈值：标准场景 3 个目标判定 OK，并返回逐阶段耗时', async () => {
  const frame = await frames();
  const result = await pipeline.run(frame.standard, { recipe: RECIPE });
  assert.equal(result.decision, 'OK');
  assert.equal(result.parts.length, 3);
  assert.equal(result.plan.threshold.detail.selected, 'otsu');
  for (const key of ['decode', 'preprocess', 'threshold', 'morphology', 'detect', 'analyze', 'total']) {
    assert.equal(typeof result.stageMs[key], 'number', `缺少阶段耗时 ${key}`);
  }
  assert.ok(result.stageMs.total > 0);
});

test('低对比度场景：自动阈值检出 3 个目标，固定 115 检出 0 个', async () => {
  const frame = await frames();
  const auto = await pipeline.run(frame.lowContrast, { recipe: RECIPE });
  assert.equal(auto.parts.length, 3, `自动阈值应检出 3 个目标，实际 ${auto.parts.length}`);
  assert.equal(auto.decision, 'OK');

  const fixed = await pipeline.run(frame.lowContrast, { recipe: RECIPE, config: { threshold: { method: 'fixed', value: 115 } } });
  assert.ok(fixed.parts.length < 3, `固定阈值不应完整检出，实际 ${fixed.parts.length}`);
  assert.equal(fixed.decision, 'NG');
});

test('光照不均场景：自适应阈值检出 3 个目标', async () => {
  const frame = await frames();
  const result = await pipeline.run(frame.gradient, {
    recipe: RECIPE,
    config: { threshold: { method: 'adaptive', adaptive: { blockSize: 51, c: 5 } } }
  });
  assert.equal(result.parts.length, 3, `自适应阈值应检出 3 个目标，实际 ${result.parts.length}`);
  assert.equal(result.decision, 'OK');
  assert.equal(result.plan.threshold.method, 'adaptive');
});

test('自动 ROI：收缩到前景区域，结果坐标仍映射回全图', async () => {
  const frame = await frames();
  const result = await pipeline.run(frame.standard, {
    recipe: RECIPE,
    config: { preprocess: { roi: { auto: true, padding: 8 } } }
  });
  assert.equal(result.roiSource, 'auto');
  assert.ok(result.roi.width < 640 && result.roi.height < 480, `ROI 应小于全图：${result.roi.width}×${result.roi.height}`);
  assert.equal(result.parts.length, 3);
  const centers = result.parts.map(p => `${Math.round(p.x)},${Math.round(p.y)}`).sort();
  assert.deepEqual(centers, ['170,170', '300,340', '430,150']);
  assert.ok(result.warnings.some(w => w.includes('自动 ROI')));
});

test('模板匹配：ROI 内 ZNCC 匹配命中已知位置', async () => {
  const frame = await frames();
  const result = await pipeline.run(frame.standard, {
    recipe: RECIPE,
    templateImage: frame.template,
    config: { template: { threshold: 0.8 } }
  });
  assert.ok(result.match, '应返回模板匹配结果');
  assert.equal(result.match.passed, true, `score=${result.match.score}`);
  assert.ok(Math.abs(result.match.x - 120) <= 2, `x=${result.match.x}`);
  assert.ok(Math.abs(result.match.y - 120) <= 2, `y=${result.match.y}`);
  assert.ok(result.match.score > 0.9);
});

test('尺寸判定：目标直径明显不符时判 NG', async () => {
  const frame = await frames();
  const result = await pipeline.run(frame.standard, {
    recipe: { minArea: 20, maxArea: 12000, targetDiameter: 60, tolerance: 5 }
  });
  assert.equal(result.decision, 'NG');
  assert.ok(result.defects.length >= 3);
  assert.ok(result.defects.every(d => d.type === 'diameter_out_of_tolerance'));
});

test('未标定却按 mm 判定时明确报错，而不是静默输出像素', async () => {
  const frame = await frames();
  await assert.rejects(
    () => pipeline.run(frame.standard, { recipe: { ...RECIPE, targetUnit: 'mm', calibrated: false } }),
    /未标定/
  );
});
