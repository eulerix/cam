import test from 'node:test';
import { j, post } from './helpers/server.mjs';

test('persistent worker handles repeated inspections', async () => {
  const first = await post('/api/sim/shot', { scenario: 'ok' });
  if (!first.body.ok) throw new Error(first.body.error);
  const durations = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const result = await post('/api/inspect', { recipeId: 'default' });
    durations.push(Math.round(performance.now() - t0));
    if (result.body.decision !== 'OK') throw new Error(`unexpected ${result.body.decision}`);
  }
  console.log('worker inspection ms:', durations.join(','));
});

test('pixel calibration returns real-unit scale', async () => {
  const result = await post('/api/calibration/pixel-scale', { pixelDistance: 200, realDistance: 10, unit: 'mm' });
  if (result.body.pixelScale !== 0.05) throw new Error(`bad scale ${result.body.pixelScale}`);
});

test('ROI recipe persists and changes measurement units', async () => {
  const result = await post('/api/recipes', {
    id: 'roi-test', name: 'ROI test', threshold: 115, minArea: 20, maxArea: 12000,
    rejectArea: 420, targetDiameter: 120, tolerance: 18, pixelScale: 0.5,
    roi: { x: 0, y: 0, width: 640, height: 480 }
  });
  if (result.body.pixelScale !== 0.5 || result.body.roi.width !== 640) throw new Error('recipe fields not persisted');
});

test('bad calibration input is rejected', async () => {
  const result = await post('/api/calibration/pixel-scale', { pixelDistance: 0, realDistance: 10 });
  if (result.response.status !== 400) throw new Error(`expected 400, got ${result.response.status}`);
});

test('simulation produces NG, OK, and PLC records', async () => {
  let result = await post('/api/sim/shot', { scenario: 'ng' });
  result = await post('/api/inspect', { recipeId: 'default' });
  if (result.body.decision !== 'NG' || result.body.defects < 1) throw new Error('NG simulation failed');
  await post('/api/sim/shot', { scenario: 'ok' });
  result = await post('/api/inspect', { recipeId: 'default' });
  if (result.body.decision !== 'OK') throw new Error('OK simulation failed');
  const plc = await j('/api/sim/plc');
  if (!plc.body.writes.length) throw new Error('PLC simulation has no writes');
});
