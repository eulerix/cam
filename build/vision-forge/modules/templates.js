// 模板库：模板图上传/列表/读取，配方中以文件名引用模板，避免超长 Base64
const fs = require('node:fs');
const path = require('node:path');

module.exports = (k) => {
  const { route, DATA } = k;
  const DIR = path.join(DATA, 'templates');
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });

  const list = () => fs.readdirSync(DIR).filter(f => /\.(png|jpe?g|bmp)$/.test(f)).map(f => {
    const st = fs.statSync(path.join(DIR, f));
    return { name: f, size: st.size, time: st.mtime.toISOString() };
  });

  route('get', '/api/templates', (_req, res) => res.json({ templates: list() }));

  route('post', '/api/templates', async (req, res) => {
    try {
      const name = String(req.body.name || '').replace(/[\\/:*?"<>|]/g, '_').trim() || `tpl-${Date.now()}.png`;
      if (!/\.(png|jpe?g|bmp)$/.test(name)) throw new Error('仅支持 png/jpg/bmp');
      const data = String(req.body.image || '').replace(/^data:image\/\w+;base64,/, '');
      if (!data) throw new Error('缺少图像数据');
      fs.writeFileSync(path.join(DIR, name), Buffer.from(data, 'base64'));
      res.json({ ok: true, name });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('delete', '/api/templates/:name', async (req, res) => {
    const file = path.join(DIR, path.basename(req.params.name));
    if (fs.existsSync(file)) { fs.unlinkSync(file); res.json({ ok: true }); }
    else res.status(404).json({ error: '模板不存在' });
  });

  // 返回模板文件的 Base64，供模板/形状匹配算子按文件名解析
  k.loadTemplate = (name) => {
    if (!name || /[\\/]/.test(name)) return null;
    const file = path.join(DIR, path.basename(name));
    return fs.existsSync(file) ? fs.readFileSync(file).toString('base64') : null;
  };

  // 注入：配方算子若引用 templateFile，在送入 Python 前替换为实际 Base64
  const prevRun = k.runVision;
  k.runVision = async (image, recipe) => {
    if (recipe.operators?.some(o => o.templateFile && !o.templateImage)) {
      const operators = recipe.operators.map(o =>
        o.templateFile && !o.templateImage ? { ...o, templateImage: k.loadTemplate(o.templateFile) || '' } : o);
      return prevRun(image, { ...recipe, operators });
    }
    return prevRun(image, recipe);
  };
};
