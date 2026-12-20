// 分类训练：调用 scripts/train_classifier.py，实时回报进度，完成后写入模型注册表。
// 训练只使用本地数据集与 numpy/OpenCV，不联网下载模型或权重。
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

module.exports = (k) => {
  const { route, DATA, crypto } = k;
  const JOB_DIR = path.join(DATA, 'train-jobs');
  if (!fs.existsSync(JOB_DIR)) fs.mkdirSync(JOB_DIR, { recursive: true });
  const jobs = new Map();
  let running = null;

  const clamp = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };
  const publicJob = job => ({
    id: job.id, status: job.status, progress: job.progress, epoch: job.epoch, epochs: job.epochs,
    loss: job.loss, trainAccuracy: job.trainAccuracy, valAccuracy: job.valAccuracy,
    elapsedMs: job.elapsedMs, message: job.message, error: job.error,
    datasetId: job.datasetId, datasetName: job.datasetName,
    modelId: job.modelId, modelName: job.modelName, version: job.version,
    metrics: job.metrics || null, confusionMatrix: job.confusionMatrix || null,
    classes: job.classes || [], classMetrics: job.classMetrics || [],
    trainSamples: job.trainSamples ?? null, valSamples: job.valSamples ?? null,
    samples: job.samples ?? null, startedAt: job.startedAt, finishedAt: job.finishedAt,
    result: job.result || null
  });
  const addJob = job => {
    jobs.set(job.id, job);
    const done = [...jobs.values()].filter(j => j.status !== 'running').sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
    while (jobs.size > 30 && done.length) { jobs.delete(done.shift().id); }
  };

  route('post', '/api/ai/train', (req, res) => {
    try {
      if (!k.datasets) throw new Error('数据集模块未加载，无法训练');
      if (running && running.status === 'running') throw new Error(`已有训练任务在运行（${running.id}），请等待完成或先取消`);
      const ds = k.datasets.read(req.body?.datasetId);
      const categoryIds = Array.isArray(req.body?.categoryIds) ? req.body.categoryIds.map(String) : [];
      const preparedManifest = k.datasets.manifest(ds, categoryIds);
      if (preparedManifest.classes.length < 2) throw new Error('训练至少需要 2 个类别');
      const split = clamp(req.body?.split, 0.05, 0.5, 0.2);
      const epochs = Math.round(clamp(req.body?.epochs, 10, 500, 120));
      const inputSize = Math.round(clamp(req.body?.inputSize, 16, 128, 48));
      const lr = clamp(req.body?.lr, 0.001, 0.5, 0.03);
      const prepared = k.aiRegistry.prepareClassifier({
        modelId: req.body?.modelId || null,
        modelName: req.body?.modelName,
        datasetName: ds.name
      });

      const job = {
        id: crypto.randomUUID(), status: 'running', progress: 0, epoch: 0, epochs,
        loss: null, trainAccuracy: null, valAccuracy: null, elapsedMs: 0,
        message: '正在准备训练…', error: null, datasetId: ds.id, datasetName: ds.name,
        modelId: prepared.modelId, modelName: prepared.modelName, version: prepared.version,
        startedAt: new Date().toISOString(), finishedAt: null,
        samples: preparedManifest.samples.length, classes: preparedManifest.classes,
        classMetrics: [], metrics: null, confusionMatrix: null
      };
      addJob(job);
      running = job;

      const manifestPath = path.join(JOB_DIR, `${job.id}.json`);
      fs.writeFileSync(manifestPath, JSON.stringify({
        classes: preparedManifest.classes,
        samples: preparedManifest.samples,
        inputSize, epochs, lr, split, output: prepared.onnxPath, meta: prepared.metaPath
      }), 'utf8');

      const python = process.env.VF_PYTHON || 'python';
      const script = path.join(k.ROOT, 'scripts', 'train_classifier.py');
      if (!fs.existsSync(script)) throw new Error(`训练脚本不存在：${script}`);
      const child = spawn(python, ['-u', script, manifestPath], { windowsHide: true });
      job.child = child;
      let buffer = '';
      let stderr = '';
      let resultRaw = null;
      let committed = false;

      const handleLine = line => {
        const text = String(line || '').trim();
        if (!text) return;
        let event;
        try { event = JSON.parse(text); } catch { return; }
        if (event.type === 'stage') {
          job.message = event.message || job.message;
          if (event.trainSamples != null) job.trainSamples = event.trainSamples;
          if (event.valSamples != null) job.valSamples = event.valSamples;
        } else if (event.type === 'progress') {
          job.progress = Math.max(job.progress || 0, Number(event.percent) || 0);
          job.epoch = event.epoch || job.epoch;
          if (event.loss != null) job.loss = event.loss;
          if (event.trainAccuracy != null) job.trainAccuracy = event.trainAccuracy;
          if (event.valAccuracy != null) job.valAccuracy = event.valAccuracy;
          if (event.elapsedMs != null) job.elapsedMs = event.elapsedMs;
          job.message = event.message || `训练中 ${job.epoch}/${job.epochs}`;
        } else if (event.type === 'error') {
          job.error = event.message || '训练失败';
        } else if (event.type === 'result') {
          resultRaw = event;
        }
      };

      child.stdout.on('data', chunk => {
        buffer += chunk.toString();
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          handleLine(line);
        }
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
      child.on('error', e => {
        job.status = 'failed'; job.error = `无法启动 Python 训练进程：${e.message}`; job.finishedAt = new Date().toISOString();
        running = null;
      });
      child.on('close', code => {
        if (buffer.trim()) handleLine(buffer);
        job.child = null;
        if (job.status !== 'running') return;
        if (resultRaw && code === 0) {
          try {
            const meta = JSON.parse(fs.readFileSync(resultRaw.meta, 'utf8'));
            if (!fs.existsSync(resultRaw.output)) throw new Error('训练完成但未生成 ONNX 文件');
            const committedModel = k.aiRegistry.commitClassifier(prepared, {
              ...meta, datasetId: ds.id, datasetName: ds.name
            });
            job.status = 'completed';
            job.progress = 100;
            job.metrics = meta.metrics;
            job.confusionMatrix = meta.confusionMatrix;
            job.classMetrics = meta.classMetrics || [];
            job.classes = meta.classes || job.classes;
            job.trainSamples = meta.trainSamples;
            job.valSamples = meta.valSamples;
            job.samples = meta.samples;
            job.durationMs = meta.durationMs;
            job.message = `训练完成：${committedModel.version.version ? 'v' + committedModel.version.version + ' · ' : ''}验证准确率 ${Math.round((meta.metrics?.accuracy || 0) * 1000) / 10}%`;
            job.result = { modelId: committedModel.model.id, version: committedModel.version.version, file: committedModel.version.file };
            committed = true;
          } catch (e) {
            job.status = 'failed';
            job.error = `模型注册失败：${e.message}`;
          }
        } else if (!committed) {
          const detail = job.error || (code !== 0 ? `训练进程退出（${code}）` : '训练进程未返回结果');
          job.status = job.status === 'cancelled' ? 'cancelled' : 'failed';
          job.error = job.error || [detail, stderr.trim().split('\n').pop()].filter(Boolean).join('：');
        }
        job.finishedAt = new Date().toISOString();
        if (running === job) running = null;
        try { fs.unlinkSync(manifestPath); } catch { /* manifest 清理失败不影响结果 */ }
      });

      res.status(202).json({ job: publicJob(job) });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('get', '/api/ai/train', (_req, res) => {
    res.json({ jobs: [...jobs.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).map(publicJob), running: running ? running.id : null });
  });

  route('get', '/api/ai/train/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: `训练任务不存在：${req.params.id}` });
    res.json(publicJob(job));
  });

  route('post', '/api/ai/train/:id/cancel', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: `训练任务不存在：${req.params.id}` });
    if (job.status !== 'running') return res.json({ ok: true, job: publicJob(job) });
    job.status = 'cancelled';
    job.message = '已取消训练';
    job.finishedAt = new Date().toISOString();
    try { job.child?.kill(); } catch { /* 进程已退出 */ }
    if (running === job) running = null;
    res.json({ ok: true, job: publicJob(job) });
  });

  k.onShutdown?.(() => {
    for (const job of jobs.values()) {
      if (job.status === 'running') { try { job.child?.kill(); } catch { /* ignore */ } }
    }
  });
};
