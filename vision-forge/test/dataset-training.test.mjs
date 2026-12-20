import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post } from './helpers/server.mjs';

async function simImage(scenario) {
  const shot = await post('/api/sim/shot', { scenario });
  assert.equal(shot.response.status, 200, shot.body.error);
  const state = await get('/api/state');
  assert.equal(state.response.status, 200, state.body.error);
  assert.ok(state.body.frame?.image, '仿真帧应包含图像');
  return state.body.frame.image;
}

async function addImages(datasetId, images, source = 'upload') {
  const r = await post(`/api/datasets/${datasetId}/images`, { images, source });
  assert.equal(r.response.status, 200, r.body.error);
  return r.body;
}

test('数据集 → 标注 → 训练 → 模型发布 → 流程推理完整链路', async () => {
  // 1. 建集与类别
  const created = await post('/api/datasets', { name: 'E2E 分类数据集' });
  assert.equal(created.response.status, 200, created.body.error);
  const ds = created.body;
  assert.deepEqual(ds.categories.map(c => c.name), ['OK', 'NG']);

  const added = await post(`/api/datasets/${ds.id}/categories`, { name: '划痕', color: '#f0b25e' });
  assert.equal(added.response.status, 200, added.body.error);
  const scratch = added.body.category;
  assert.equal(scratch.name, '划痕');

  // 2. 仿真原图导入（模拟本地/文件夹上传按 Base64 分批提交）
  for (const [scenario, categoryId] of [['ok', 'ok'], ['ng', 'ng']]) {
    let addedCount = 0;
    for (let attempt = 0; attempt < 30 && addedCount < 10; attempt++) {
      const image = await simImage(scenario);
      const res = await addImages(ds.id, [{ name: `${scenario}-${attempt}.jpg`, data: image }], 'folder');
      if (res.added.length) addedCount += 1;
    }
    assert.equal(addedCount, 10, '仿真图应能导入 10 张不同图片');
    const current = await get(`/api/datasets/${ds.id}`);
    const ids = current.body.images.filter(img => !img.categoryId).map(img => img.id);
    const ann = await post(`/api/datasets/${ds.id}/annotate`, { imageIds: ids, categoryId });
    assert.equal(ann.response.status, 200, ann.body.error);
    assert.equal(ann.body.changed, 10);
  }

  const withStats = await get(`/api/datasets/${ds.id}`);
  assert.equal(withStats.body.stats.total, 20);
  assert.equal(withStats.body.stats.labeled, 20);
  assert.equal(withStats.body.stats.percent, 100);

  // 3. 训练（numpy/OpenCV 轻量分类 + 手写 ONNX），进度与指标可见
  const started = await post('/api/ai/train', {
    datasetId: ds.id, categoryIds: ['ok', 'ng'], split: 0.2, epochs: 120, modelName: 'E2E 分类器'
  });
  assert.equal(started.response.status, 202, started.body.error);
  const jobId = started.body.job.id;
  let job = started.body.job;
  for (let i = 0; i < 120 && job.status === 'running'; i++) {
    await new Promise(resolve => setTimeout(resolve, 400));
    const r = await get(`/api/ai/train/${jobId}`);
    assert.equal(r.response.status, 200, r.body.error);
    job = r.body;
  }
  assert.equal(job.status, 'completed', job.error || job.message);
  assert.ok(job.metrics.accuracy >= 0.8, `验证准确率过低：${job.metrics.accuracy}`);
  assert.equal(job.confusionMatrix.length, 2);
  assert.equal(job.confusionMatrix[0].length, 2);
  assert.equal(job.classes.length, 2);

  // 4. 模型注册、发布、回滚、导出
  const models = await get('/api/ai/models');
  assert.equal(models.response.status, 200, models.body.error);
  const model = models.body.models.find(m => m.id === job.modelId);
  assert.ok(model, '训练完成后模型应注册到 AI 模型管理');
  assert.equal(model.activeVersion, job.version);
  assert.equal(model.versions[0].metrics.accuracy, job.metrics.accuracy);

  // 再训练一版，验证版本递增与回滚
  const second = await post('/api/ai/train', {
    datasetId: ds.id, categoryIds: ['ok', 'ng'], split: 0.2, epochs: 30, modelId: model.id
  });
  assert.equal(second.response.status, 202, second.body.error);
  let job2 = second.body.job;
  for (let i = 0; i < 80 && job2.status === 'running'; i++) {
    await new Promise(resolve => setTimeout(resolve, 400));
    job2 = (await get(`/api/ai/train/${job2.id}`)).body;
  }
  assert.equal(job2.status, 'completed', job2.error);
  assert.equal(job2.version, job.version + 1);

  const rolled = await post(`/api/ai/models/${model.id}/rollback`, {});
  assert.equal(rolled.response.status, 200, rolled.body.error);
  assert.equal(rolled.body.rolledBackTo, job.version);
  const published = await post(`/api/ai/models/${model.id}/publish`, { version: job2.version });
  assert.equal(published.response.status, 200, published.body.error);
  assert.equal(published.body.model.activeVersion, job2.version);

  const exported = await post(`/api/ai/models/${model.id}/export`, { version: job2.version });
  assert.equal(exported.response.status, 200, exported.body.error);
  assert.match(exported.body.file, /\.onnx$/);
  assert.ok(exported.body.download.includes('/download'));

  // 5. 深度学习分类算子接入检测流程
  const recipe = await post('/api/recipes', {
    id: 'e2e-dl-classify', name: 'E2E 分类算子', minArea: 10, maxArea: 50000,
    targetDiameter: 120, tolerance: 80,
    operators: [{ id: 'dlClassify', model: `registry:${model.id}`, threshold: 0.6, output: 'okng' }]
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);

  const okImage = await simImage('ok');
  const okInspect = await post('/api/inspect', { recipeId: 'e2e-dl-classify', image: okImage });
  assert.equal(okInspect.response.status, 200, okInspect.body.error);
  assert.ok(okInspect.body.dl, '检测记录应包含分类结果');
  assert.equal(okInspect.body.dl.modelId, model.id);
  assert.equal(okInspect.body.dl.version, job2.version);
  assert.equal(typeof okInspect.body.dl.confidence, 'number');
  assert.equal(okInspect.body.dl.display, 'OK');
  assert.equal(okInspect.body.decision, 'OK');

  const ngInspect = await post('/api/inspect', { recipeId: 'e2e-dl-classify', image: await simImage('ng') });
  assert.equal(ngInspect.response.status, 200, ngInspect.body.error);
  assert.equal(ngInspect.body.decision, 'NG');
  assert.equal(ngInspect.body.dl.display, 'NG');
  assert.ok(ngInspect.body.failureReasons.some(r => r.code === 'DL_CLASSIFY_NG'));

  const record = await get(`/api/records/${ngInspect.body.id}`);
  assert.equal(record.response.status, 200, record.body.error);
  assert.equal(record.body.dl.category, 'NG');

  // 6. 历史记录原图导入
  const history = await get('/api/records?limit=1');
  assert.ok(history.body.length > 0);
  const fromHistory = await post(`/api/datasets/${ds.id}/from-records`, { recordIds: [history.body[0].id] });
  assert.equal(fromHistory.response.status, 200, fromHistory.body.error);
  assert.ok(fromHistory.body.added.length + fromHistory.body.skipped.length >= 1);
});

test('数据集与分类算子的错误必须明确返回', async () => {
  const created = await post('/api/datasets', { name: '错误用例集' });
  const ds = created.body;
  const noImages = await post(`/api/datasets/${ds.id}/annotate`, { imageIds: ['x'], categoryId: 'ok' });
  assert.equal(noImages.response.status, 400);
  assert.match(noImages.body.error, /不属于该数据集|请先选择图片/);

  const badImage = await post(`/api/datasets/${ds.id}/images`, { images: [{ name: 'bad.jpg', data: 'not-base64' }] });
  assert.equal(badImage.response.status, 200);
  assert.equal(badImage.body.added.length, 0);
  assert.match(badImage.body.skipped[0].reason, /Base64|图像/);

  const recipe = await post('/api/recipes', {
    id: 'e2e-dl-missing', name: '缺模型分类算子', operators: [{ id: 'dlClassify', threshold: 0.6 }]
  });
  assert.equal(recipe.response.status, 200, recipe.body.error);
  await simImage('ok');
  const inspect = await post('/api/inspect', { recipeId: 'e2e-dl-missing' });
  assert.equal(inspect.response.status, 400);
  assert.match(inspect.body.error, /未选择模型/);

  const unknown = await post('/api/ai/models/nope/publish', { version: 1 });
  assert.equal(unknown.response.status, 404);
  assert.match(unknown.body.error, /不存在/);
});
