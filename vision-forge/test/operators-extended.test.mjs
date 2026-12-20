import test from 'node:test';
import { base as B, post } from './helpers/server.mjs';

test('qrcode operator runs and reports trace with timings', async () => {
  await post('/api/sim/shot', { scenario: 'ok' });
  const recipe = await post('/api/recipes', {
    id: 'qr-test', name: 'qr-test', minArea: 20, maxArea: 12000, targetDiameter: 120, tolerance: 30,
    operators: [{ id: 'gray' }, { id: 'qrcode' }]
  });
  if (recipe.response.status !== 200) throw new Error(recipe.body.error);
  const result = await post('/api/inspect', { recipeId: 'qr-test' });
  if (result.response.status !== 200) throw new Error(result.body.error);
  if (result.body.operators.join(',') !== 'gray,qrcode') throw new Error('qrcode operator not in trace');
  if (!Array.isArray(result.body.opTimings) || !result.body.opTimings.some(t => t.id === 'qrcode')) throw new Error('qrcode timing missing');
  if (!Array.isArray(result.body.qrcodes)) throw new Error('qrcodes field missing');
});

test('operator timings sum is reported per stage', async () => {
  await post('/api/sim/shot', { scenario: 'ok' });
  const recipe = await post('/api/recipes', {
    id: 'timing-test', name: 'timing-test', minArea: 20, maxArea: 12000,
    targetDiameter: 120, tolerance: 30,
    operators: [{ id: 'gray' }, { id: 'gaussian', ksize: 5 }, { id: 'otsu', inverse: true }]
  });
  if (recipe.response.status !== 200) throw new Error(recipe.body.error);
  const result = await post('/api/inspect', { recipeId: 'timing-test' });
  if (result.response.status !== 200) throw new Error(result.body.error);
  const t = result.body.opTimings;
  if (!t || !t.length) throw new Error('no timings');
  for (const stage of t) {
    if (typeof stage.ms !== 'number' || stage.ms < 0) throw new Error('invalid stage ms');
  }
});
