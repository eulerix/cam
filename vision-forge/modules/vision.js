// 视觉算子模块：算子注册表、可配置流水线、OpenCV 检测与结果存储
module.exports = (k) => {
  const { route, state, runPythonWorker, db, persist, crypto, fs, path } = k;

  const OPERATORS = [
    { id: 'gray', name: '灰度化', category: '预处理', params: [] },
    { id: 'gaussian', name: '高斯滤波', category: '预处理', params: ['ksize', 'sigma'] },
    { id: 'median', name: '中值滤波', category: '预处理', params: ['ksize'] },
    { id: 'equalize', name: '直方图均衡', category: '预处理', params: [] },
    { id: 'threshold', name: '固定阈值', category: '分割', params: ['value', 'inverse'] },
    { id: 'otsu', name: '大津阈值', category: '分割', params: ['inverse'] },
    { id: 'adaptive', name: '自适应阈值', category: '分割', params: ['blockSize', 'c', 'inverse'] },
    { id: 'inRange', name: '颜色范围', category: '分割', params: ['lower', 'upper'] },
    { id: 'invert', name: '反色', category: '分割', params: [] },
    { id: 'open', name: '形态学开', category: '形态学', params: ['ksize', 'iterations'] },
    { id: 'close', name: '形态学闭', category: '形态学', params: ['ksize', 'iterations'] },
    { id: 'erode', name: '腐蚀', category: '形态学', params: ['ksize', 'iterations'] },
    { id: 'dilate', name: '膨胀', category: '形态学', params: ['ksize', 'iterations'] },
    { id: 'canny', name: 'Canny 边缘', category: '边缘', params: ['low', 'high'] },
    { id: 'contours', name: '轮廓提取', category: 'Blob', params: ['mode', 'method'] },
    { id: 'components', name: '连通域分析', category: 'Blob', params: [] },
    { id: 'measureCircle', name: '圆/直径测量', category: '测量', params: ['target', 'tolerance'] },
    { id: 'measureRect', name: '矩形宽高测量', category: '测量', params: ['targetWidth', 'targetHeight', 'tolerance'] },
    { id: 'shapeDefect', name: '形状缺陷', category: '检测', params: ['minCircularity', 'minArea'] },
    { id: 'template', name: '模板匹配', category: '定位', params: ['templateImage', 'threshold'] },
    { id: 'qrcode', name: '二维码识别', category: '识别', params: [] },
    { id: 'yolo', name: 'YOLO 目标检测', category: 'AI 检测', params: ['model', 'conf', 'imgsz'] },
    { id: 'dlClassify', name: '深度学习分类', category: 'AI 检测', params: ['model', 'threshold', 'output', 'okCategories'] },
  { id: 'barcode', name: '一维条码', category: '识别', params: [] },
    { id: 'undistort', name: '畸变校正', category: '标定', params: ['cameraMatrix', 'distCoeffs'] },
    { id: 'matchShape', name: '轮廓特征匹配', category: '检测', params: ['templateFile', 'maxDiff'] }
  ];

  const PARAM_META = {
    ksize: { label: '核尺寸', type: 'number', step: 2, min: 3 }, sigma: { label: '标准差', type: 'number', step: 0.1, min: 0 },
    value: { label: '阈值', type: 'number', min: 0, max: 255 }, inverse: { label: '反色', type: 'checkbox' },
    blockSize: { label: '窗口尺寸', type: 'number', step: 2, min: 3 }, c: { label: '常数 C', type: 'number', step: 1 },
    lower: { label: '下限 HSV', type: 'text', placeholder: '0,0,0' }, upper: { label: '上限 HSV', type: 'text', placeholder: '180,255,255' },
    iterations: { label: '迭代次数', type: 'number', min: 1 }, low: { label: '低阈值', type: 'number', min: 0, max: 255 }, high: { label: '高阈值', type: 'number', min: 0, max: 255 },
    mode: { label: '轮廓模式', type: 'text' }, method: { label: '逼近方法', type: 'text' }, target: { label: '目标值', type: 'number' },
    tolerance: { label: '允许偏差', type: 'number', step: 0.1 }, targetWidth: { label: '目标宽度', type: 'number' }, targetHeight: { label: '目标高度', type: 'number' },
    minCircularity: { label: '最小圆形度', type: 'number', step: 0.01, min: 0, max: 1 }, minArea: { label: '最小面积', type: 'number', min: 0 },
    templateFile: { label: '模板文件', type: 'text', placeholder: '从模板库选择' }, templateImage: { label: '模板图像', type: 'text', placeholder: 'Base64（高级）' },
    threshold: { label: '匹配阈值', type: 'number', step: 0.01, min: 0, max: 1 }, maxDiff: { label: '最大形状差异', type: 'number', step: 0.01, min: 0 },
    cameraMatrix: { label: '相机矩阵 JSON', type: 'text' }, distCoeffs: { label: '畸变系数 JSON', type: 'text' },
    model: { label: '模型文件', type: 'text', placeholder: 'yolov8n.pt' }, conf: { label: '置信度', type: 'number', step: 0.01, min: 0, max: 1 }, imgsz: { label: '输入尺寸', type: 'number', step: 32, min: 320 },
    required: { label: '必须检测', type: 'text', placeholder: '类别1,类别2' }, forbidden: { label: '禁止检测', type: 'text', placeholder: '缺陷类别' },
    output: { label: '输出方式', type: 'select' }, okCategories: { label: 'OK 类别', type: 'text', placeholder: '默认取 OK，可填类别名，逗号分隔' },
    threshold: { label: '置信度阈值', type: 'number', step: 0.01, min: 0, max: 1 }
  };

  const VISION_SCRIPT = `
import cv2, numpy as np, base64, json, os, time

def n(v, default):
    try: return float(v)
    except: return default

def odd(v, default=5):
    x = int(n(v, default)); return max(3, x if x % 2 else x + 1)

def kernel(op):
    return np.ones((odd(op.get('ksize', 3), 3), odd(op.get('ksize', 3), 3)), np.uint8)

def mask_for(im, r):
    g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)
    warnings = r.setdefault('_warnings', [])
    roi = r.get('roi') or {}
    roi_mask = None
    if roi:
        try:
            rx = int(n(roi.get('x'), 0)); ry = int(n(roi.get('y'), 0))
            rw = int(n(roi.get('width'), 0)); rh = int(n(roi.get('height'), 0))
        except Exception:
            raise ValueError('ROI 参数无效：X/Y/宽/高必须是数字')
        if rw <= 0 or rh <= 0:
            raise ValueError('ROI 宽高必须大于 0；如需全图检测，请在配方中关闭 ROI')
        if rx + rw <= 0 or ry + rh <= 0 or rx >= im.shape[1] or ry >= im.shape[0]:
            raise ValueError('ROI 超出图像范围：ROI (%d,%d,%dx%d)，图像 %dx%d；请按当前分辨率重新框选 ROI' % (rx, ry, rw, rh, im.shape[1], im.shape[0]))
        x0 = max(0, rx); y0 = max(0, ry)
        x1 = min(im.shape[1], rx + rw); y1 = min(im.shape[0], ry + rh)
        if x1 - x0 < 2 or y1 - y0 < 2:
            raise ValueError('ROI 裁剪后小于 2×2 像素，无法检测；请重新框选 ROI')
        clipped = x0 != rx or y0 != ry or x1 != rx + rw or y1 != ry + rh
        if clipped:
            warnings.append('ROI 超出当前图像范围，已裁剪为 (%d,%d,%dx%d)；请在当前分辨率下重新框选' % (x0, y0, x1 - x0, y1 - y0))
        roi_mask = np.zeros_like(g); roi_mask[y0:y1, x0:x1] = 255
        g = cv2.bitwise_and(g, roi_mask)
        r['_roiInfo'] = {'applied': True, 'x': x0, 'y': y0, 'width': x1 - x0, 'height': y1 - y0,
                         'requested': {'x': rx, 'y': ry, 'width': rw, 'height': rh}, 'clipped': clipped}
    else:
        r['_roiInfo'] = {'applied': False}
    ops = r.get('operators') or []
    if not ops:
        ops = [{'id':'gaussian','ksize':5}, {'id':'threshold','value':r.get('threshold',115),'inverse':True}, {'id':'open','ksize':3,'iterations':1}]
    binary = None
    timings = []
    previews = {}
    branch_stack = []
    skip_depths = []
    branch_seq = 0
    operator_errors = r.setdefault('_operatorErrors', [])
    def op_error(oid, message):
        operator_errors.append({'operator': oid, 'message': message})
    r.setdefault('_variables', {})
    r['_variables'].setdefault('lastPassed', True)
    preview_all = bool(r.get('previewStages'))
    def track(op, fn):
        t = cv2.getTickCount(); out = fn(); timings.append({'id': op.get('id'), 'ms': round((cv2.getTickCount()-t)/cv2.getTickFrequency()*1000, 2)})
        if preview_all or op.get('preview'):
            try:
                pimg = out if out is not None else g
                if pimg is not None:
                    prev = pimg.copy()
                    if len(prev.shape) == 2: prev = cv2.cvtColor(prev, cv2.COLOR_GRAY2BGR)
                    ok, enc = cv2.imencode('.jpg', prev, [cv2.IMWRITE_JPEG_QUALITY, 78])
                    if ok: previews[op.get('_uid') or op.get('id')] = base64.b64encode(enc).decode()
            except Exception:
                pass
        return out
    for op in ops:
        op = op if isinstance(op, dict) else {'id': str(op)}
        if op.get('disabled') or op.get('enabled') is False: continue
        oid = op.get('id')
        if oid == 'branch':
            condition = op.get('condition') or {}
            actual = r.get('_variables', {}).get(condition.get('field', 'lastPassed'))
            matched = str(actual).lower() == str(condition.get('equals', 'true')).lower()
            branch_seq += 1
            branch_stack.append({'id': op.get('_uid') or ('b' + str(branch_seq)), 'matched': matched})
            if not matched: skip_depths.append(len(branch_stack))
            continue
        if oid == 'endBranch':
            depth = len(branch_stack)
            if skip_depths and skip_depths[-1] == depth: skip_depths.pop()
            if branch_stack: branch_stack.pop()
            continue
        if skip_depths: continue
        if oid == 'gray':
            def gray_fn():
                nonlocal g
                if len(im.shape) == 3: g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)
            track(op, gray_fn)
        elif oid == 'gaussian': g = track(op, lambda: cv2.GaussianBlur(g, (odd(op.get('ksize'),5), odd(op.get('ksize'),5)), n(op.get('sigma'),0)))
        elif oid == 'median': g = track(op, lambda: cv2.medianBlur(g, odd(op.get('ksize'),5)))
        elif oid == 'equalize': g = track(op, lambda: cv2.equalizeHist(g))
        elif oid == 'threshold':
            mode = cv2.THRESH_BINARY_INV if op.get('inverse', True) else cv2.THRESH_BINARY
            binary = track(op, lambda: cv2.threshold(g, n(op.get('value'),115), 255, mode)[1])
        elif oid == 'otsu':
            mode = cv2.THRESH_BINARY_INV if op.get('inverse', True) else cv2.THRESH_BINARY
            binary = track(op, lambda: cv2.threshold(g, 0, 255, mode + cv2.THRESH_OTSU)[1])
        elif oid == 'adaptive':
            mode = cv2.THRESH_BINARY_INV if op.get('inverse', True) else cv2.THRESH_BINARY
            binary = track(op, lambda: cv2.adaptiveThreshold(g, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, mode, odd(op.get('blockSize'),11), n(op.get('c'),2)))
        elif oid == 'inRange':
            def range_fn():
                nonlocal binary
                hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV)
                lower = op.get('lower', [0,0,0]); upper = op.get('upper', [180,255,255])
                try:
                    lo = [float(v) for v in (lower.replace('，', ',').split(',') if isinstance(lower, str) else lower)]
                    hi = [float(v) for v in (upper.replace('，', ',').split(',') if isinstance(upper, str) else upper)]
                    if len(lo) != 3 or len(hi) != 3:
                        raise ValueError('need 3 channels')
                except Exception:
                    raise ValueError('颜色范围参数无效：lower/upper 需为 3 个 HSV 数值，例如 0,0,0 与 180,255,255')
                mask = cv2.inRange(hsv, np.array(lo), np.array(hi))
                if roi_mask is not None:
                    mask = cv2.bitwise_and(mask, roi_mask)
                return mask
            binary = track(op, range_fn)
        elif oid == 'invert': g = track(op, lambda: cv2.bitwise_not(g))
        elif oid in ('open','close','erode','dilate'):
            def morph(op=op, oid=oid):
                source = binary if binary is not None else g
                count = max(1, int(n(op.get('iterations'),1))); kx = kernel(op)
                code = {'open':cv2.MORPH_OPEN,'close':cv2.MORPH_CLOSE}.get(oid)
                return cv2.morphologyEx(source, code, kx, iterations=count) if code is not None else (cv2.erode(source,kx,iterations=count) if oid == 'erode' else cv2.dilate(source,kx,iterations=count))
            binary = track(op, morph)
        elif oid == 'canny': binary = track(op, lambda: cv2.Canny(g, n(op.get('low'),50), n(op.get('high'),150)))
        elif oid == 'contours':
            def contour_fn():
                nonlocal binary
                mode = {'external': cv2.RETR_EXTERNAL, 'list': cv2.RETR_LIST, 'tree': cv2.RETR_TREE}.get(op.get('mode'), cv2.RETR_EXTERNAL)
                method = {'simple': cv2.CHAIN_APPROX_SIMPLE, 'none': cv2.CHAIN_APPROX_NONE}.get(op.get('method'), cv2.CHAIN_APPROX_SIMPLE)
                found, _ = cv2.findContours(binary if binary is not None else g, mode, method)
                r['_contours'] = len(found)
                return binary
            track(op, contour_fn)
        elif oid == 'components':
            def component_fn():
                nonlocal binary
                source = binary if binary is not None else cv2.threshold(g, n(r.get('threshold'),115), 255, cv2.THRESH_BINARY_INV)[1]
                count, labels, stats, centroids = cv2.connectedComponentsWithStats(source, 8)
                r['_components'] = [{'x': int(stats[i, cv2.CC_STAT_LEFT]), 'y': int(stats[i, cv2.CC_STAT_TOP]), 'width': int(stats[i, cv2.CC_STAT_WIDTH]), 'height': int(stats[i, cv2.CC_STAT_HEIGHT]), 'area': int(stats[i, cv2.CC_STAT_AREA])} for i in range(1, count) if stats[i, cv2.CC_STAT_AREA] >= n(op.get('minArea'), 20)]
                return binary
            track(op, component_fn)
        elif oid in ('measureCircle', 'measureRect', 'shapeDefect'):
            def feature_fn():
                nonlocal binary
                src = binary if binary is not None else cv2.threshold(g, n(r.get('threshold'),115), 255, cv2.THRESH_BINARY_INV)[1]
                found, _ = cv2.findContours(src, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                features = []
                feature_scale = n(r.get('pixelScale'), 1.0) if r.get('calibrated') is True and r.get('unit') == 'mm' else 1.0
                passed_values = []
                op_roi = op.get('roi') or {}
                for c in found:
                    area = cv2.contourArea(c)
                    if area < n(op.get('minArea'), n(r.get('minArea'), 20)): continue
                    x, y, cw, ch = cv2.boundingRect(c)
                    if op_roi.get('width') and op_roi.get('height'):
                        ccx, ccy = x + cw / 2, y + ch / 2
                        if not (n(op_roi.get('x'), 0) <= ccx <= n(op_roi.get('x'), 0) + n(op_roi.get('width'), 0) and n(op_roi.get('y'), 0) <= ccy <= n(op_roi.get('y'), 0) + n(op_roi.get('height'), 0)):
                            continue
                    peri = cv2.arcLength(c, True); circular = 4*np.pi*area/(peri*peri) if peri else 0
                    (cx, cy), rad = cv2.minEnclosingCircle(c)
                    diameter_px = rad * 2
                    feature = {'x': round(cx,1), 'y': round(cy,1), 'width': round(cw * feature_scale, 3), 'height': round(ch * feature_scale, 3),
                               'widthPx': cw, 'heightPx': ch, 'diameter': round(diameter_px * feature_scale, 3),
                               'diameterPx': round(diameter_px, 3), 'unit': 'mm' if feature_scale != 1.0 or (r.get('calibrated') is True and r.get('unit') == 'mm') else 'px',
                               'calibrated': r.get('calibrated') is True and r.get('unit') == 'mm', 'circularity': round(circular, 3)}
                    pass_mm = op.get('targetUnit', 'px') == 'mm' and feature['calibrated']
                    diameter_for_check = feature['diameter'] if pass_mm else diameter_px
                    width_for_check = feature['width'] if pass_mm else cw
                    height_for_check = feature['height'] if pass_mm else ch
                    feature['targetUnit'] = 'mm' if pass_mm else 'px'
                    if oid == 'measureCircle': feature['passed'] = abs(diameter_for_check - n(op.get('target'), n(r.get('targetDiameter'), 120))) <= n(op.get('tolerance'), n(r.get('tolerance'), 18))
                    elif oid == 'measureRect': feature['passed'] = abs(width_for_check - n(op.get('targetWidth'), width_for_check)) <= n(op.get('tolerance'), n(r.get('tolerance'), 18)) and abs(height_for_check - n(op.get('targetHeight'), height_for_check)) <= n(op.get('tolerance'), n(r.get('tolerance'), 18))
                    else: feature['passed'] = circular >= n(op.get('minCircularity'), n(r.get('minCircularity'), 0.38))
                    passed_values.append(bool(feature['passed']))
                    features.append(feature)
                if oid in ('measureCircle', 'measureRect', 'shapeDefect'):
                    r['_variables']['lastPassed'] = bool(passed_values) and all(passed_values)
                r.setdefault('_features', []).extend(features)
                for f in features:
                    if not f['passed']: r.setdefault('_defectsEarly', []).append({'type': oid, **f})
                return binary
            track(op, feature_fn)
        elif oid == 'template':
            def tmpl_fn():
                nonlocal binary, g
                raw = op.get('templateImage') or ''
                if not raw:
                    op_error('template', '未配置模板图像：templateFile 未解析或模板库文件不存在，请重新选择模板')
                    return None
                try:
                    tb = np.frombuffer(base64.b64decode(raw), np.uint8)
                except Exception:
                    op_error('template', '模板图像 Base64 解码失败，请重新上传模板')
                    return None
                timg = cv2.imdecode(tb, cv2.IMREAD_GRAYSCALE)
                if timg is None:
                    op_error('template', '模板图像无法解码（仅支持 PNG/JPEG/BMP），请重新上传模板')
                    return None
                if timg.shape[0] > g.shape[0] or timg.shape[1] > g.shape[1]:
                    op_error('template', '模板尺寸 %dx%d 大于待检图像 %dx%d，请缩小模板或检查相机分辨率' % (timg.shape[1], timg.shape[0], g.shape[1], g.shape[0]))
                    return None
                res = cv2.matchTemplate(g, timg, cv2.TM_CCOEFF_NORMED)
                _, score, _, loc = cv2.minMaxLoc(res)
                threshold = n(op.get('threshold'), 0.8)
                matched = score >= threshold
                r['_match'] = {'found': bool(matched), 'x':int(loc[0]),'y':int(loc[1]),'width':timg.shape[1],'height':timg.shape[0],
                               'score':round(float(score),3),'threshold':threshold,'passed':bool(matched)}
                if not matched:
                    r['_variables']['lastPassed'] = False
                    r.setdefault('_defectsEarly', []).append({'type': 'templateNotMatched', 'score': round(float(score), 3), 'threshold': threshold})
                return binary
            track(op, tmpl_fn)
        elif oid == 'matchShape':
            def shape_fn():
                nonlocal binary
                raw = op.get('templateImage') or ''
                if not raw:
                    op_error('matchShape', '未配置模板图像：templateFile 未解析或模板库文件不存在，请重新选择模板')
                    return None
                try:
                    tb = np.frombuffer(base64.b64decode(raw), np.uint8)
                except Exception:
                    op_error('matchShape', '模板图像 Base64 解码失败，请重新上传模板')
                    return None
                timg = cv2.imdecode(tb, cv2.IMREAD_GRAYSCALE)
                if timg is None:
                    op_error('matchShape', '模板图像无法解码（仅支持 PNG/JPEG/BMP），请重新上传模板')
                    return None
                _, tb_bin = cv2.threshold(timg, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
                tcnts, _ = cv2.findContours(tb_bin, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                if not tcnts:
                    op_error('matchShape', '模板中未找到有效轮廓，请使用背景干净、目标清晰的模板图')
                    return None
                tcnt = max(tcnts, key=cv2.contourArea)
                src = binary if binary is not None else g
                scnts, _ = cv2.findContours(src, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                diffs = []
                for c in scnts:
                    if cv2.contourArea(c) < n(op.get('minArea'),30): continue
                    diff = cv2.matchShapes(tcnt, c, cv2.CONTOURS_MATCH_I1, 0)
                    diffs.append((diff, c))
                best = min(diffs, key=lambda t: t[0]) if diffs else None
                if best is None:
                    r['_shapeMatch'] = {'found': False, 'score': 0.0, 'passed': False}
                    r['_variables']['lastPassed'] = False
                    r.setdefault('_defectsEarly', []).append({'type': 'shapeNotMatched'})
                    return binary
                diff, cnt = best
                x, y, cw, ch = cv2.boundingRect(cnt)
                passed = diff <= n(op.get('maxDiff'), 0.15)
                r['_shapeMatch'] = {'found': True, 'score': round(1 - min(diff, 1), 3), 'diff': round(float(diff), 4), 'x': x, 'y': y, 'width': cw, 'height': ch, 'passed': passed}
                r['_variables']['lastPassed'] = bool(passed)
                if not passed: r.setdefault('_defectsEarly', []).append({'type': 'shapeMismatch', 'x': x, 'y': y, 'diff': round(float(diff), 4)})
                return binary
            track(op, shape_fn)
        elif oid == 'qrcode':
            def qr_fn():
                nonlocal binary
                found, points = cv2.QRCodeDetector().detectAndDecode(im)[:2]
                if found: r.setdefault('_qrcodes', []).append({'text': found, 'points': np.array(points).round(1).tolist()})
            track(op, qr_fn)
        elif oid == 'dlClassify':
            def clf_fn():
                spec = op.get('_dlModel') or {}
                if not spec.get('onnx'):
                    raise ValueError('深度学习分类算子未解析到模型：请在“数据集与训练”中训练并发布模型，然后在算子属性中选择')
                threshold = n(op.get('threshold'), 0.6)
                if threshold < 0 or threshold > 1:
                    raise ValueError('深度学习分类阈值必须是 0~1 之间的数字')
                try:
                    import onnxruntime as ort
                    import __main__
                    sessions = getattr(__main__, '_vf_clf_sessions', None)
                    if sessions is None:
                        sessions = {}
                        setattr(__main__, '_vf_clf_sessions', sessions)
                    key = spec['onnx']
                    if key not in sessions:
                        so = ort.SessionOptions()
                        so.log_severity_level = 3
                        sessions[key] = ort.InferenceSession(key, so, providers=['CPUExecutionProvider'])
                    sess = sessions[key]
                    size = int(spec.get('inputSize') or 48)
                    im2 = cv2.resize(im, (size, size), interpolation=cv2.INTER_AREA)
                    rgb = cv2.cvtColor(im2, cv2.COLOR_BGR2RGB)
                    blob = np.ascontiguousarray(rgb.transpose(2, 0, 1)[None]).astype(np.float32) / 255.0
                    probs = np.asarray(sess.run(None, {sess.get_inputs()[0].name: blob})[0]).reshape(-1)
                    idx = int(probs.argmax())
                    confidence = float(probs[idx])
                    classes = spec.get('classes') or []
                    item = classes[idx] if idx < len(classes) else {'id': str(idx), 'name': str(idx)}
                    cid = str(item.get('id') if isinstance(item, dict) else item)
                    cname = str(item.get('name') if isinstance(item, dict) else item)
                    output = 'okng' if str(op.get('output') or 'category') == 'okng' else 'category'
                    ok_names = [x.strip() for x in str(op.get('okCategories') or '').replace('，', ',').split(',') if x.strip()]
                    if not ok_names:
                        ok_names = [str(c.get('name')) for c in classes if isinstance(c, dict) and (str(c.get('name', '')).upper() == 'OK' or str(c.get('id', '')).lower() == 'ok')]
                    if output == 'okng' and not ok_names:
                        raise ValueError('输出方式为 OK/NG，但模型类别中没有 OK；请在算子属性中填写“OK 类别”')
                    is_ok = (cname in ok_names or cid in ok_names)
                    low_conf = confidence < threshold
                    passed = (not low_conf) and (output != 'okng' or is_ok)
                    r['_dl'] = {
                        'modelId': spec.get('modelId'), 'modelName': spec.get('modelName'), 'version': spec.get('version'),
                        'categoryId': cid, 'category': cname,
                        'confidence': round(confidence, 4), 'threshold': threshold,
                        'output': output, 'okCategories': ok_names, 'passed': bool(passed),
                        'lowConfidence': bool(low_conf), 'isOkCategory': bool(is_ok),
                        'display': ('OK' if is_ok else 'NG') if output == 'okng' else cname,
                        'ms': round((cv2.getTickCount() - clf_t0) / cv2.getTickFrequency() * 1000, 2)
                    }
                    if not passed: r['_variables']['lastPassed'] = False
                    return None
                except ValueError:
                    raise
                except Exception as e:
                    raise ValueError('深度学习分类推理失败（%s）：%s' % (spec.get('modelName') or '模型', e))
            clf_t0 = cv2.getTickCount()
            track(op, clf_fn)
        elif oid == 'barcode':
            def bar_fn():
                nonlocal binary
                try:
                    from pyzbar.pyzbar import decode as zdecode
                    for z in zdecode(im):
                        r.setdefault('_barcodes', []).append({'text': z.data.decode('utf-8', 'ignore'), 'type': z.type, 'rect': {'x': z.rect.left, 'y': z.rect.top, 'width': z.rect.width, 'height': z.rect.height}})
                except ImportError:
                    r['_barcodeError'] = '一维条码算子未执行：pyzbar 未安装（安装 pyzbar 与系统 libzbar 后可用）'
                    warnings.append(r['_barcodeError'])
            track(op, bar_fn)
        elif oid == 'undistort':
            def und_fn():
                nonlocal g, im
                mtx_raw = op.get('cameraMatrix'); dist_raw = op.get('distCoeffs')
                if mtx_raw in (None, '', []) or dist_raw in (None, '', []):
                    raise ValueError('畸变校正缺少标定参数：请先在“标定”中生成相机矩阵与畸变系数，并填入 undistort 算子（不再使用默认矩阵静默代替）')
                try:
                    mtx = np.array(json.loads(mtx_raw) if isinstance(mtx_raw, str) else mtx_raw, np.float64)
                    dist = np.array(json.loads(dist_raw) if isinstance(dist_raw, str) else dist_raw, np.float64)
                    if mtx.shape != (3, 3) or dist.ndim != 1 or dist.size < 4:
                        raise ValueError('shape')
                except Exception:
                    raise ValueError('畸变校正参数格式错误：cameraMatrix 需为 3×3 数组，distCoeffs 需为至少 4 个数的数组')
                h0, w0 = im.shape[:2]
                new_mtx, _ = cv2.getOptimalNewCameraMatrix(mtx, dist, (w0, h0), 1)
                im = cv2.undistort(im, mtx, dist, None, new_mtx)
                g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)
                if roi_mask is not None:
                    g = cv2.bitwise_and(g, roi_mask)
                return binary
            track(op, und_fn)
    if binary is None: _, binary = cv2.threshold(g, n(r.get('threshold'),115), 255, cv2.THRESH_BINARY_INV)
    if roi_mask is not None:
        binary = cv2.bitwise_and(binary, roi_mask)
    r['_stagePreviews'] = previews
    return binary, timings

d = json.loads(r'''__INPUT__''')
im = cv2.imdecode(np.frombuffer(base64.b64decode(d['image']), np.uint8), cv2.IMREAD_COLOR)
if im is None: raise ValueError('无效图像')
r = d['recipe']; h, w = im.shape[:2]; binary, op_timings = mask_for(im, r)
measure_ids = ('measureCircle', 'measureRect', 'shapeDefect', 'contours', 'components')
configured_ops = r.get('operators') or []
has_measure = any((o.get('id') if isinstance(o, dict) else o) in measure_ids for o in configured_ops)
# 纯分类流程不跑默认轮廓测量，避免把与分类无关的尺寸/形状结果写进记录。
if r.get('_dl') and not has_measure:
    contours = []
else:
    contours, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
calibrated = r.get('calibrated') is True and r.get('unit') == 'mm' and n(r.get('pixelScale'), 0) > 0
scale = n(r.get('pixelScale'), 1.0) if calibrated else 1.0
if r.get('targetUnit') == 'mm' and not calibrated:
    raise ValueError('配方目标公差单位为 mm，但未绑定有效标定；请先完成像素标定并绑定配方，或把判定单位改为 px')
measurement = {'calibrated': calibrated, 'unit': 'mm' if calibrated else 'px', 'pixelScale': scale if calibrated else None,
               'source': r.get('calibrationSource') if calibrated else None,
               'targetUnit': r.get('targetUnit') or 'px',
               'message': '已按标定换算为毫米' if calibrated else '未标定：仅输出像素值（px），不输出毫米数值；尺寸判定沿用像素阈值'}
defects = []; parts = []; annotated = im.copy(); ignored_by_area = 0; annotations = []
for c in contours:
    area = cv2.contourArea(c)
    if area < n(r.get('minArea'),20) or area > n(r.get('maxArea'),12000):
        ignored_by_area += 1
        continue
    x,y,cw,ch = cv2.boundingRect(c); peri = cv2.arcLength(c, True); circular = 4*np.pi*area/(peri*peri) if peri else 0
    (cx,cy),rad = cv2.minEnclosingCircle(c); diameter_px = rad*2; diameter = diameter_px*scale
    target = n(r.get('targetDiameter'),120); tolerance = n(r.get('tolerance'),18)
    # 旧配方未标定时 target/tolerance 按像素解释；显式 targetUnit=mm 且未标定则拒绝判定。
    target_unit = 'mm' if r.get('targetUnit') == 'mm' else ('mm' if calibrated and r.get('targetUnit') != 'px' else 'px')
    diameter_for_check = diameter if target_unit == 'mm' else diameter_px
    rect_for_check_w = cw*scale if target_unit == 'mm' else cw
    rect_for_check_h = ch*scale if target_unit == 'mm' else ch
    rect_ok = abs(rect_for_check_w-n(r.get('targetWidth'),rect_for_check_w)) <= tolerance and abs(rect_for_check_h-n(r.get('targetHeight'),rect_for_check_h)) <= tolerance
    size_ng = abs(diameter_for_check-target)>tolerance
    shape_ng = area > n(r.get('rejectArea'),420) and circular < n(r.get('minCircularity'),0.38)
    reasons = []
    if size_ng: reasons.append('diameter_out_of_tolerance')
    if shape_ng: reasons.append('low_circularity')
    if r.get('measureRect') and not rect_ok: reasons.append('rect_out_of_tolerance')
    status = 'NG' if reasons else 'OK'
    item = {'x':round(cx,1),'y':round(cy,1),'diameter':round(diameter,3),'diameterPx':round(diameter_px,3),
            'error':round(abs(diameter_for_check-target),3),'errorUnit':target_unit,
            'width':round(cw*scale,3),'height':round(ch*scale,3),'widthPx':cw,'heightPx':ch,
            'unit':'mm' if calibrated else 'px','calibrated':calibrated,
            'circularity':round(circular,3),'areaPx':round(area,2),'area':round(area*scale*scale,3),'status':status,'reasons':reasons}
    if reasons:
        for reason in reasons: defects.append({**item,'type':reason})
    parts.append(item); color=(50,70,245) if status == 'NG' else (60,200,120)
    cv2.drawContours(annotated,[c],-1,color,2)
    annotations.append(('合格' if status == 'OK' else '不合格', x, max(24, y - 4), color, 17))
annotations.append((f'零件 {len(parts)} | 异常 {len(defects)}', 18, 34, (70,210,240), 22))
if not parts:
    annotations.append(('未找到目标：请检查对焦、曝光、阈值、ROI 与面积范围', 18, 68, (50,50,235), 18))
if r.get('_dl'):
    dlv = r['_dl']
    annotations.append(('AI 分类：%s %.3f' % (dlv.get('display'), dlv.get('confidence', 0)), 18, 96 if not parts else 62, (60,200,120) if dlv.get('passed') else (50,70,245), 19))
annotation_error = None
try:
    from PIL import Image, ImageDraw, ImageFont
except Exception as e:
    annotation_error = 'Pillow 未安装，标注图中的中文判定文字已跳过（pip install -r requirements.txt）'
else:
    font_candidates = [
        r'C:\Windows\Fonts\msyh.ttc', r'C:\Windows\Fonts\simhei.ttf', r'C:\Windows\Fonts\msyhbd.ttc',
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf',
        '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
        '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
        '/usr/share/fonts/truetype/arphic/uming.ttc',
        os.path.join('data', 'fonts', 'NotoSansCJKsc-Regular.otf'),
        os.path.join('data', 'fonts', 'simhei.ttf')
    ]
    font_path = next((p for p in font_candidates if os.path.exists(p)), None)
    if not font_path:
        annotation_error = '未找到中文字体，标注图中的中文判定文字已跳过（安装 fonts-noto-cjk 或把字体放到 data/fonts）'
    else:
        try:
            pil_im = Image.fromarray(cv2.cvtColor(annotated, cv2.COLOR_BGR2RGB))
            draw = ImageDraw.Draw(pil_im)
            for text, tx, ty, color, size in annotations:
                font = ImageFont.truetype(font_path, size)
                draw.text((int(tx), max(0, int(ty) - size)), text, font=font, fill=(int(color[2]), int(color[1]), int(color[0])))
            annotated = cv2.cvtColor(np.array(pil_im), cv2.COLOR_RGB2BGR)
        except Exception as e:
            annotation_error = '标注文字绘制失败：' + str(e)[:120]
early = r.get('_defectsEarly') or []
operator_errors = r.get('_operatorErrors') or []
warnings = list(dict.fromkeys(r.get('_warnings') or []))
if annotation_error:
    warnings.append(annotation_error)
dl = r.get('_dl')
if dl:
    # 分类通过时仍保留测量/定位算子的否决权；纯分类流程不要求找到轮廓目标。
    if has_measure:
        ok = bool(dl.get('passed')) and bool(parts) and not defects and not early and not operator_errors
    else:
        ok = bool(dl.get('passed')) and not early and not operator_errors
else:
    ok = bool(parts) and not defects and all(p['status']=='OK' for p in parts) and not early and not operator_errors
failure_reasons = []
if not parts and (not dl or has_measure):
    roi_info = r.get('_roiInfo') or {}
    hint = '；当前已启用 ROI (%d,%d,%dx%d)，请确认目标位于 ROI 内' % (roi_info.get('x',0), roi_info.get('y',0), roi_info.get('width',0), roi_info.get('height',0)) if roi_info.get('applied') else ''
    failure_reasons.append({'code':'NO_PART','message':'未找到符合面积范围的目标。请检查镜头盖/曝光/对焦、阈值极性、ROI 和最小/最大面积' + hint + '。'})
if ignored_by_area and not parts: failure_reasons.append({'code':'AREA_FILTERED','message':f'有 {ignored_by_area} 个轮廓被面积范围过滤；请核对最小/最大面积，或确认目标是否完整入镜。'})
if defects and (not dl or has_measure): failure_reasons.append({'code':'DIMENSION_OR_SHAPE_NG','message':f'{sum(1 for p in parts if p["status"]=="NG")} 个目标存在尺寸/形状异常，详见测量明细。'})
if early: failure_reasons.append({'code':'OPERATOR_NG','message':'测量/定位算子存在未通过项，详见算子结果。'})
if dl and not dl.get('passed'):
    if dl.get('lowConfidence'):
        failure_reasons.append({'code':'DL_LOW_CONFIDENCE','message':'深度学习分类置信度不足：%s %.3f < 阈值 %.2f' % (dl.get('category'), dl.get('confidence', 0), dl.get('threshold', 0))})
    else:
        failure_reasons.append({'code':'DL_CLASSIFY_NG','message':'深度学习分类判定为 NG：类别 %s（置信度 %.3f）' % (dl.get('category'), dl.get('confidence', 0))})
if operator_errors:
    detail = '；'.join('%s：%s' % (e.get('operator'), e.get('message')) for e in operator_errors)
    failure_reasons.append({'code':'OPERATOR_ERROR','message':'算子执行失败：' + detail})
out = cv2.imencode('.jpg',annotated,[cv2.IMWRITE_JPEG_QUALITY,85])[1]
result = {'width':w,'height':h,'parts':parts,'defects':defects + early,'decision':'OK' if ok else 'NG',
          'failureReasons':failure_reasons,'ignoredByArea':ignored_by_area,'measurement':measurement,
          'image':base64.b64encode(out).decode(),'operators':[o.get('id') for o in (r.get('operators') or [])],
          'opTimings':op_timings,'features':r.get('_features') or [],'components':r.get('_components') or [],
          'contours':r.get('_contours', 0),'match':r.get('_match'),'shapeMatch':r.get('_shapeMatch'),
          'qrcodes':r.get('_qrcodes') or [],'barcodes':r.get('_barcodes') or [],'barcodeError':r.get('_barcodeError'),
          'annotationError':annotation_error,'operatorErrors':operator_errors,'warnings':warnings,
          'roi':r.get('_roiInfo') or None,'roiInfo':r.get('_roiInfo') or None,
          'dl':dl,'previews':r.get('_stagePreviews') or {}}
`;

  k.runVision = async (image, recipe, options = {}) => {
    const prepared = k.prepareRecipeAI ? k.prepareRecipeAI(recipe) : recipe;
    const inputRecipe = options.previewStages ? { ...prepared, previewStages: true } : prepared;
    const input = VISION_SCRIPT.replace('__INPUT__', JSON.stringify({ image, recipe: inputRecipe }).replace(/\\/g, '\\\\').replace(/'''/g, "\\'\\'\\'"));
    const output = await runPythonWorker(input);
    return typeof output === 'string' ? JSON.parse(output) : output;
  };

  route('post', '/api/vision/preview', async (req, res) => {
    try {
      const recipe = req.body.recipe ? k.normalizeRecipe(req.body.recipe) : k.recipeFor(req.body.recipeId);
      const frame = state.frame;
      const image = req.body.image || frame?.image;
      if (!image) return res.status(409).json({ error: '请先连接相机、拍照或上传图像', code: 'NO_FRAME' });
      const result = await k.runVision(image, recipe, { previewStages: true });
      res.json({ width: result.width, height: result.height, image: result.image, previews: result.previews || {}, opTimings: result.opTimings || [], decision: result.decision });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  route('get', '/api/operators', (_req, res) => res.json({ operators: OPERATORS, categories: [...new Set(OPERATORS.map(o => o.category))], params: PARAM_META }));

  function recipeFor(id) {
    const recipe = db.recipes.find(r => r.id === (id || 'default'));
    if (!recipe) {
      if (!id && db.recipes[0]) return db.recipes[0];
      const e = new Error(`配方不存在：${id || 'default'}，请刷新页面后重新选择`);
      e.status = 409;
      throw e;
    }
    return recipe;
  }
  k.recipeFor = recipeFor;

  function sourceOf(frame, explicit) {
    if (explicit) return explicit;
    if (!frame) return 'api-image';
    if (frame.source === 'sim') return 'simulation';
    if (frame.source === 'camera-mock') return 'camera-mock';
    if (frame.source === 'upload') return 'offline';
    return frame.source || 'unknown';
  }
  k.recordSourceOf = sourceOf;

  route('post', '/api/inspect', async (req, res) => {
    try {
      const recipe = req.body.recipe ? k.normalizeRecipe(req.body.recipe) : recipeFor(req.body.recipeId);
      let frame = null;
      let image = '';
      if (req.body.capture === true) {
        if (!state.camera) return res.status(409).json({ error: '尚未连接相机，无法执行拍照检测。请先连接相机，或使用上传图片检测。', code: 'CAMERA_NOT_CONNECTED' });
        const captured = await k.captureCameraFrame({ warmup: req.body.warmup });
        frame = captured.frame;
        image = frame.image;
      } else if (req.body.image) {
        const norm = k.normalizeImage(req.body.image);
        image = norm.base64;
        if (state.frame.hash === norm.hash) frame = state.frame;
        else frame = { id: null, session: null, image, hash: norm.hash, ext: norm.ext, source: 'api-image', width: norm.dimensions?.width, height: norm.dimensions?.height };
      } else {
        frame = state.frame;
        image = frame?.image || '';
      }
      if (!image) throw new Error('请先拍照、连接工业相机或上传图像');
      if (req.body.expectedFrameSession && frame?.session && req.body.expectedFrameSession !== frame.session) {
        return res.status(409).json({ error: '服务已重启，采集会话已变化；请确认当前画面后重新检测', code: 'FRAME_SESSION_CHANGED', frameId: frame.id, frameSession: frame.session });
      }
      if (req.body.expectedFrameId != null && frame?.id != null && Number(req.body.expectedFrameId) !== Number(frame.id)) {
        return res.status(409).json({ error: `画面已更新（当前帧 #${frame.id}，请求基于 #${req.body.expectedFrameId}），请确认后重新检测`, code: 'FRAME_CHANGED', frameId: frame.id, frameSession: frame.session });
      }
      const options = { frame, trigger: req.body.trigger || (req.body.capture ? 'capture-inspect' : 'manual'), source: sourceOf(frame) };
      const record = recipe.operators?.some(o => o.id === 'yolo')
        ? await k.inspectWithYOLO(image, recipe, options)
        : await k.inspectAndStore(image, recipe, options);
      res.json(record);
    } catch (e) {
      const status = e.status || (/配方不存在|尚未连接|画面已更新/.test(e.message) ? 409 : 400);
      res.status(status).json({ error: e.message, code: e.code || 'INSPECT_FAILED' });
    }
  });

  k.finalizeInspectionRecord = async (result, recipe, options = {}) => {
    const id = crypto.randomUUID();
    const frame = options.frame || null;
    const source = sourceOf(frame, options.source);
    const archiveError = [];
    let file = null;
    if (k.archiveImage) {
      file = k.archiveImage(result.image, id);
      if (!file) archiveError.push('标注图归档失败，请检查 data/images 目录写权限与磁盘空间');
    }
    let rawFile = null;
    if (frame?.image && k.archiveRawImage) {
      rawFile = k.archiveRawImage(frame.image, id, frame.ext || '.jpg');
      if (!rawFile) archiveError.push('原图归档失败');
    }
    const record = {
      id, time: new Date().toISOString(), recipeId: recipe.id, recipe: recipe.name,
      decision: result.decision, count: result.parts.length, defects: result.defects.length,
      ms: options.ms ?? 0, width: result.width, height: result.height,
      image: file ? null : result.image,
      parts: result.parts, defectList: result.defects, failureReasons: result.failureReasons || [],
      measurement: result.measurement || { calibrated: false, unit: 'px' },
      features: result.features || [], components: result.components || [], contours: result.contours || 0,
      operators: result.operators, opTimings: result.opTimings || [], match: result.match || null,
      shapeMatch: result.shapeMatch || null, qrcodes: result.qrcodes || [], barcodes: result.barcodes || [],
      dl: result.dl || null,
      barcodeError: result.barcodeError || null, annotationError: result.annotationError || null,
      operatorErrors: result.operatorErrors || [], roiInfo: result.roiInfo || null, roi: recipe.roi || null,
      pixelScale: result.measurement?.pixelScale ?? null,
      targetUnit: recipe.targetUnit || 'px',
      frameId: frame?.id ?? null, frameSession: frame?.session || null,
      frameHash: frame?.hash || null, frameTime: frame?.time || null,
      frameSource: frame?.source || source, cameraId: frame?.cameraId ?? state.camera?.id ?? null,
      rawFile, trigger: options.trigger || 'manual', source,
      file, archiveError: archiveError.join('；') || null,
      plcError: null, persistError: null
    };
    if (options.yolo) record.yolo = options.yolo;
    state.lastResult = record;
    // 记录直接追加到 data/records/YYYY-MM.jsonl，不再全量重写 db.json。
    try { k.appendRecord(record); } catch (e) {
      record.persistError = e.message;
      state.persistenceError = e.message;
      console.error(`[records] ${e.message}`);
    }
    if (k.plcWriteResult) {
      try { await k.plcWriteResult(result, record); }
      catch (e) {
        record.plcError = e.message;
        state.plc.lastError = e.message;
        if (/timeout|disconnect|ECONN|Not connected|连接/i.test(e.message)) state.plc.connected = false;
      }
    }
    const warnings = [record.persistError, record.plcError, record.archiveError, record.annotationError,
      ...(result.warnings || [])].filter(Boolean);
    if (warnings.length) record.warnings = [...new Set(warnings)];
    return record;
  };

  k.assertCalibrationForFrame = (recipe, frame) => {
    const res = recipe.calibrationResolution;
    if (recipe.calibrated && res && frame?.width && frame?.height &&
        (Number(res.width) !== Number(frame.width) || Number(res.height) !== Number(frame.height))) {
      const e = new Error(`标定分辨率为 ${res.width}×${res.height}，当前图像为 ${frame.width}×${frame.height}；旧标定不能继续输出 mm，请按当前分辨率重新标定或改用 px 判定`);
      e.code = 'CALIBRATION_RESOLUTION_MISMATCH';
      e.status = 409;
      throw e;
    }
  };

  k.inspectAndStore = async (image, recipe, options = {}) => {
    k.assertCalibrationForFrame(recipe, options.frame);
    const t0 = Date.now();
    const result = await k.runVision(image, recipe);
    return k.finalizeInspectionRecord(result, recipe, { ...options, ms: Date.now() - t0 });
  };
};
