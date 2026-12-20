// 图像采集：相机扫描/连接、真实抓帧、当前帧、上传与预览。
// 所有帧统一经 publishFrame 分配 id/hash/source；采集失败绝不复用旧帧。
module.exports = (k) => {
  const { route, state, runPython, fs, path, DATA, normalizeImage, publishFrame, frameSummary, recordListItem } = k;
  const IMAGE_DIR = path.join(DATA, 'images');
  if (!fs.existsSync(IMAGE_DIR)) fs.mkdirSync(IMAGE_DIR, { recursive: true });
  const MOCK_CAMERA = process.env.VF_ENABLE_MOCK_CAMERA === '1';
  let captureLock = Promise.resolve();
  let captureEpoch = 0;
  let cameraStreaming = false;
  let captureLockPaused = false;
  const streamClients = new Set();
  let streamLoopRunning = false;
  let lastCameraScan = { time: null, devices: [], unavailable: [] };
  const cameraStatus = new Map();
  const PYTHON = process.env.VF_PYTHON || 'python';
  const MOCK_FOCUS_DEFAULT = 128;
  // 调焦值持久化：优先写回相机配置，同时按设备号记录，重连/重启后自动恢复。
  const focusRecord = deviceId => (deviceId == null ? null : (k.db.cameraFocus?.[String(deviceId)] || null));
  const savedFocus = deviceId => {
    const source = k.db.cameraSources.find(c => String(c.deviceId) === String(deviceId));
    if (source && Number.isFinite(Number(source.focus))) return Number(source.focus);
    const record = focusRecord(deviceId);
    return record && Number.isFinite(Number(record.value)) ? Number(record.value) : null;
  };
  const finiteOrNull = value => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))
    ? null : Number(value));
  const saveFocus = (deviceId, value) => {
    const numeric = Number(value);
    if (deviceId == null || !Number.isFinite(numeric)) return;
    if (!k.db.cameraFocus || typeof k.db.cameraFocus !== 'object') k.db.cameraFocus = {};
    k.db.cameraFocus[String(deviceId)] = { value: numeric, updatedAt: new Date().toISOString() };
    const source = k.db.cameraSources.find(c => String(c.deviceId) === String(deviceId));
    if (source) source.focus = numeric;
    k.persist();
  };
  if (!Array.isArray(k.db.cameraSources) || !k.db.cameraSources.length) {
    k.db.cameraSources = [{ id: 'cam-1', name: '相机 1', deviceId: '1', backend: 'DSHOW' }];
  }
  k.db.cameraSources.forEach(c => { if (c.deviceId == null) c.deviceId = String(c.id).replace(/^cam-/, ''); });
  const cameraSources = () => k.db.cameraSources.map(c => {
    const connected = Boolean(state.camera && String(state.camera.id) === String(c.deviceId));
    const status = connected ? 'connected' : (cameraStatus.get(String(c.deviceId)) || 'idle');
    return { ...c, connected, status, statusText: connected ? '已连接' : (status === 'error' ? '连接异常' : '未连接'), lastError: cameraStatus.get(`${c.deviceId}:error`) || null };
  });

  // 常驻相机进程：连接期间复用同一个 VideoCapture，避免反复 open/release 导致 MSMF 读帧失败。
  const CAMERA_WORKER_SCRIPT = `
import cv2, base64, json, sys, os, time, math
cap = None
cap_key = None
focus_caps = {}

def backend_code(name):
    return cv2.CAP_DSHOW if name == 'DSHOW' else (cv2.CAP_MSMF if name == 'MSMF' else cv2.CAP_ANY)

def open_camera(cid, backend_name):
    global cap, cap_key
    close_camera()
    c = cv2.VideoCapture()
    try:
        c.set(cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 4000)
        c.set(cv2.CAP_PROP_READ_TIMEOUT_MSEC, 4000)
        c.set(cv2.CAP_PROP_BUFFERSIZE, 1)
    except Exception:
        pass
    opened = bool(c.open(cid, backend_code(backend_name)))
    if opened:
        try: c.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        except Exception: pass
    cap = c if opened else None
    cap_key = (cid, backend_name) if opened else None
    if opened:
        focus_caps.pop((cid, backend_name), None)
    return opened

def close_camera():
    global cap, cap_key
    if cap is not None:
        try: cap.release()
        except Exception: pass
    cap = None
    cap_key = None

def apply_settings(req):
    global cap
    requested = {}
    actual = {}
    if cap is None:
        return requested, actual
    prop_map = {'width': cv2.CAP_PROP_FRAME_WIDTH, 'height': cv2.CAP_PROP_FRAME_HEIGHT,
                'exposure': cv2.CAP_PROP_EXPOSURE, 'gain': cv2.CAP_PROP_GAIN,
                'autofocus': cv2.CAP_PROP_AUTOFOCUS, 'focus': cv2.CAP_PROP_FOCUS,
                'fps': cv2.CAP_PROP_FPS}
    for key, prop in prop_map.items():
        if req.get(key) is None or req.get(key) == '':
            continue
        try:
            value = float(req[key])
            requested[key] = value
            if key in ('width', 'height') and value > 0:
                cap.set(prop, value)
            elif key in ('exposure', 'gain', 'fps', 'focus', 'autofocus') and value >= 0:
                cap.set(prop, value)
            actual[key] = round(float(cap.get(prop)), 4)
        except Exception as e:
            actual[key] = 'ERROR: ' + str(e)[:120]
    return requested, actual

def focus_unsupported(reason, value=None):
    return {'supported': False, 'value': value, 'min': None, 'max': None, 'step': None, 'reason': reason}

# 软件调焦能力检测：读取当前值后做一次小幅探测写入回读，确认设备是否真的接受调焦。
# 结果按 (device, backend) 缓存，避免每次 GET 都拨动镜头。
def focus_status():
    global cap
    if cap is None:
        return focus_unsupported('相机未打开，无法读取调焦状态')
    key = cap_key
    try:
        cur = float(cap.get(cv2.CAP_PROP_FOCUS))
    except Exception as e:
        reason = '读取调焦属性失败：' + str(e)[:120]
        focus_caps[key] = {'supported': False, 'reason': reason}
        return focus_unsupported(reason)
    if not math.isfinite(cur) or cur < 0:
        return focus_unsupported('相机未报告可用的调焦属性（CAP_PROP_FOCUS），可能为定焦镜头或需要厂商 SDK')
    caps = focus_caps.get(key)
    if caps is None:
        caps = {'supported': False, 'reason': '设备未响应软件调焦探测'}
        probe = cur + 5.0 if cur + 5.0 <= 255 else max(0.0, cur - 5.0)
        try:
            cap.set(cv2.CAP_PROP_FOCUS, probe)
            time.sleep(0.08)
            back = float(cap.get(cv2.CAP_PROP_FOCUS))
            if abs(back - probe) <= 0.51 and abs(back - cur) > 0.01:
                caps = {'supported': True, 'reason': ''}
            else:
                caps = {'supported': False, 'reason': '相机不接受软件调焦设置（可能为定焦镜头、自动对焦锁定或需要厂商 SDK）'}
        except Exception as e:
            caps = {'supported': False, 'reason': '写入调焦属性失败：' + str(e)[:120]}
        finally:
            try: cap.set(cv2.CAP_PROP_FOCUS, cur)
            except Exception: pass
        focus_caps[key] = caps
    if caps['supported']:
        try: cur = float(cap.get(cv2.CAP_PROP_FOCUS))
        except Exception: pass
        max_v = max(255.0, cur if math.isfinite(cur) else 255.0)
        return {'supported': True, 'value': round(cur, 4), 'min': 0.0, 'max': max_v, 'step': 1.0, 'reason': ''}
    return focus_unsupported(caps['reason'], round(cur, 4))

def set_focus(value):
    global cap
    status = focus_status()
    if not status['supported']:
        return status
    try:
        target = float(value)
    except Exception:
        return dict(status, ok=False, reason='调焦值必须是数字')
    if not math.isfinite(target):
        return dict(status, ok=False, reason='调焦值无效')
    if target < status['min'] - 1e-9 or target > status['max'] + 1e-9:
        return dict(status, ok=False, reason='调焦值 %s 超出设备范围 %s~%s' % (target, status['min'], status['max']))
    try:
        cap.set(cv2.CAP_PROP_FOCUS, target)
        time.sleep(0.08)
        actual = float(cap.get(cv2.CAP_PROP_FOCUS))
    except Exception as e:
        return dict(status, ok=False, reason='设置调焦失败：' + str(e)[:120])
    applied = abs(actual - target) <= 0.51
    return dict(status, value=round(actual, 4), ok=applied,
                reason='' if applied else '设备未接受调焦值 %s（实际读回 %s）' % (target, actual))

def read_once(warmup=1):
    global cap
    ok = False
    frame = None
    if cap is None:
        return False, None
    for _ in range(max(1, int(warmup))):
        ok, frame = cap.read()
        if ok and frame is not None:
            break
        time.sleep(0.08)
    return bool(ok and frame is not None), frame

def info(opened, ok=False, frame=None, error='', settings=None):
    global cap
    width = int(frame.shape[1]) if ok and frame is not None else (int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0) if cap is not None else 0)
    height = int(frame.shape[0]) if ok and frame is not None else (int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0) if cap is not None else 0)
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0) if cap is not None else 0
    backend = cap.getBackendName() if cap is not None else ''
    image = ''
    if ok and frame is not None:
        encoded_ok, encoded = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, int(req.get('quality', 82))])
        if encoded_ok:
            image = base64.b64encode(encoded).decode('ascii')
    return {'opened': bool(opened), 'read': bool(ok and image), 'width': width, 'height': height,
            'fps': round(fps, 2), 'backend': backend, 'error': error, 'image': image,
            'settings': settings or {}}

for line in sys.stdin:
    req = json.loads(line)
    cmd = req.get('cmd')
    cid = int(req.get('id', 0))
    backend_name = req.get('backend') or ('DSHOW' if os.name == 'nt' else 'AUTO')
    try:
        if cmd == 'close':
            close_camera()
            result = {'opened': False, 'read': False, 'image': ''}
        elif cmd == 'open':
            opened = open_camera(cid, backend_name)
            requested, actual = apply_settings(req) if opened else ({}, {})
            ok, frame = read_once(int(req.get('warmup', 5))) if opened else (False, None)
            result = info(opened, ok, frame, '' if ok else 'open succeeded but first read failed', {'requested': requested, 'actual': actual})
        elif cmd == 'settings':
            requested, actual = apply_settings(req) if cap is not None else ({}, {})
            ok, frame = read_once(2) if cap is not None else (False, None)
            result = info(cap is not None, ok, frame, '' if ok else 'read failed', {'requested': requested, 'actual': actual})
        elif cmd == 'focus':
            if cap is None:
                try: open_camera(cid, backend_name)
                except Exception: pass
            if cap is None:
                result = focus_unsupported('相机未打开且无法重新打开，无法检测或设置调焦')
            elif req.get('value') is None or req.get('value') == '':
                result = focus_status()
            else:
                result = set_focus(req.get('value'))
        elif cmd == 'capture':
            if cap is None or cap_key != (cid, backend_name):
                opened = open_camera(cid, backend_name)
                if not opened:
                    result = info(False, error='open failed')
                    print(json.dumps({'id': req.get('requestId'), 'result': result}), flush=True)
                    continue
            ok, frame = read_once(2)
            if not ok:
                # 设备掉线/驱动异常时重开，最多两轮；每轮都必须重新读到真实帧。
                for attempt in range(2):
                    opened = open_camera(cid, backend_name)
                    if not opened:
                        break
                    ok, frame = read_once(5)
                    if ok:
                        break
            result = info(cap is not None, ok, frame, '' if ok else 'read failed after retries')
        else:
            raise ValueError('unknown camera command: ' + str(cmd))
        print(json.dumps({'id': req.get('requestId'), 'result': result}), flush=True)
    except Exception as e:
        print(json.dumps({'id': req.get('requestId'), 'error': str(e)}), flush=True)
`;

  let cameraProc = null;
  let cameraBuffer = '';
  let cameraReqId = 0;
  const cameraPending = new Map();
  let cameraWorkerError = '';

  // 退出时释放相机句柄与预览连接，避免留下僵尸 Python 进程。
  k.onShutdown?.(() => {
    try { for (const res of streamClients) { try { res.end(); } catch { /* ignore */ } } } catch { /* ignore */ }
    streamClients.clear();
    try { cameraProc?.kill(); } catch { /* ignore */ }
  });

  function failCameraWorker(error) {
    for (const task of cameraPending.values()) {
      clearTimeout(task.timer);
      task.reject(error);
    }
    cameraPending.clear();
    cameraProc = null;
  }

  function ensureCameraWorker() {
    if (cameraProc && cameraProc.exitCode == null) return cameraProc;
    const { spawn } = require('node:child_process');
    cameraWorkerError = '';
    const proc = spawn(PYTHON, ['-u', '-c', CAMERA_WORKER_SCRIPT], { windowsHide: true });
    cameraProc = proc;
    cameraBuffer = '';
    proc.stderr.on('data', d => { cameraWorkerError = (cameraWorkerError + d.toString()).slice(-8000); });
    proc.stdout.on('data', chunk => {
      cameraBuffer += chunk.toString();
      let nl;
      while ((nl = cameraBuffer.indexOf('\n')) >= 0) {
        const line = cameraBuffer.slice(0, nl).trim();
        cameraBuffer = cameraBuffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const task = cameraPending.get(msg.id);
        if (!task) continue;
        cameraPending.delete(msg.id);
        clearTimeout(task.timer);
        msg.error ? task.reject(new Error(msg.error)) : task.resolve(msg.result);
      }
    });
    proc.on('error', e => failCameraWorker(e));
    proc.on('exit', code => failCameraWorker(new Error(`相机进程退出（${code}）${cameraWorkerError.trim() ? '：' + cameraWorkerError.trim().slice(-500) : ''}`)));
    return proc;
  }

  function cameraRequest(payload, timeoutMs = 25000) {
    const proc = ensureCameraWorker();
    const id = ++cameraReqId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cameraPending.delete(id);
        try { proc.kill(); } catch { /* ignore */ }
        cameraProc = null;
        reject(new Error(`相机操作超时（${timeoutMs}ms），已重启采集进程；本次未使用旧帧`));
      }, timeoutMs);
      cameraPending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ ...payload, requestId: id }) + '\n');
    });
  }

  process.once('exit', () => { try { cameraProc?.kill(); } catch { /* ignore */ } });

  const SCAN_SCRIPT = `
import cv2, json, sys, os
max_index = int(sys.argv[1]) if len(sys.argv) > 1 else 5
backend = cv2.CAP_DSHOW if os.name == 'nt' else cv2.CAP_ANY
devices = []
unavailable = []
for cid in range(max_index + 1):
    c = cv2.VideoCapture()
    try:
        c.set(cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 1500)
        c.set(cv2.CAP_PROP_READ_TIMEOUT_MSEC, 1500)
    except Exception:
        pass
    opened = False
    try:
        opened = bool(c.open(cid, backend))
        if not opened:
            continue
        ok = False
        frame = None
        for _ in range(2):
            ok, frame = c.read()
            if ok and frame is not None:
                break
        info = {'id': str(cid), 'name': f'相机 {cid}', 'opened': True, 'read': bool(ok),
                'width': int(c.get(cv2.CAP_PROP_FRAME_WIDTH) or 0),
                'height': int(c.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0),
                'backend': c.getBackendName()}
        if ok:
            devices.append(info)
        else:
            info['reason'] = '设备能打开但读取不到画面，可能被占用、驱动异常或需要厂商 SDK'
            unavailable.append(info)
    except Exception as e:
        unavailable.append({'id': str(cid), 'opened': opened, 'read': False, 'reason': str(e)})
    finally:
        c.release()
print(json.dumps({'devices': devices, 'unavailable': unavailable}))
`;

  const MOCK_SCRIPT = `
import cv2, numpy as np, base64, json, time
f = np.full((480, 640, 3), 225, np.uint8)
t = time.time()
x = int(80 + 120 * (0.5 + 0.5 * np.sin(t)))
cv2.circle(f, (x + 180, 240), 70, (60, 60, 60), -1)
cv2.putText(f, 'CAMERA MOCK - NOT REAL', (30, 45), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (30, 30, 180), 2)
cv2.putText(f, str(round(t, 3)), (30, 460), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (60, 60, 60), 1)
print(base64.b64encode(cv2.imencode('.jpg', f)[1]).decode())
`;

  function cameraError(info, id) {
    if (!info.opened) return new Error(`无法打开相机 #${id}。请检查 USB/网线、驱动、相机是否被其他软件占用；GigE/USB3 Vision 工业相机可能还需厂商 SDK。本次未使用旧帧。`);
    return new Error(`相机 #${id} 已打开但读取不到画面（${info.backend || '未知后端'}）。请关闭占用相机的软件、检查隐私权限或驱动后重试；本次未使用旧帧。`);
  }

  async function captureCamera(options = {}) {
    const camera = state.camera;
    const id = options.id ?? camera?.id ?? 0;
    if (String(id) === 'mock') {
      if (!MOCK_CAMERA) throw new Error('虚拟相机未启用（仅自动化测试环境可用）');
      const image = await runPython(MOCK_SCRIPT, undefined, 15000);
      return { image, width: 640, height: 480, backend: 'mock', mock: true, cameraId: 'mock' };
    }
    if (options.requireConnected && !camera && !options.open) throw new Error('尚未连接相机。请先扫描并连接相机，或上传图片后使用“检测当前图”。');
    const backend = options.backend || camera?.backendPreference || 'DSHOW';
    let info;
    try {
      const cmd = options.settings ? 'settings' : (options.open ? 'open' : 'capture');
      info = await cameraRequest({ cmd, id: Number(id), backend, warmup: options.warmup ?? 3,
        width: options.width, height: options.height, exposure: options.exposure, gain: options.gain,
        focus: options.focus, autofocus: options.autofocus, fps: options.fps, quality: options.quality }, options.timeoutMs || 30000);
    } catch (e) {
      throw new Error(`相机 #${id} 采集异常：${e.message}。本次未使用旧帧。`);
    }
    if (!info.read || !info.image) throw cameraError(info, id);
    return { ...info, cameraId: String(id) };
  }

  async function releaseCamera() {
    stopAllStreams();
    if (!cameraProc || cameraProc.exitCode != null) return;
    try { await cameraRequest({ cmd: 'close' }, 5000); } catch { /* 超时会杀掉异常采集进程 */ }
  }

  // 串行化相机操作，避免预览与手动拍照同时抢同一设备。
  function serializedCapture(options) {
    const run = async () => {
      const epoch = captureEpoch;
      if (options.open && String(options.id) === 'mock') await releaseCamera();
      const info = await captureCamera(options);
      if (options.requireConnected && epoch !== captureEpoch) throw new Error('相机已断开或重新连接，本次迟到帧已丢弃');
      const norm = options.publish === false ? null : normalizeImage(info.image);
      if (options.publish === false) return { ...info, cameraId: info.cameraId };
      const frame = publishFrame(norm.base64, {
        source: info.mock ? 'camera-mock' : 'camera',
        cameraId: info.cameraId,
        width: info.width, height: info.height,
        capturedAt: new Date().toISOString()
      });
      if (state.camera) {
        state.camera.width = info.width || state.camera.width;
        state.camera.height = info.height || state.camera.height;
        state.camera.backend = info.backend;
        if (info.settings && Object.keys(info.settings.actual || {}).length) state.camera.settings = info.settings;
        state.camera.lastFrameAt = frame.time;
        state.camera.lastError = null;
      }
      return { ...info, image: frame.image, frame };
    };
    const next = captureLock.then(run, run);
    captureLock = next.catch(() => {});
    return next;
  }

  k.captureCameraFrame = serializedCapture;
  k.setCameraPreviewPaused = paused => { captureLockPaused = Boolean(paused); };
  k.publishFrame = publishFrame;

  // 自动运行取帧：连接相机时必须拍新帧；未连接时只接受运行开始后新发布的帧。
  k.nextAutoFrame = async ({ afterFrameId, allowCurrent = false } = {}) => {
    if (state.camera) {
      const captured = await serializedCapture({ requireConnected: true });
      return { frame: captured.frame, isNew: true, captured: true };
    }
    if (state.frame.image && (allowCurrent || state.frame.id > Number(afterFrameId || 0))) {
      return { frame: state.frame, isNew: true, initial: Boolean(allowCurrent && state.frame.id === Number(afterFrameId || 0)), captured: false };
    }
    return { frame: state.frame, isNew: false, captured: false, waiting: true };
  };

  k.archiveImage = (base64, id) => {
    try {
      const file = `${id}.jpg`;
      fs.writeFileSync(path.join(IMAGE_DIR, file), Buffer.from(base64, 'base64'));
      return file;
    } catch (e) {
      console.error(`[archive] 图像保存失败 ${id}: ${e.message}`);
      return null;
    }
  };
  k.archiveRawImage = (base64, id, ext = '.jpg') => {
    try {
      const safeExt = ['.jpg', '.png', '.bmp', '.gif', '.webp'].includes(ext) ? ext : '.jpg';
      const file = `${id}-raw${safeExt}`;
      fs.writeFileSync(path.join(IMAGE_DIR, file), Buffer.from(base64, 'base64'));
      return file;
    } catch (e) {
      console.error(`[archive] 原图保存失败 ${id}: ${e.message}`);
      return null;
    }
  };

  route('get', '/api/state', (req, res) => {
    const afterFrame = Number(req.query.afterFrame || 0);
    const sameFrame = state.frame.image && state.frame.id === afterFrame;
    res.json({
      recipes: k.db.recipes,
      recent: k.db.records.slice(0, 40).map(recordListItem),
      camera: state.camera && {
        connected: true, id: state.camera.id, width: state.camera.width, height: state.camera.height,
        backend: state.camera.backend, lastFrameAt: state.camera.lastFrameAt, lastError: state.camera.lastError,
        previewFps: state.camera.previewFps || null, settings: state.camera.settings || null,
        focus: state.camera.focus || null
      },
      cameraScan: lastCameraScan,
      cameraSources: cameraSources(),
      plc: { connected: state.plc.connected, host: state.plc.host, port: state.plc.port, unitId: state.plc.unitId },
      last: state.lastResult && recordListItem(state.lastResult),
      frame: state.frame.image
        ? (sameFrame ? { ...frameSummary(state.frame), unchanged: true } : state.frame)
        : null,
      flowRuntime: { enabled: Boolean(k.RED), currentFlowId: state.visionFlowId }
    });
  });

  route('get', '/api/cameras', async (_req, res) => {
    try {
      const raw = await runPython(SCAN_SCRIPT, undefined, 45000);
      const parsed = JSON.parse(raw.trim().split(/\r?\n/).pop());
      lastCameraScan = { time: new Date().toISOString(), ...parsed };
      res.json({ ...parsed, mockEnabled: MOCK_CAMERA, note: parsed.unavailable.length ? '部分设备可打开但无法取图，已列入 unavailable' : undefined });
    } catch (e) {
      res.status(503).json({ error: `相机扫描失败：${e.message}`, devices: [], unavailable: [], mockEnabled: MOCK_CAMERA });
    }
  });

  route('post', '/api/camera/connect', async (req, res) => {
    const source = k.db.cameraSources.find(c => String(c.id) === String(req.body.sourceId));
    const id = String(req.body.id ?? source?.deviceId ?? 0);
    const epoch = ++captureEpoch;
    captureLockPaused = true;
    const persistedFocus = savedFocus(id);
    const requestedFocus = req.body.focus !== undefined && req.body.focus !== '' && Number.isFinite(Number(req.body.focus))
      ? Number(req.body.focus) : persistedFocus;
    try {
      const info = await serializedCapture({ id, backend: req.body.backend, warmup: req.body.warmup ?? 5, open: true, requireConnected: true,
        focus: requestedFocus ?? undefined, autofocus: req.body.autofocus ?? source?.autofocus });
      captureLockPaused = false;
      state.camera = {
        id, width: info.width, height: info.height, backend: info.backend,
        backendPreference: req.body.backend || 'DSHOW',
        connectedAt: new Date().toISOString(), lastFrameAt: null, lastError: null, epoch,
        focus: null
      };
      if (String(id) === 'mock') {
        state.camera.focus = { supported: true, value: requestedFocus ?? savedFocus('mock') ?? MOCK_FOCUS_DEFAULT,
          min: 0, max: 255, step: 1, simulated: true };
      } else {
        const actualFocus = finiteOrNull(info.settings?.actual?.focus);
        if (actualFocus !== null) state.camera.focus = { supported: true, value: actualFocus, min: 0, max: 255, step: 1 };
      }
      if (req.body.focus !== undefined && req.body.focus !== '' && Number.isFinite(Number(req.body.focus))) {
        saveFocus(id, Number(req.body.focus));
      }
      const frame = info.frame;
      state.camera.lastFrameAt = frame.time;
      cameraStatus.set(id, 'connected');
      cameraStatus.delete(`${id}:error`);
      if (source) {
        source.deviceId = id;
        source.backend = state.camera.backendPreference;
        if (req.body.width) source.width = Number(req.body.width);
        if (req.body.height) source.height = Number(req.body.height);
        if (req.body.focus !== undefined && req.body.focus !== '') source.focus = Number(req.body.focus);
        source.autofocus = req.body.autofocus === true;
        k.persist();
      }
      res.json({ ok: true, camera: state.camera, frame: { ...frame, image: frame.image }, mock: Boolean(info.mock) });
    } catch (e) {
      captureLockPaused = false;
      cameraStatus.set(id, 'error');
      cameraStatus.set(`${id}:error`, e.message);
      if (epoch === captureEpoch) {
        state.camera = null;
        await releaseCamera();
      }
      res.status(400).json({ error: e.message });
    }
  });

  // 连续预览：一次采集、多标签订阅；二进制 JPEG 广播，不写检测帧号、不落盘。
  const streamBoundary = 'vfframe';
  async function runStreamLoop() {
    if (streamLoopRunning) return;
    streamLoopRunning = true;
    let failures = 0;
    const started = Date.now();
    let frames = 0;
    try {
      while (streamClients.size && state.camera) {
        if (captureLockPaused) { await new Promise(r => setTimeout(r, 120)); continue; }
        try {
          const info = await serializedCapture({ requireConnected: true, publish: false, warmup: 1, quality: 72, timeoutMs: 15000 });
          if (info.image && streamClients.size) {
            const buf = Buffer.from(info.image, 'base64');
            const head = Buffer.from(`Content-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
            const tail = Buffer.from(`\r\n--${streamBoundary}\r\n`);
            const chunk = Buffer.concat([head, buf, tail]);
            for (const res of streamClients) {
              if (!res.writableEnded && !res.destroyed && res.writableLength < 4 * 1024 * 1024) res.write(chunk);
            }
            frames++;
            failures = 0;
            if (frames % 30 === 0) state.camera.previewFps = +(frames / Math.max(0.1, (Date.now() - started) / 1000)).toFixed(1);
          }
        } catch (e) {
          failures++;
          if (state.camera) state.camera.lastError = e.message;
          if (failures >= 3) {
            for (const res of streamClients) { try { res.end(); } catch { /* ignore */ } }
            streamClients.clear();
            break;
          }
        }
        await new Promise(r => setTimeout(r, 55));
      }
    } finally {
      streamLoopRunning = false;
      cameraStreaming = false;
    }
  }

  function stopAllStreams() {
    for (const res of streamClients) { try { res.end(); } catch { /* ignore */ } }
    streamClients.clear();
  }

  route('get', '/api/camera/stream', (req, res) => {
    if (!state.camera) return res.status(409).json({ error: '相机未连接', code: 'CAMERA_NOT_CONNECTED' });
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${streamBoundary}`,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Pragma': 'no-cache', 'Connection': 'close'
    });
    res.write(`--${streamBoundary}\r\n`);
    streamClients.add(res);
    req.on('close', () => { streamClients.delete(res); });
    res.on('close', () => { streamClients.delete(res); });
    cameraStreaming = true;
    runStreamLoop();
  });

  route('post', '/api/camera/preview-pause', (req, res) => {
    captureLockPaused = Boolean(req.body.paused);
    res.json({ ok: true, paused: captureLockPaused });
  });

  route('get', '/api/camera-sources', (_req, res) => res.json({ cameras: cameraSources() }));
  route('post', '/api/camera-sources/layout', (req, res) => {
    const positions = req.body.positions;
    if (!positions || typeof positions !== 'object') return res.status(400).json({ error: '位置数据无效' });
    for (const c of k.db.cameraSources) {
      const p = positions[c.id];
      if (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) c.position = { x: Math.max(0, Number(p.x)), y: Math.max(0, Number(p.y)) };
    }
    k.persist();
    res.json({ ok: true, cameras: cameraSources() });
  });
  route('post', '/api/camera-sources', (req, res) => {
    const deviceId = String(req.body.deviceId ?? req.body.id ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(deviceId)) return res.status(400).json({ error: '设备编号无效' });
    const id = 'cam-' + k.crypto.randomUUID().slice(0, 8);
    const camera = { id, name: String(req.body.name || `相机 ${deviceId}`).slice(0, 60), deviceId, backend: ['DSHOW', 'MSMF', 'AUTO'].includes(req.body.backend) ? req.body.backend : 'DSHOW' };
    k.db.cameraSources.push(camera);
    k.persist();
    res.json({ ok: true, camera, cameras: cameraSources() });
  });
  route('delete', '/api/camera-sources/:id', (req, res) => {
    const target = k.db.cameraSources.find(c => String(c.id) === req.params.id);
    if (state.camera && target && String(state.camera.id) === String(target.deviceId)) return res.status(409).json({ error: '请先断开当前相机，再删除该相机配置' });
    k.db.cameraSources = k.db.cameraSources.filter(c => String(c.id) !== req.params.id);
    k.persist();
    res.json({ ok: true, cameras: cameraSources() });
  });

  route('post', '/api/camera/settings', async (req, res) => {
    try {
      if (!state.camera) return res.status(409).json({ error: '请先连接相机，再下发参数', code: 'CAMERA_NOT_CONNECTED' });
      const info = await serializedCapture({ requireConnected: true, settings: true,
        width: req.body.width, height: req.body.height, exposure: req.body.exposure, gain: req.body.gain, fps: req.body.fps,
        focus: req.body.focus, autofocus: req.body.autofocus });
      const source = k.db.cameraSources.find(c => String(c.id) === String(req.body.sourceId)) || k.db.cameraSources.find(c => String(c.deviceId) === String(state.camera.id));
      if (source) {
        for (const key of ['width', 'height', 'focus', 'exposure', 'gain']) {
          if (req.body[key] !== undefined && req.body[key] !== '' && Number.isFinite(Number(req.body[key]))) source[key] = Number(req.body[key]);
        }
        source.autofocus = req.body.autofocus === true;
        k.persist();
      }
      const focusValue = req.body.focus !== undefined && req.body.focus !== '' && Number.isFinite(Number(req.body.focus))
        ? Number(req.body.focus) : null;
      if (focusValue !== null) {
        saveFocus(state.camera.id, focusValue);
        const actual = finiteOrNull(info.settings?.actual?.focus);
        state.camera.focus = { ...(state.camera.focus || {}), value: actual ?? focusValue };
      }
      res.json({ ok: true, ...frameSummary(info.frame), image: info.image, settings: info.settings || {} });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // 软件调焦：GET 能力检测，POST 设置绝对值。设备不支持时明确返回原因，不伪装成功。
  route('get', '/api/camera/focus', async (_req, res) => {
    const camera = state.camera;
    if (!camera) {
      return res.json({ supported: false, value: null, min: null, max: null, step: null,
        reason: '尚未连接相机，无法检测软件调焦能力；请先连接相机或用虚拟相机验证' });
    }
    const persisted = savedFocus(camera.id);
    if (String(camera.id) === 'mock') {
      const value = persisted ?? MOCK_FOCUS_DEFAULT;
      camera.focus = { supported: true, value, min: 0, max: 255, step: 1, simulated: true };
      return res.json({ supported: true, value, min: 0, max: 255, step: 1, simulated: true });
    }
    try {
      const info = await cameraRequest({ cmd: 'focus', id: Number(camera.id),
        backend: camera.backendPreference || camera.backend || 'DSHOW' }, 20000);
      const value = finiteOrNull(info.value) ?? persisted;
      const supported = Boolean(info.supported);
      camera.focus = { supported, value, min: finiteOrNull(info.min), max: finiteOrNull(info.max), step: finiteOrNull(info.step) };
      const payload = { supported, value: value ?? null,
        min: finiteOrNull(info.min), max: finiteOrNull(info.max), step: finiteOrNull(info.step) };
      if (!supported) payload.reason = info.reason || '设备不支持软件调焦';
      res.json(payload);
    } catch (e) {
      res.json({ supported: false, value: persisted, min: null, max: null, step: null,
        reason: `调焦能力检测失败：${e.message}` });
    }
  });

  route('post', '/api/camera/focus', async (req, res) => {
    const raw = req.body?.value;
    const value = Number(raw);
    if (raw === undefined || raw === null || raw === '' || !Number.isFinite(value)) {
      return res.status(400).json({ ok: false, value: null, error: '调焦值必须是有效数字' });
    }
    if (!state.camera) {
      return res.status(409).json({ ok: false, value: null, error: '尚未连接相机，无法调焦', code: 'CAMERA_NOT_CONNECTED' });
    }
    const camera = state.camera;
    if (String(camera.id) === 'mock') {
      if (value < 0 || value > 255) return res.status(400).json({ ok: false, value: null, error: '虚拟相机调焦范围为 0~255' });
      try { saveFocus(camera.id, value); } catch (e) {
        return res.status(500).json({ ok: false, value, error: `调焦值已应用到虚拟相机，但持久化失败：${e.message}` });
      }
      camera.focus = { supported: true, value, min: 0, max: 255, step: 1, simulated: true };
      return res.json({ ok: true, value });
    }
    try {
      const info = await cameraRequest({ cmd: 'focus', id: Number(camera.id),
        backend: camera.backendPreference || camera.backend || 'DSHOW', value }, 20000);
      if (!info.supported) {
        camera.focus = { supported: false, value: info.value ?? null, min: null, max: null, step: null };
        return res.status(409).json({ ok: false, value: info.value ?? null, supported: false,
          error: info.reason || '设备不支持软件调焦', reason: info.reason || '设备不支持软件调焦' });
      }
      if (!info.ok) {
        return res.status(409).json({ ok: false, value: info.value ?? null,
          error: info.reason || '相机未接受该调焦值，请确认当前未启用自动对焦' });
      }
      try { saveFocus(camera.id, info.value); } catch (e) {
        return res.status(500).json({ ok: false, value: info.value, error: `调焦已生效，但参数持久化失败：${e.message}` });
      }
      camera.focus = { supported: true, value: info.value, min: info.min ?? null, max: info.max ?? null, step: info.step ?? null };
      res.json({ ok: true, value: info.value });
    } catch (e) {
      res.status(400).json({ ok: false, value: null, error: `调焦失败：${e.message}` });
    }
  });

  route('post', '/api/camera/disconnect', async (_req, res) => {
    captureEpoch++;
    captureLockPaused = false;
    state.camera = null;
    await captureLock;
    await releaseCamera();
    res.json({ ok: true });
  });

  // 拍照：必须真实访问已连接相机，不返回缓存帧。
  route('post', '/api/capture', async (req, res) => {
    try {
      if (!state.camera) {
        return res.status(409).json({ error: '尚未连接相机。请先连接相机；如需复检已有图片，请使用“检测当前图”。', code: 'CAMERA_NOT_CONNECTED' });
      }
      const info = await serializedCapture({ id: req.body.id, requireConnected: true, warmup: req.body.warmup });
      res.json({ ok: true, ...frameSummary(info.frame), image: info.image, mock: Boolean(info.mock) });
    } catch (e) {
      if (state.camera) state.camera.lastError = e.message;
      res.status(400).json({ error: e.message, code: 'CAPTURE_FAILED', frameId: state.frame.id });
    }
  });

  route('post', '/api/frame', (req, res) => {
    try {
      const requestedSource = String(req.body.source || '');
      const source = req.body.source === 'sim' ? 'sim' : (['webcam', 'api', 'upload'].includes(requestedSource) ? requestedSource : (req.body.filename ? 'upload' : 'upload'));
      const frame = publishFrame(req.body.image, {
        source,
        filename: String(req.body.filename || '').slice(0, 180)
      });
      res.json({ ok: true, ...frameSummary(frame) });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // 兼容旧接口：只读当前帧，不再偷偷打开 0 号相机或伪造新帧号。
  route('get', '/api/frame', (_req, res) => {
    if (!state.frame.image) return res.status(404).json({ error: '当前没有图像，请连接相机拍照或上传图片', code: 'NO_FRAME' });
    res.json(state.frame);
  });

  // 已连接相机时预览取新帧；否则返回当前静态帧并标记 unchanged。
  route('get', '/api/preview', async (req, res) => {
    try {
      if (state.camera) {
        const info = await serializedCapture({ requireConnected: true });
        return res.json({ ...frameSummary(info.frame), image: info.image, changed: true });
      }
      if (!state.frame.image) return res.status(404).json({ error: '暂无预览画面，请连接相机或上传图片', code: 'NO_FRAME' });
      const afterFrame = Number(req.query.afterFrame || 0);
      const changed = state.frame.id !== afterFrame;
      res.json({ ...frameSummary(state.frame), image: changed ? state.frame.image : undefined, changed, static: true });
    } catch (e) {
      if (state.camera) state.camera.lastError = e.message;
      res.status(400).json({ error: e.message, code: 'PREVIEW_FAILED' });
    }
  });
};
