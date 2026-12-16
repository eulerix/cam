# vision-forge 算法优化报告（第二轮）

范围：仅算法本身的精度与性能，不改动通信、记录存储、前端与现有共享文件。
基线：`vision-forge-final.zip`，`npm test` 原始结果 31 通过 / 1 跳过；本轮完成后 53 通过 / 1 跳过（新增 22 项算法测试）。

## 1. 结论摘要

| 项目 | 基线（现有参数） | 本轮算法 | 变化 |
|---|---|---|---|
| 单帧检测 640×480（中位数） | 25.33 ms | 10.16 ms | 2.49× |
| 单帧检测 1280×720 | 33.86 ms | 20.96 ms | 1.62× |
| 单帧检测 1920×1080 | 55.31 ms | 38.41 ms | 1.44×（自动 ROI 33.17 ms，1.67×） |
| 分割掩码 IoU（合成零件图） | 0.977 | 0.9996 | +0.023 |
| 低对比度图（背景 150 / 零件 125） | 固定阈值 115 检出 0 个 | 自动阈值检出 3 个 | 漏检 → 全检 |
| 模板匹配 1280×720（OpenCV） | 全幅 15.10 ms | ROI 0.42 ms | 36× |
| 模板匹配（纯 JS，320×240） | 全量 136.88 ms | 金字塔 13.68 ms | 10×，定位误差 0 px |
| ONNX 推理 640×480 | 94.33 ms | 60.39 ms | 1.56× |
| ONNX 推理 1280×720 | 100.20 ms | 55.53 ms | 1.80× |
| 条码单字符误读（500 次模拟） | 恢复 0% / 错码 0% | 恢复 99.4% / 错码 0% | 不再需要人工重扫 |
| 条码邻位互换 | 恢复 0% / 错码 9.8% | 恢复 76.8% / 错码 2.4% | 错码率降至 1/4 |

错码率是产线最敏感的指标：**任何“猜测式修复”都必须先通过校验位与多数票双重确认**，宁可判不可信也不改码。

## 2. 环境与基准方法

- Node.js 22.23.4；Python 3.13.5；opencv-python-headless 4.13.0.92；numpy 2.5.3；onnxruntime 1.26.0；5 vCPU 容器。
- 基线直接调用 `modules/vision.js` 的 `runVision` 与 `modules/onnx.js` 的 `runYOLOOnnx`（通过桩内核注入常驻 Python worker），不是复制一份参数近似；优化侧调用 `modules/algo`。
- 每个配置预热 1 次后重复 7 次取中位数；合成帧为 3 个圆形零件 + 高斯噪声 + JPEG(90)，另生成真值掩码用于 IoU。
- IoU 评估放在计时循环之外，避免把基准自身开销算入算法耗时。
- 容器为共享虚拟化环境，单次测量波动约 ±20%，结论以同轮相对比较为准；完整数据见 `docs/algo-bench.json`。

复现：

```bash
# Python 依赖需可被 python 导入；本环境安装在 /workspace/pylibs
PYTHONPATH=/workspace/pylibs node scripts/bench-algo.mjs --reps=7
PYTHONPATH=/workspace/pylibs npm test
```

## 3. 改动文件清单（全部为新增，未修改共享文件）

| 文件 | 作用 |
|---|---|
| `modules/algo/config.js` | 参数默认值、范围校验、逐项说明（UI/报告可直接引用） |
| `modules/algo/roi.js` | ROI 裁剪/外扩/对齐、投影包围盒、自动 ROI、坐标映射 |
| `modules/algo/threshold.js` | Otsu/Triangle/Isodata、双峰系数判据、自适应窗口、Canny 自适应阈值 |
| `modules/algo/morphology.js` | 结构元生成、奇偶/上限收敛、开闭计划、按目标尺寸限核 |
| `modules/algo/template.js` | 纯 JS ZNCC 模板匹配（金字塔粗定位 + 亚像素 + NMS） |
| `modules/algo/barcode.js` | EAN/UPC/Code39 校验位、修复候选、多帧投票合并 |
| `modules/algo/pipeline.js` | 两阶段检测流水线（分析 → 决策 → 执行）与 Python 脚本 |
| `modules/algo/infer.js` | ONNX 优化推理（会话持久缓存、warmup、线程数、ROI、numpy letterbox） |
| `modules/algo/runtime.js` | 常驻/一次性 Python 执行器 |
| `modules/algo/index.js` | 统一导出、算法适用性清单、可选内核注册 `register(k)` |
| `scripts/bench-algo.mjs` | 基准脚本，输出 `docs/algo-bench.json` |
| `test/algo-core.test.mjs` | 15 项纯 JS 算法测试 |
| `test/algo-pipeline.test.mjs` | 7 项流水线集成测试 |
| `docs/algo-report.md` | 本报告 |
| `docs/algo-bench.json` | 基准原始数据（含逐阶段耗时、IoU、条码统计） |

## 4. 算法模块与关键改动

### 4.1 ROI 预处理（roi.js）

- `resolveRoi`：宽/高为 0 视为全图（沿用现有语义），越界自动裁剪；外扩与对齐在裁剪后执行；裁剪后小于最小边长时显式回退全图并返回 warning，避免 Python 侧静默处理成 1×1。
- `autoRoi`：灰度直方图 → Otsu/Triangle → 反相掩码 → 行/列投影，按“投影计数低于短边 0.5%”剔除零星噪点后求包围盒。
- `offsetPoint/offsetRect`：ROI 内结果映射回全图坐标。

适用：工件位置相对稳定、背景占比大。限制：自动 ROI 依赖前景对比度，背景纹理丰富或工件贴边时可能裁掉目标；不支持旋转 ROI。

### 4.2 阈值与边缘（threshold.js）

- Otsu 返回 `eta = 类间方差/总方差`，但单峰高斯直方图的 eta 也有 0.6，单看 eta 会误判。因此引入双峰系数 `BC=(偏度²+1)/(超额峰度+3)`：高斯≈0.33、双峰≈1，默认阈值 0.55；只有 `eta≥0.35 且 BC≥0.55` 才用 Otsu，否则退 Triangle。
- 对比度低于 12 时直接退化为中值阈值并返回 warning，不再输出“全黑/全白”结果却不告警。
- `adaptiveBlockSize`：奇数、≥3、不超过图像短边（避免 OpenCV 直接抛错）。
- `autoCannyThresholds`：以 Scharr 梯度幅值中位数为基准推导高低阈值，替代写死的 50/150。

适用/限制：Otsu 适合均匀光照下的双峰场景；Triangle 适合单峰偏斜（弱对比、亮背景主导）；自适应阈值适合光照渐变，但纯色区域会放大噪声。

### 4.3 形态学（morphology.js）

- 结构元支持 rect/ellipse/cross；核尺寸强制奇数且上限 63；迭代次数受 `maxIterations` 约束；`clampKsizeToTarget` 保证核不大于目标短边一半。

### 4.4 模板匹配（template.js）

- 纯 JS ZNCC：用模板像素和/平方和做归一化，天然抵消整体亮度与对比度线性变化。
- 金字塔：先 1/2 降采样搜索取前 K 个候选，再在全分辨率候选窗口内精修；亚像素用抛物线拟合峰值；多点按 NMS 半径去重。
- 实测 320×240、32×32 模板：评估次数从 60401 降到 1214，耗时 136.88→13.68 ms，定位误差 0 px。
- 纹理方差≈0 的模板直接拒绝，避免“任何位置都 0.99”的假阳性。

限制：不支持旋转与明显缩放；遮挡超过约 30% 会显著降分；大图全幅搜索仍建议先 ROI。

### 4.5 条码容错（barcode.js）

- `validate`：EAN-13/EAN-8/UPC-A 按 3/1 权重校验；Code39 按 mod-43 校验；Code128 文本层无法复核（返回 `valid:null`）。
- `repair`：枚举单字符替换与相邻互换，仅保留校验通过的候选，并标记 `ambiguous`。
- `consolidate`：先按文本分组投票；只有“达到多数票、且最高候选票数严格大于次高”时才采信修复，否则保留原码并判不可信。
- 关键教训：EAN-13 单字符误读通常存在多组“校验位合法”的修复解，**单次解码绝不能改码**。500 次模拟中，盲目修复恢复 5.2%、错码 94.8%；多数票修复恢复 99.4%、错码 0%。
- 邻位互换存在“交换后校验位仍合法”的情况，文本层不可检测；3 次解码投票后恢复 76.8%、错码 2.4%（基线错码 9.8%）。

限制：不解码图像本身（依赖 pyzbar/libzbar）；Code128 需依赖多次解码一致性；修复只在单位误读可解时启用。

### 4.6 检测流水线（pipeline.js）

两阶段设计：

1. `analyze`：一次解码后输出直方图、梯度中位数、Otsu 参考值、前景包围盒，并把解码后的图像按 `imageKey` 缓存在 Python 进程内（最多 2 帧）；
2. JS `resolvePlan`：用可单测的纯函数决定 ROI、阈值方式与数值、形态学计划、Canny 阈值；
3. `execute`：按计划裁剪 ROI、滤波、阈值、形态学、轮廓测量、模板匹配、条码解码，输出逐阶段耗时；`imageKey` 命中时不再重复解码或传输图像。

相比现有实现：阈值不再固定 115，ROI 先裁剪再处理，所有参数显式校验；同一帧只解码一次。代价是多一次进程往返（640×480 约 3 ms，1920×1080 约 6 ms），已计入表中。

### 4.7 ONNX 推理（infer.js）

- **修复会话缓存失效**：现有 `modules/onnx.js` 用 `globals().setdefault('_onnx_sessions', ...)`，但 core 的 worker 每个请求都用新的 `scope` 执行 `exec(script, scope)`，`globals()` 即该 scope，缓存每帧丢失，导致每帧重建 ORT 会话（本环境约 70–90 ms）。优化版把缓存挂在 `__main__` 上，稳态 `session` 阶段约 0.03 ms。
- 首次创建后执行一次 warmup；`intra_op_num_threads` 可配置（本机 5 vCPU 时 4 线程最优，默认自动）。
- letterbox 用 numpy 切片完成，下行缩放用 `INTER_AREA`；支持 ROI 推理。
- 实测 640×480 1.56×、1280×720 1.80×；检出结果与基线一致（640×480 均为 0 个；1280×720 均为 3 个 `frisbee`）。
- ROI 推理对**固定 640 输入**的模型没有收益（小 ROI 会被上采样回 640，计算量不变，实测 0.83–0.91×），只有模型输入小于图像或需要跳过大图预处理时才有意义。这一点在报告中如实保留，避免误导。

## 5. 逐阶段耗时（1920×1080，中位数）

| 阶段 | 基线 | 算法 |
|---|---|---|
| 解码 | 含在总耗时 | 26.27 ms（analyze，含解码+降采样+统计） |
| 预处理 | — | 1.46 ms |
| 阈值 | 0.11 ms（固定 115） | 0.14 ms |
| 形态学 | 1.00 ms | 1.32 ms |
| 检测/测量 | 0.59 ms | 0.96 ms |
| 标注 + JPEG 编码 | 含在总耗时 | 默认关闭（产线可关闭） |
| Python 侧合计 | — | 30.41 ms |
| 端到端（含 IPC） | 55.31 ms | 38.41 ms |

说明：基线 `opTimings` 只统计算子本身（合计 1.7 ms），端到端 55.31 ms 主要花在解码、标注绘制与 JPEG 编码；算法侧把标注改为可选项，并在 ROI 上处理，因此端到端更快。

## 6. 接入 `modules/vision.js` 的具体建议（本任务未直接修改）

前提：先由主线把 `algo` 加入模块加载列表（`core.js` 第 490 行 `MODULES` 默认值，或 `index.js` 加载后显式 `require('./modules/algo')(kernel)`），使 `k.algo` 可用。若暂不改 core，可在 `modules/vision.js` 顶部直接 `require('./algo')` 并自行创建 runner。

1. **`modules/vision.js` → `k.runVision`（第 366–371 行）**
   建议改为“配方开关 + 回退”：
   ```js
   k.runVision = async (image, recipe, options = {}) => {
     if (recipe?.algo?.enabled !== false && k.algo) {
       const result = await k.algo.pipeline.run(image, {
         recipe,
         config: recipe.algo || {},
         templateImage: k.resolveTemplateImage?.(recipe),
         decodeBarcode: recipe.operators?.some(o => o.id === 'barcode'),
         annotate: false
       });
       return k.toLegacyVisionResult(result, recipe); // 结果字段对齐现有记录结构
     }
     // 现有 VISION_SCRIPT 路径保持不变，便于灰度回退
   };
   ```
   建议先把新路径用于 `/api/vision/preview`，与旧路径并行比对 1–2 周再切主检测。

2. **`modules/vision.js` → `OPERATORS` / `PARAM_META`（第 5–47 行）**
   - `threshold` 增加 `method: auto|otsu|triangle|fixed|adaptive`、`minBimodality`；
   - `adaptive` 的 `blockSize` 由 `adaptiveBlockSize(roi.width, roi.height, value)` 计算，不再直接传界面值；
   - 新增 `autoThreshold`（bool）、`autoRoi`（bool）、`roiPadding`、`templatePyramid`、`barcodeMinConfidence` 等参数，默认值取 `modules/algo/config.js` 的 `DEFAULT_CONFIG`；
   - `PARAM_META` 可直接由 `describeParams()` 生成，避免两处维护。

3. **`modules/vision.js` → `VISION_SCRIPT.mask_for`**
   - 默认算子（第 72 行）不要再用 `threshold 115`：改为由 JS 侧传入 `plan.threshold.value`；
   - `threshold/otsu/adaptive` 分支（第 121–129 行）使用 `plan.threshold`，并在 ROI 裁剪后的灰度图上计算；
   - 形态学分支（第 137–143 行）使用 `plan.morphology.steps`（已保证奇数核与迭代上限）；
   - `template` 分支（第 203–213 行）：先在全图用 `algo.template.match` 粗定位，再在候选 ROI 上 `matchTemplate`，可把 15 ms 降到 0.5 ms 量级；`templateFile` 的解析逻辑保持不动；
   - `barcode` 分支（第 246–255 行）：把 `_barcodes` 原始列表交给 `algo.barcode.consolidate`，记录里同时保留 `rawDecodes` 与 `consensus`，便于追溯；
   - 记录结构（`finalizeInspectionRecord`，第 445–500 行）建议增加 `algoPlan`、`stageMs`、`barcodeConsensus` 三个字段；不改动记录存储代码即可透传。

4. **`modules/onnx.js` → `INFER_SCRIPT` 会话缓存（第 26–28 行）与 `runYOLOOnnx`（第 80–97 行）**
   - 把 `globals().setdefault('_onnx_sessions', {})` 改为 `__main__` 属性缓存（参考 `modules/algo/infer.js`），否则每帧重建会话；
   - `runYOLOOnnx` 增加 `warmup`、`threads` 参数；首次调用后执行一次空跑；
   - 可选：`opts.roi` 传入自动 ROI；但对固定 640 输入模型不要期待加速（实测 0.83–0.91×）。

5. **配方字段建议（新字段，旧配方无该字段时走原逻辑）**
   ```json
   {
     "algo": {
       "enabled": true,
       "threshold": { "method": "auto", "auto": { "minBimodality": 0.55 } },
       "preprocess": { "roi": { "auto": true, "padding": 8 } },
       "morphology": { "openKsize": 3, "closeKsize": 5, "shape": "ellipse" },
       "template": { "threshold": 0.8, "pyramid": true },
       "barcode": { "enabled": true, "minConfidence": 0.6, "repair": true }
     }
   }
   ```

6. **界面提示（只给建议，不改前端）**
   - 把 `OPERATOR_INFO` 的 `applies/limits` 显示在算子参数旁，特别是“模板不支持旋转”“Code128 无法文本层校验”“自动 ROI 可能裁掉贴边目标”；
   - 当 `warnings` 非空（低对比度、ROI 回退、条码不可信）时在结果区显示橙色提示，而不是只写日志。

## 7. 测试与验证

- `npm test`：54 项，53 通过 / 1 跳过（跳过项为未安装 ultralytics 的 `.pt` 推理，与基线一致）。
- 新增 `test/algo-core.test.mjs`（15 项）：参数校验、ROI 裁剪/投影/自动 ROI、Otsu/Triangle/双峰系数、自适应窗口、Canny 阈值、结构元、模板匹配精度/多目标/拒识、条码校验/修复/投票。
- 新增 `test/algo-pipeline.test.mjs`（7 项）：标准场景 3 目标 OK；低对比度自动阈值 3 个 vs 固定 115 的 0 个；光照渐变自适应 3 个；自动 ROI 坐标映射正确；模板匹配命中 (120,120)；目标尺寸不符判 NG；未标定却按 mm 判定时报错。
- 算法测试总耗时约 0.8 s（常驻 worker），不影响原有 38 s 测试基线。

## 8. 已知限制与后续建议

1. 自动 ROI 仅基于 Otsu + 投影，背景复杂时会裁错；建议后续加“ROI 面积/前景占比合理性”二次校验，或允许配方给出 ROI 容差。
2. 模板匹配为平移搜索，不支持旋转/缩放；若产线有角度变化，需增加多角度模板或改用特征点（ORB）方案。
3. ONNX ROI 对固定输入尺寸模型无收益；如现场需要 ROI 提速，应导出更小 `imgsz` 的模型。
4. 条码图像解码仍依赖 pyzbar/libzbar；未安装时 `barcodeError` 会明确返回，不会静默成功。
5. 两阶段流水线多一次 IPC（640×480 约 3 ms）；若追求极致节拍，可把 `analyze` 的直方图统计并入 `execute`，用 JS 传入“粗阈值候选”再在 Python 内择优，减少一次往返。
6. 基准使用合成图与共享容器，绝对毫秒数会随硬件变化；报告中的加速比与 IoU 才是可迁移结论。正式验收应在目标工控机上用真实工件复测。
