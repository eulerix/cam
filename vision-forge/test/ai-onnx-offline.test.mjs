import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, post } from './helpers/server.mjs';

const modelDir = path.join(dataDir, 'models');
const simShot = async () => {
  const shot = await post('/api/sim/shot', { scenario: 'ok' });
  assert.equal(shot.response.status, 200, shot.body.error);
};

test('active model must exist in data/models and never triggers a download', async () => {
  const r = await post('/api/yolo/models/active', { model: 'not-downloaded.pt' });
  assert.equal(r.response.status, 400);
  assert.match(r.body.error, /data\/models/);
  assert.match(r.body.error, /不会自动下载/);

  const withPath = await post('/api/yolo/models/active', { model: '../outside.pt' });
  assert.equal(withPath.response.status, 400);
  assert.match(withPath.body.error, /不能带路径/);
});

test('ONNX model outside data/models or missing is rejected with clear errors', async () => {
  await simShot();
  const outside = await post('/api/yolo/detect-onnx', { onnx: '/tmp/outside.onnx' });
  assert.equal(outside.response.status, 400);
  assert.match(outside.body.error, /必须位于 data\/models/);

  const missing = await post('/api/yolo/detect-onnx', { onnx: 'missing-model.onnx' });
  assert.equal(missing.response.status, 400);
  assert.match(missing.body.error, /未找到 ONNX 模型/);
});

test('ONNX confidence threshold is validated before model loading', async () => {
  await simShot();
  const r = await post('/api/yolo/detect-onnx', { onnx: 'missing-model.onnx', conf: 2 });
  assert.equal(r.response.status, 400);
  assert.match(r.body.error, /置信度/);
});

test('ONNX inference refuses to guess class names when the names file is missing', async () => {
  await simShot();
  const onnx = path.join(modelDir, 'noname.onnx');
  fs.writeFileSync(onnx, Buffer.alloc(2048));
  try {
    const r = await post('/api/yolo/detect-onnx', { onnx: 'noname.onnx', conf: 0.25 });
    assert.equal(r.response.status, 400);
    assert.match(r.body.error, /缺少类别名文件/);
  } finally {
    fs.rmSync(onnx, { force: true });
  }
});

test('ONNX class name count mismatch is reported explicitly', async (t) => {
  if (!fs.existsSync(path.join(modelDir, 'yolov8n.onnx'))) return t.skip('缺少本地 yolov8n.onnx');
  await simShot();
  const r = await post('/api/yolo/detect-onnx', { onnx: 'yolov8n.onnx', conf: 0.25, names: ['only-one'] });
  assert.equal(r.response.status, 400);
  assert.match(r.body.error, /类别名数量/);
});
