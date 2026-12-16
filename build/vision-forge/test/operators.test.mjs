import test from 'node:test';
import { base as B, post } from './helpers/server.mjs';

const image = async () => {
  const r = await post('/api/sim/shot', { scenario: 'ok' });
  if (!r.body.ok) throw new Error(r.body.error);
};

test('operator registry exposes grouped industrial operators', async () => {
  const r = await fetch(B + '/api/operators');
  const body = await r.json();
  const ids = new Set(body.operators.map(o => o.id));
  for (const id of ['gaussian', 'otsu', 'adaptive', 'open', 'close', 'canny', 'contours', 'measureCircle', 'template']) {
    if (!ids.has(id)) throw new Error(`missing operator ${id}`);
  }
  if (body.categories.length < 5) throw new Error('operator categories incomplete');
});

test('custom Otsu and morphology pipeline executes', async () => {
  await image();
  const recipe = await post('/api/recipes', {
    id: 'operator-test', name: 'operator-test', minArea: 20, maxArea: 12000,
    targetDiameter: 120, tolerance: 30, rejectArea: 420, pixelScale: 1,
    operators: [{ id: 'gray' }, { id: 'gaussian', ksize: 5 }, { id: 'otsu', inverse: true }, { id: 'open', ksize: 3, iterations: 1 }]
  });
  if (recipe.response.status !== 200) throw new Error(recipe.body.error);
  const result = await post('/api/inspect', { recipeId: 'operator-test' });
  if (result.response.status !== 200) throw new Error(result.body.error);
  if (result.body.operators.join(',') !== 'gray,gaussian,otsu,open') throw new Error('operator trace missing');
  if (!['OK', 'NG'].includes(result.body.decision)) throw new Error('invalid decision');
});

test('invalid image fails with controlled 400 response', async () => {
  const result = await post('/api/inspect', { image: 'not-base64', recipeId: 'default' });
  if (result.response.status !== 400 || !result.body.error) throw new Error('invalid image was not rejected');
});
