// 仿真模块：虚拟相机（合成零件图：OK / NG / 混合场景）+ 虚拟 PLC（记录检测结果输出）
// 依赖 acquire（frame 推送）与 vision（inspectAndStore）；plc 存在时接管结果写入
module.exports = (k) => {
  const { route, state, runPython, db } = k;
  const sim = {
    running: false, timer: null, intervalMs: 1500, scenario: 'random',
    count: 0, startedAt: null, plcWrites: []
  };

  // 虚拟 PLC：检测流水线写线圈/寄存器时记录下来，可查询
  const realPlcWrite = k.plcWriteResult;
  k.plcWriteResult = async (result, record) => {
    sim.plcWrites.unshift({
      time: new Date().toISOString(),
      recordId: record?.id || null,
      frameId: record?.frameId ?? null,
      coil0_ok: result.decision === 'OK',
      coil1_ng: result.decision === 'NG',
      reg2_count: result.parts.length,
      target: state.plc.connected ? 'real' : 'sim'
    });
    sim.plcWrites = sim.plcWrites.slice(0, 50);
    if (state.plc.connected && realPlcWrite) return realPlcWrite(result, record);
  };

  const GEN_SCRIPT = `
import cv2, numpy as np, base64, json, sys, random, os
d = json.load(sys.stdin)
scenario = d['scenario']
if scenario == 'random':
    scenario = random.choice(['ok', 'ok', 'ng'])
im = np.full((480, 640, 3), 232, np.uint8)
import math
def star(cx, cy, R, r):
    pts = []
    for i in range(12):
        ang = i * math.pi / 6 - math.pi / 2
        rr = R if i % 2 == 0 else r
        pts.append([int(cx + rr * math.cos(ang)), int(cy + rr * math.sin(ang))])
    return np.array(pts, np.int32)
im = cv2.GaussianBlur(im, (9, 9), 0)
parts = []
for cx, cy, rad in [(170, 170, 60), (430, 150, 55), (300, 340, 58)]:
    ok_part = (scenario == 'ok') or (scenario == 'mixed' and random.random() < 0.6)
    gray = random.randint(58, 68)
    if ok_part:
        cv2.circle(im, (cx, cy), rad, (gray, gray, gray), -1)
    else:
        cv2.fillPoly(im, [star(cx, cy, rad + 18, int(rad * 0.6))], (gray, gray, gray))
    parts.append(1)
try:
    from PIL import Image, ImageDraw, ImageFont
    font_path = next((p for p in [r'C:\Windows\Fonts\msyh.ttc', r'C:\Windows\Fonts\simhei.ttf',
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'] if os.path.exists(p)), None)
    if font_path:
        pil = Image.fromarray(cv2.cvtColor(im, cv2.COLOR_BGR2RGB))
        ImageDraw.Draw(pil).text((18, 442), '仿真测试图', font=ImageFont.truetype(font_path, 20), fill=(90, 90, 90))
        im = cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)
except Exception:
    pass
print(base64.b64encode(cv2.imencode('.jpg', im, [cv2.IMWRITE_JPEG_QUALITY, 90])[1]).decode())
`;

  async function generateFrame(scenario) {
    const b64 = await runPython(GEN_SCRIPT, JSON.stringify({ scenario }), 20000);
    const frame = k.publishFrame(b64, { source: 'sim', cameraId: null, width: 640, height: 480 });
    return frame.id;
  }

  const summary = () => ({
    running: sim.running, intervalMs: sim.intervalMs, scenario: sim.scenario,
    count: sim.count, startedAt: sim.startedAt, plcWrites: sim.plcWrites.length
  });

  route('post', '/api/sim/shot', async (req, res) => {
    try {
      const id = await generateFrame(String(req.body.scenario || 'random'));
      res.json({ ok: true, frameId: id });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('post', '/api/sim/start', (req, res) => {
    sim.intervalMs = Math.max(400, Number(req.body.intervalMs || sim.intervalMs));
    sim.scenario = ['ok', 'ng', 'mixed', 'random'].includes(req.body.scenario) ? req.body.scenario : 'random';
    if (sim.running) return res.json({ ok: true, ...summary() });
    sim.running = true; sim.count = 0;
    sim.startedAt = new Date().toISOString();
    sim.timer = setInterval(async () => {
      try {
        await generateFrame(sim.scenario);
        sim.count++;
      } catch { /* 下一轮重试 */ }
    }, sim.intervalMs);
    res.json({ ok: true, ...summary() });
  });

  route('post', '/api/sim/stop', (_req, res) => {
    if (sim.timer) clearInterval(sim.timer);
    sim.running = false;
    res.json({ ok: true, ...summary() });
  });

  route('get', '/api/sim/status', (_req, res) => res.json(summary()));

  route('get', '/api/sim/plc', (_req, res) => res.json({ writes: sim.plcWrites }));

  k.onShutdown?.(() => { if (sim.timer) clearInterval(sim.timer); sim.running = false; });
};
