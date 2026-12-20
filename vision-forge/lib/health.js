// 运行环境自检：Python 解释器、视觉依赖包、模型文件、数据目录写入权限。
// 结论同时供 /api/health 与界面顶部告警条使用，避免"能启动但检测全红"。
const fs = require('node:fs');
const path = require('node:path');

const PROBE = `
import json
def probe(name):
    try:
        m = __import__(name)
        return {'ok': True, 'version': str(getattr(m, '__version__', 'unknown'))[:40]}
    except Exception as e:
        return {'ok': False, 'error': str(e)[:160]}
out = {'python': {'ok': True, 'version': __import__('sys').version.split()[0]}}
for name in ['cv2', 'numpy', 'onnxruntime', 'PIL', 'pyzbar', 'ultralytics']:
    out[name] = probe(name)
print(json.dumps(out))
`;

const REQUIRED = ['cv2', 'numpy'];
const RECOMMENDED = ['onnxruntime', 'PIL'];
const OPTIONAL = ['pyzbar', 'ultralytics'];

module.exports = (k, loaded = [], loadErrors = []) => {
  const MODEL_DIR = path.join(k.DATA, 'models');
  let cached = null;
  let cachedAt = 0;

  function dataWritable() {
    const probeFile = path.join(k.DATA, `.health-${process.pid}`);
    try {
      fs.writeFileSync(probeFile, 'ok');
      fs.unlinkSync(probeFile);
      return true;
    } catch {
      return false;
    }
  }

  function modelFiles() {
    try {
      return fs.readdirSync(MODEL_DIR)
        .filter(f => /\.(onnx|pt)$/i.test(f))
        .map(f => ({ name: f, size: fs.statSync(path.join(MODEL_DIR, f)).size }))
        .map(m => ({ ...m, ok: m.size > 1024 }));
    } catch {
      return [];
    }
  }

  async function collect() {
    const result = {
      ok: false,
      checkedAt: new Date().toISOString(),
      python: { ok: false, error: '未探测' },
      packages: {},
      models: modelFiles(),
      data: { dir: k.DATA, writable: dataWritable() },
      modules: { loaded, failed: loadErrors },
      missing: [],
      warnings: []
    };
    try {
      const raw = await k.runPython(PROBE, undefined, 8000);
      const parsed = JSON.parse(raw.trim().split('\n').pop());
      result.python = parsed.python || { ok: true };
      for (const [name, info] of Object.entries(parsed)) {
        if (name !== 'python') result.packages[name] = info;
      }
    } catch (e) {
      result.python = { ok: false, error: e.message };
      result.missing.push(`Python 解释器不可用：${e.message}`);
    }
    for (const name of REQUIRED) {
      if (!result.packages[name]?.ok) result.missing.push(`缺少必需依赖 ${name}，请执行 pip install -r requirements.txt`);
    }
    for (const name of RECOMMENDED) {
      if (!result.packages[name]?.ok) {
        result.warnings.push(name === 'onnxruntime'
          ? '缺少 onnxruntime：AI ONNX 推理不可用（pip install -r requirements.txt）'
          : '缺少 Pillow：标注图中的中文判定文字不会绘制');
      }
    }
    for (const name of OPTIONAL) {
      if (!result.packages[name]?.ok) result.warnings.push(`缺少可选组件 ${name}，相关算子会返回明确错误`);
    }
    if (!result.models.some(m => m.ok)) result.missing.push('data/models 下没有可用模型文件（.onnx/.pt）');
    if (!result.data.writable) result.missing.push(`数据目录不可写：${k.DATA}`);
    for (const item of loadErrors) result.missing.push(`模块加载失败：${item.name}：${item.message}`);
    result.ok = result.missing.length === 0;
    return result;
  }

  k.health = async (force = false) => {
    if (!force && cached && Date.now() - cachedAt < 30000) return cached;
    cached = await collect();
    cachedAt = Date.now();
    return cached;
  };

  k.route('get', '/api/health', async (req, res) => {
    try {
      const result = await k.health(req.query.refresh === '1');
      res.status(result.ok ? 200 : 503).json(result);
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });
};
