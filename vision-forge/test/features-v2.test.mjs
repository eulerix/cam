import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { base, dataDir as DATA, post } from './helpers/server.mjs';

const preview = async () => (await (await fetch(base + '/api/preview')).json());

test('matchShape executes with Hu-moment comparison and reports score', async () => {
  await post('/api/sim/shot', { scenario: 'ok' });
  const frame = await preview();
  const recipe = await post('/api/recipes', {
    id: 'mshape-test', name: 'matchShape test', minArea: 10, maxArea: 50000, targetDiameter: 120, tolerance: 90,
    operators: [{ id: 'otsu' }, { id: 'matchShape', templateImage: frame.image, maxDiff: 1.0 }]
  });
  if (recipe.response.status !== 200) throw new Error(recipe.body.error);
  const r = await post('/api/inspect', { recipeId: 'mshape-test' });
  if (r.response.status !== 200) throw new Error(r.body.error);
  if (!r.body.shapeMatch || typeof r.body.shapeMatch.score !== 'number') throw new Error('shapeMatch missing');
  if (!r.body.opTimings.some(t => t.id === 'matchShape')) throw new Error('matchShape timing missing');
});

test('template library upload, list, file-based operator reference', async () => {
  await post('/api/sim/shot', { scenario: 'ok' });
  const frame = await preview();
  const up = await post('/api/templates', { name: 'test-part.png', image: frame.image });
  if (up.response.status !== 200) throw new Error(up.body.error);
  const list = await (await fetch(base + '/api/templates')).json();
  if (!list.templates.some(t => t.name === 'test-part.png')) throw new Error('template not listed');
  const recipe = await post('/api/recipes', {
    id: 'tmpl-file-test', name: 'template file test', minArea: 10, maxArea: 50000, targetDiameter: 120, tolerance: 90,
    operators: [{ id: 'template', templateFile: 'test-part.png', threshold: 0.3 }]
  });
  if (recipe.response.status !== 200) throw new Error(recipe.body.error);
  const r = await post('/api/inspect', { recipeId: 'tmpl-file-test' });
  if (r.response.status !== 200) throw new Error(r.body.error);
  if (!r.body.match || !r.body.match.score) throw new Error('template file reference did not resolve');
  const del = await fetch(base + '/api/templates/test-part.png', { method: 'DELETE' });
  if (del.status !== 200) throw new Error('template delete failed');
});

test('ONNX export and inference path works end to end', async (t) => {
  const modelFile = path.join(DATA, 'models', 'yolov8n.onnx');
  const jsonFile = modelFile.replace(/\.onnx$/, '.json');
  const preExisting = fs.existsSync(modelFile);
  if (!preExisting) {
    const health = await (await fetch(base + '/api/health')).json().catch(() => ({}));
    if (!health?.packages?.ultralytics?.ok) return t.skip('缺少本地 ONNX 模型且未安装 ultralytics，导出用例跳过');
  }
  await post('/api/sim/shot', { scenario: 'ok' });
  if (!preExisting) {
    const ex = await post('/api/yolo/export-onnx', { model: 'yolov8n.pt' });
    if (ex.response.status !== 200 || !ex.body.onnx) throw new Error('export failed: ' + (ex.body.error || 'no path'));
    if (!fs.existsSync(modelFile)) throw new Error('onnx file not written');
    if (!fs.existsSync(jsonFile)) throw new Error('names json not written');
  }
  const r = await post('/api/yolo/detect-onnx', { onnx: 'yolov8n.onnx', conf: 0.25 });
  if (r.response.status !== 200) throw new Error('onnx inference failed: ' + r.body.error);
  if (!Array.isArray(r.body.detections) || typeof r.body.ms !== 'number') throw new Error('onnx result shape invalid');
  if (!fs.existsSync(jsonFile)) throw new Error('names json missing for inference');
});
