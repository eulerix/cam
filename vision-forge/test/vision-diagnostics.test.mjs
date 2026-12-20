import test from 'node:test';
import assert from 'node:assert/strict';
import { post } from './helpers/server.mjs';

async function simShot(scenario = 'ok') {
  const shot = await post('/api/sim/shot', { scenario });
  assert.equal(shot.response.status, 200, shot.body.error);
}

test('ROI out of image bounds fails with an explicit Chinese error instead of NO_PART', async () => {
  await simShot();
  const recipe = await post('/api/recipes', {
    id: 'roi-out-of-range', name: 'ROI out of range', minArea: 20, maxArea: 12000,
    targetDiameter: 120, tolerance: 18, roi: { x: 5000, y: 5000, width: 100, height: 100 }
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);
  const inspected = await post('/api/inspect', { recipeId: 'roi-out-of-range' });
  assert.equal(inspected.response.status, 400);
  assert.match(inspected.body.error, /ROI 超出图像范围/);
  assert.match(inspected.body.error, /重新框选/);
});

test('ROI beyond current resolution is clipped and reported as a warning', async () => {
  await simShot();
  const recipe = await post('/api/recipes', {
    id: 'roi-clipped', name: 'ROI clipped', minArea: 20, maxArea: 12000,
    targetDiameter: 120, tolerance: 18, roi: { x: 0, y: 0, width: 700, height: 600 }
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);
  const inspected = await post('/api/inspect', { recipeId: 'roi-clipped' });
  assert.equal(inspected.response.status, 200, inspected.body.error);
  assert.equal(inspected.body.roiInfo.clipped, true);
  assert.ok(inspected.body.roiInfo.width <= 640 && inspected.body.roiInfo.height <= 480);
  assert.ok(inspected.body.warnings.some(w => /ROI 超出当前图像范围/.test(w)));
  assert.ok('annotationError' in inspected.body);
});

test('ROI limits detection to the selected region', async () => {
  await simShot();
  const recipe = await post('/api/recipes', {
    id: 'roi-limit', name: 'ROI limit', minArea: 20, maxArea: 12000,
    targetDiameter: 120, tolerance: 18, roi: { x: 90, y: 90, width: 170, height: 170 }
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);
  const inspected = await post('/api/inspect', { recipeId: 'roi-limit' });
  assert.equal(inspected.response.status, 200, inspected.body.error);
  assert.equal(inspected.body.parts.length, 1, 'ROI 内的目标应只有 1 个');
  assert.equal(inspected.body.roiInfo.applied, true);
});

test('template operator without a template reports an operator error instead of silently passing', async () => {
  await simShot();
  const recipe = await post('/api/recipes', {
    id: 'template-missing', name: 'template missing', minArea: 20, maxArea: 12000,
    targetDiameter: 120, tolerance: 18, operators: [{ id: 'template', threshold: 0.8 }]
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);
  const inspected = await post('/api/inspect', { recipeId: 'template-missing' });
  assert.equal(inspected.response.status, 200, inspected.body.error);
  assert.equal(inspected.body.decision, 'NG');
  assert.ok(Array.isArray(inspected.body.operatorErrors) && inspected.body.operatorErrors.length === 1);
  assert.equal(inspected.body.operatorErrors[0].operator, 'template');
  assert.match(inspected.body.operatorErrors[0].message, /模板/);
  assert.ok(inspected.body.failureReasons.some(f => f.code === 'OPERATOR_ERROR'));
});

test('undistort without calibration parameters fails loudly instead of using a fake default matrix', async () => {
  await simShot();
  const recipe = await post('/api/recipes', {
    id: 'undistort-missing', name: 'undistort missing', minArea: 20, maxArea: 12000,
    targetDiameter: 120, tolerance: 18, operators: [{ id: 'undistort' }]
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);
  const inspected = await post('/api/inspect', { recipeId: 'undistort-missing' });
  assert.equal(inspected.response.status, 400);
  assert.match(inspected.body.error, /畸变校正缺少标定参数/);
});
