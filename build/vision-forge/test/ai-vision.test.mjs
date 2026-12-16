import test from 'node:test';
import { base, post } from './helpers/server.mjs';

// .pt 推理需要 ultralytics + torch；未安装时跳过而不是让整个套件变红。
async function hasUltralytics() {
  const health = await (await fetch(base + '/api/health')).json().catch(() => ({}));
  return health?.packages?.ultralytics?.ok === true;
}

test('YOLO operator is registered and model endpoint works', async () => {
  const [operatorsRes, modelsRes] = await Promise.all([fetch(base + '/api/operators'), fetch(base + '/api/yolo/models')]);
  const { operators } = await operatorsRes.json();
  const models = await modelsRes.json();
  if (!operators.some(o => o.id === 'yolo')) throw new Error('YOLO missing from operator catalog');
  if (!Array.isArray(models.models) || !Array.isArray(models.presets)) throw new Error('model API shape invalid');
});

test('YOLO recipe integrates detections into inspection record', async (t) => {
  if (!await hasUltralytics()) return t.skip('未安装 ultralytics（可选组件），.pt 推理用例跳过；ONNX 推理见 features-v2');
  await post('/api/sim/shot', { scenario: 'ok' });
  const recipe = await post('/api/recipes', {
    id: 'yolo-integration', name: 'YOLO integration', minArea: 10, maxArea: 50000,
    targetDiameter: 120, tolerance: 80, rejectArea: 100000,
    operators: [{ id: 'otsu' }, { id: 'yolo', model: 'yolov8n.pt', conf: 0.25, imgsz: 320 }]
  });
  if (recipe.response.status !== 200) throw new Error(recipe.body.error);
  const result = await post('/api/inspect', { recipeId: 'yolo-integration' });
  if (result.response.status !== 200) throw new Error(result.body.error);
  if (!result.body.yolo || !Array.isArray(result.body.yolo.detections)) throw new Error('YOLO results missing from record');
  if (!result.body.opTimings.some(t => t.id === 'yolo')) throw new Error('YOLO stage timing missing');
});

test('OpenCV barcode and undistort stages execute safely', async () => {
  await post('/api/sim/shot', { scenario: 'ok' });
  const recipe = await post('/api/recipes', {
    id: 'cv-extra', name: 'OpenCV extra', minArea: 10, maxArea: 50000,
    targetDiameter: 120, tolerance: 80,
    operators: [{ id: 'undistort', cameraMatrix: [[1000,0,320],[0,1000,240],[0,0,1]], distCoeffs: [0,0,0,0,0] }, { id: 'barcode' }, { id: 'qrcode' }]
  });
  if (recipe.response.status !== 200) throw new Error(recipe.body.error);
  const result = await post('/api/inspect', { recipeId: 'cv-extra' });
  if (result.response.status !== 200) throw new Error(result.body.error);
  if (!Array.isArray(result.body.barcodes) || !Array.isArray(result.body.qrcodes)) throw new Error('barcode result fields missing');
  for (const id of ['undistort', 'barcode', 'qrcode']) if (!result.body.opTimings.some(t => t.id === id)) throw new Error(`${id} stage timing missing`);
});
