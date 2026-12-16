import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { base, get, post, dataDir } from './helpers/server.mjs';

async function simFrame(scenario = 'ok') {
  const shot = await post('/api/sim/shot', { scenario });
  assert.equal(shot.response.status, 200, shot.body.error);
  const frame = await get('/api/frame');
  assert.equal(frame.response.status, 200);
  return frame.body;
}

test('capture without connected camera is rejected and never substitutes the cached frame', async () => {
  const before = await get('/api/frame');
  const r = await post('/api/capture', {});
  assert.equal(r.response.status, 409);
  assert.match(r.body.error, /尚未连接相机/);
  const after = await get('/api/frame');
  assert.equal(after.body.id, before.body.id);
  assert.equal(after.body.hash, before.body.hash);
});

test('invalid upload is rejected without polluting current frame', async () => {
  const before = await get('/api/frame');
  const r = await post('/api/frame', { image: 'not-base64' });
  assert.equal(r.response.status, 400);
  const after = await get('/api/frame');
  assert.equal(after.body.id, before.body.id);
});

test('manual inspection binds frame identity, archives original and annotated image, and lists lightweight summary', async () => {
  const frame = await simFrame('ok');
  const r = await post('/api/inspect', { recipeId: 'default', expectedFrameId: frame.id });
  assert.equal(r.response.status, 200, r.body.error);
  assert.equal(r.body.frameId, frame.id);
  assert.equal(r.body.frameHash, frame.hash);
  assert.equal(r.body.frameSource, 'sim');
  assert.equal(r.body.trigger, 'manual');
  assert.equal(r.body.measurement.calibrated, false);
  assert.equal(r.body.measurement.unit, 'px');
  assert.equal(r.body.parts[0].unit, 'px');
  assert.equal(r.body.parts[0].diameter, r.body.parts[0].diameterPx);
  assert.ok(r.body.file && fs.existsSync(path.join(dataDir, 'images', r.body.file)));
  assert.ok(r.body.rawFile && fs.existsSync(path.join(dataDir, 'images', r.body.rawFile)));

  const list = await get('/api/records?limit=10');
  const row = list.body.find(x => x.id === r.body.id);
  assert.ok(row);
  assert.equal(row.frameId, frame.id);
  assert.equal(row.frameSource, 'sim');
  assert.equal(row.image, undefined);
  assert.equal(row.parts, undefined);

  const detail = await get('/api/records/' + r.body.id);
  assert.equal(detail.body.frameHash, frame.hash);
  assert.ok(Array.isArray(detail.body.parts));
});

test('stale expectedFrameId is rejected with FRAME_CHANGED', async () => {
  const frame = await simFrame('ok');
  const next = await simFrame('ok');
  const r = await post('/api/inspect', { recipeId: 'default', expectedFrameId: frame.id });
  assert.equal(r.response.status, 409);
  assert.equal(r.body.code, 'FRAME_CHANGED');
  assert.equal(r.body.frameId, next.id);
});

test('missing recipe returns 409 instead of silently using another recipe', async () => {
  await simFrame('ok');
  const r = await post('/api/inspect', { recipeId: 'does-not-exist' });
  assert.equal(r.response.status, 409);
  assert.match(r.body.error, /配方不存在/);
});

test('mm target is refused without calibration; explicit calibration changes units and measurements', async () => {
  const rejected = await post('/api/recipes', {
    id: 'mm-uncalibrated', name: 'mm-uncalibrated', targetUnit: 'mm', calibrated: false
  });
  assert.equal(rejected.response.status, 400);

  const cal = await post('/api/calibration/pixel-scale', { pixelDistance: 200, realDistance: 10, unit: 'mm' });
  assert.equal(cal.response.status, 200);
  assert.ok(Math.abs(cal.body.pixelScale - 0.05) < 1e-12);

  const recipe = await post('/api/recipes', {
    id: 'mm-calibrated', name: 'mm-calibrated', threshold: 115, minArea: 20, maxArea: 12000,
    rejectArea: 420, targetDiameter: 6, tolerance: 5, targetUnit: 'mm', calibrated: true, unit: 'mm',
    pixelScale: 0.05, calibrationId: cal.body.id
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);
  await simFrame('ok');
  const r = await post('/api/inspect', { recipeId: 'mm-calibrated' });
  assert.equal(r.response.status, 200, r.body.error);
  assert.equal(r.body.measurement.calibrated, true);
  assert.equal(r.body.measurement.unit, 'mm');
  assert.ok(Math.abs(r.body.parts[0].diameter - r.body.parts[0].diameterPx * 0.05) < 0.002);
  assert.equal(r.body.pixelScale, 0.05);
});

test('calibration from another resolution cannot be used for mm inspection', async () => {
  const cal = await post('/api/calibration/pixel-scale', {
    pixelDistance: 100, realDistance: 5, width: 800, height: 600
  });
  assert.equal(cal.response.status, 200);
  const recipe = await post('/api/recipes', {
    id: 'mm-wrong-resolution', name: 'mm-wrong-resolution', targetUnit: 'mm', calibrated: true, unit: 'mm',
    calibrationId: cal.body.id, targetDiameter: 6, tolerance: 5,
    calibrationResolution: { width: 800, height: 600 }
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);
  await simFrame('ok');
  const r = await post('/api/inspect', { recipeId: 'mm-wrong-resolution' });
  assert.equal(r.response.status, 409);
  assert.equal(r.body.code, 'CALIBRATION_RESOLUTION_MISMATCH');
  assert.match(r.body.error, /重新标定/);
});

test('mock camera captures genuinely new frames and capture-inspect uses that frame', async () => {
  const connect = await post('/api/camera/connect', { id: 'mock' });
  assert.equal(connect.response.status, 200, connect.body.error);
  assert.equal(connect.body.frame.source, 'camera-mock');
  const c1 = await post('/api/capture', {});
  await new Promise(r => setTimeout(r, 1050));
  const c2 = await post('/api/capture', {});
  assert.equal(c1.response.status, 200, c1.body.error);
  assert.equal(c2.response.status, 200, c2.body.error);
  assert.notEqual(c1.body.id, c2.body.id);
  assert.notEqual(c1.body.hash, c2.body.hash);
  const inspected = await post('/api/inspect', { recipeId: 'default', capture: true });
  assert.equal(inspected.response.status, 200, inspected.body.error);
  assert.equal(inspected.body.frameSource, 'camera-mock');
  assert.equal(inspected.body.trigger, 'capture-inspect');
  assert.equal(inspected.body.cameraId, 'mock');
  await post('/api/camera/disconnect', {});
});

test('auto run inspects an unprocessed current frame once, then only newly published frames', async () => {
  await post('/api/auto/stop', {});
  const frame = await simFrame('ok');
  // 确保这张帧没有历史检测记录（使用全新帧即可）。
  const start = await post('/api/auto/start', { intervalMs: 350, recipeId: 'default' });
  assert.equal(start.response.status, 200, start.body.error);
  await new Promise(r => setTimeout(r, 1200));
  let status = (await get('/api/auto/status')).body;
  assert.equal(status.count, 1, JSON.stringify(status));
  assert.equal(status.lastFrameId, frame.id);
  await new Promise(r => setTimeout(r, 1300));
  status = (await get('/api/auto/status')).body;
  assert.equal(status.count, 1, 'same frame must not be counted twice');
  assert.equal(status.errors, 0);

  const next = await simFrame('ng');
  await new Promise(r => setTimeout(r, 1400));
  status = (await get('/api/auto/status')).body;
  assert.equal(status.count, 2);
  assert.equal(status.ng, 1);
  assert.equal(status.lastFrameId, next.id);
  await post('/api/auto/stop', {});
});

test('auto start rejects missing recipe and running recipe changes', async () => {
  await post('/api/auto/stop', {});
  const bad = await post('/api/auto/start', { recipeId: 'missing-auto' });
  assert.equal(bad.response.status, 409);
  const ok = await post('/api/auto/start', { recipeId: 'default', intervalMs: 1000 });
  assert.equal(ok.response.status, 200);
  const again = await post('/api/auto/start', { recipeId: 'mm-calibrated' });
  assert.equal(again.response.status, 409);
  await post('/api/auto/stop', {});
});

test('camera auto run stops after consecutive inspection errors instead of retrying forever', async () => {
  const connect = await post('/api/camera/connect', { id: 'mock' });
  assert.equal(connect.response.status, 200, connect.body.error);
  const start = await post('/api/auto/start', { intervalMs: 250, recipeId: 'mm-wrong-resolution' });
  assert.equal(start.response.status, 200, start.body.error);
  const deadline = Date.now() + 20000;
  let status;
  while (Date.now() < deadline) {
    status = (await get('/api/auto/status')).body;
    if (!status.running && status.consecutiveErrors >= status.maxConsecutiveErrors) break;
    await new Promise(r => setTimeout(r, 300));
  }
  assert.equal(status.running, false);
  assert.ok(status.errors >= 5);
  assert.match(status.lastError, /连续失败 5 次/);
  await post('/api/camera/disconnect', {});
});

test('API errors stay JSON for malformed JSON and unknown routes', async () => {
  const malformed = await fetch(base + '/api/recipes', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":'
  });
  assert.equal(malformed.status, 400);
  const body = await malformed.json();
  assert.ok(body.error);
  const missing = await get('/api/not-a-real-endpoint');
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.code, 'API_NOT_FOUND');
});

test('record filters and stats use recipeId and source', async () => {
  const bySource = await get('/api/records?source=simulation&decision=OK&limit=20');
  assert.ok(bySource.body.length > 0);
  assert.ok(bySource.body.every(r => r.decision === 'OK' && r.frameSource === 'sim'));
  const stats = await get('/api/stats?recipeId=default');
  assert.ok(stats.body.total > 0);
  const csv = await fetch(base + '/api/records.csv?verbose=1');
  const text = await csv.text();
  assert.match(text, /frameId/);
  assert.match(text, /rawFile/);
});
