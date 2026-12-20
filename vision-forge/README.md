# 视觉检测工作台

中文工业视觉检测软件：相机采图 → 算子流程 → 尺寸/缺陷判定 → 记录与原图追溯 → 通讯输出。

## 环境要求

| 组件 | 要求 | 说明 |
|---|---|---|
| Node.js | >= 22 | 运行时与测试 |
| Python | >= 3.10（当前验证 3.13） | OpenCV 检测、仿真图、ONNX 推理都走 Python |
| Python 包 | `pip install -r requirements.txt` | opencv、numpy、onnxruntime、pillow |
| 中文字体 | 可选 | 标注图中的中文判定文字需要 CJK 字体（Windows 用自带微软雅黑；Linux 装 `fonts-noto-cjk`） |

Python 解释器默认取 PATH 里的 `python`，可用 `VF_PYTHON` 指定绝对路径（Windows 常见 `py` 或 `python.exe`）。
Linux 建议在虚拟环境内安装依赖，并把该虚拟环境的 `bin` 放到 PATH 前面：

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
```

启动后访问 `GET /api/health` 可看到逐项自检结果；缺依赖时界面顶部会出现橙色告警条，而不是让检测静默失败。

## 启动

```bash
npm install
npm start
```

默认监听 `0.0.0.0:3000`（局域网可访问），控制台会打印本机地址。仅本机调试时用 `VF_BIND_LOCAL=1 npm start`。

测试不需要先启动服务：

```bash
npm test
```

测试使用随机端口和系统临时数据库，不会读写或清空 `data/db.json`。

## 局域网访问与登录

服务默认对局域网开放，所有页面与接口（除登录页、`/api/login`、`/api/health`）都需要登录。

- 首次启动会自动生成管理员口令，打印在控制台并写入 `data/auth.txt`，登录后请及时修改并删除该文件。
- 也可用环境变量指定账号口令：`VF_ADMIN_USER`（默认 `admin`）、`VF_ADMIN_PASSWORD`。
- 会话使用 HttpOnly 签名 Cookie，默认 8 小时滑动过期，可调 `VF_SESSION_HOURS`（1–72）。
- 连续 5 次口令错误锁定该来源 IP 60 秒。
- 校验 `Host` 头，只接受 localhost、IP 直连与 `VF_HOST_NAMES` 里显式列出的域名（防 DNS 重绑定）。
- 临时关闭鉴权仅用于隔离调试：`VF_AUTH=0`。

界面右上角「退出登录」可清除会话。

## 界面

- 左栏：图像源、算子流程、结果输出、检测/连续执行。
- 中央：实时画面、判定、测量统计、检测记录/统计/仿真页签。
- 右栏：工业相机、算子参数、判定与标定、智能识别（YOLO/ONNX）、可编程控制器通讯。
- 所有工程参数集中在右侧；检测记录点击行可查看标注图、原始图、帧号/帧哈希、来源和每个目标的测量值。

## 相机

仅支持 OpenCV 采集后端（Windows 优先 DirectShow，打不开再试 Media Foundation；Linux 为 V4L2）。网页摄像头（`getUserMedia`）暂未实现。

1. 点击「扫描」。只有实际能读到画面的设备会进入可用列表；能打开但不能读帧的设备会单独列出原因。
2. 选择设备和采集后端。Windows 优先尝试 DirectShow；若打不开或读不到帧，再试 Media Foundation。
3. 点击「连接工业相机」。相机在连接期间保持同一句柄，连续预览使用一次采集、多页面共享的 JPEG 流。
4. 曝光、增益、分辨率可在右侧下发并回读；不支持或未生效的参数会明确标出，不视为成功。
5. 工业相机厂商 SDK、GigE/USB3 Vision 硬触发和真实 IO 仍需按硬件接入；当前 OpenCV 路径不等于已完成厂商 SDK 触发。

采集失败不会用旧帧冒充新照片。断开/重连会清理预览流和暂停标记。

## 帧身份与自动执行

每次手动拍照、上传、生成仿真图都会分配：

- 递增帧号 `frameId` 与本次服务采集会话 `frameSession`；
- 原图 SHA-256 `frameHash`；
- 来源 `camera` / `upload` / `sim` / `api-image`；
- 相机编号、时间、分辨率。

检测记录保存这些字段，并同时归档标注图与原始图。自动运行串行执行，同一帧不会重复计数；相机模式每轮实际采集新帧，离线模式只处理尚未检测的新帧。连续失败 5 次自动停止。

## 标定与单位

- 未启用可信标定时，只输出像素值 `px`，不输出毫米数值。
- 旧配方的 `pixelScale` 仅保留为参考；没有明确启用标定时不会当成 `mm/px`。
- 两点标定：填入像素距离和真实毫米距离，计算并保存标定档案。
- 首次从 `px` 切到 `mm` 时，主目标直径与公差会按当前比例换算，请核对后保存。
- 标定绑定分辨率；图像分辨率变化后拒绝沿用旧标定输出毫米结果。
- 算子自身的目标值默认按 `px` 解释；只有显式设置 `targetUnit=mm` 且标定有效时才按毫米判定。

## AI 推理

- 默认走 ONNX：`data/models/yolov8n.onnx` + `yolov8n.json`（类别名），只需要 onnxruntime，不依赖 torch。
- `.pt` 推理需要额外安装 `ultralytics`（体积大，建议离线包安装）。模型只从 `data/models` 解析，离线环境不会自动联网下载；找不到文件会返回明确错误。
- 界面「智能识别」中：`识别当前图` 走 `.pt`，`快速推理` 走 ONNX，`导出 ONNX` 需要 ultralytics。

## 数据集与分类训练

打开「工具 → 数据集与分类训练」完成导入、标注、训练和模型发布；界面支持深色/浅色主题，1366 与 1024 宽度均可用。

1. **建立数据集**：新建数据集后自带 `OK` / `NG` 两个类别，可增删改类别名称与颜色。
2. **导入原图**：支持本地多选、文件夹导入（浏览器 `webkitdirectory`）和从历史记录导入原图；同一数据集内按 SHA-256 去重。
3. **标注**：勾选一张或多张图片后点击类别即完成单张/批量标注；支持只看未标注、按来源筛选、清除标注和进度统计。
4. **训练**：选择 2 个以上有标注的类别，设置验证集比例/轮数/输入尺寸。训练使用 numpy + OpenCV 的 softmax 回归，不联网下载模型或权重；界面实时显示轮次、loss、训练/验证准确率，结束后显示混淆矩阵与各类别指标。
5. **模型管理**：训练完成自动注册到 `data/models/registry.json` 并发布。支持多版本、发布任意历史版本、回滚上一版、导出/下载 ONNX。导出同时保留同名 `.json`（类别、输入尺寸、预处理）。
6. **流程推理**：算子库「AI 检测 → 深度学习分类」选择已发布模型，设置置信度阈值与输出方式：
   - `OK / NG`：类别名称为 `OK`（或算子中填写的「OK 类别」）视为通过，其余类别判为 NG；
   - `仅输出类别`：输出类别与置信度，低于阈值时按失败处理；
   - 分类结果参与流程判定，并写入检测记录的 `dl` 字段；纯分类流程不要求检测到轮廓目标，测量/定位算子仍保留否决权。

主要接口：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET/POST` | `/api/datasets` | 数据集列表 / 新建 |
| `PATCH/DELETE` | `/api/datasets/:id` | 重命名 / 删除 |
| `POST` | `/api/datasets/:id/images` | 本地或文件夹图片（Base64 分批） |
| `POST` | `/api/datasets/:id/from-records` | 从历史记录导入原图 |
| `POST` | `/api/datasets/:id/annotate` | 单张/批量标注 |
| `POST/PATCH/DELETE` | `/api/datasets/:id/categories[/:cid]` | 类别维护 |
| `POST` | `/api/ai/train` | 启动训练，返回 202 与任务号 |
| `GET` | `/api/ai/train/:id` | 训练进度、准确率、混淆矩阵 |
| `GET` | `/api/ai/models` | 分类模型与版本列表 |
| `POST` | `/api/ai/models/:id/publish` / `rollback` | 发布指定版本 / 回滚上一版 |
| `POST` | `/api/ai/models/:id/export` | 导出 ONNX 到 `data/models/exports` |

测试：`VF_PYTHON=$PWD/.venv/bin/python node --test test/dataset-training.test.mjs` 覆盖导入 → 标注 → 训练 → 发布/回滚 → 流程推理 → 历史原图导入，并校验缺模型等错误会明确返回。

## 数据目录与隔离

- `data/db.json`：方案、标定档案、相机源、`meta`（记录已不再写入这里）。
- `data/records/YYYY-MM.jsonl`：检测记录按月份追加，每次检测只追加单行。
- `data/records/index.json`：记录聚合索引（总数、OK/NG、缺陷数、按天/按方案），统计与趋势用它，避免每次全量扫描。
- `data/images/`：标注图与原始图。
- `data/templates/`：模板图。
- `data/models/`：YOLO 与分类模型；`registry.json` 记录分类模型版本、指标与发布状态。
- `data/datasets/<id>/`：数据集索引 `dataset.json` 与图片原文件。
- `data/train-jobs/`：训练时临时清单（结束后删除）。
- `data/auth.json`、`data/auth.txt`：登录口令与签名密钥（600 权限）。
- `data/db.json.bak-*`：历史记录迁移前的自动备份。

记录查询默认只读最近 `VF_RECORD_WINDOW`（默认 2000）条的内存窗口，更早的数据按月分片文件倒序读取；CSV 导出走流式写出。

记录迁移与校验：

```bash
node scripts/verify-records.mjs            # 校验分片行数、索引聚合、db.json 是否已瘦身
```

可用环境变量：

| 变量 | 用途 |
|---|---|
| `PORT` | 服务端口，默认 `3000` |
| `VF_HOST` | 监听地址，默认 `0.0.0.0` |
| `VF_BIND_LOCAL=1` | 只监听 `127.0.0.1`（调试用） |
| `VF_AUTH=0` | 关闭鉴权（仅隔离调试） |
| `VF_ADMIN_USER` / `VF_ADMIN_PASSWORD` | 指定管理员账号口令 |
| `VF_SESSION_HOURS` | 会话有效期，默认 8 |
| `VF_HOST_NAMES` | 额外放行的 Host 域名，逗号分隔 |
| `VF_DATA_DIR` | 覆盖数据目录；测试用临时目录 |
| `VF_RECORD_WINDOW` | 内存记录窗口条数，默认 2000 |
| `VF_PYTHON` | Python 可执行文件，默认 `python` |
| `VF_MODULES` | 逗号分隔的功能模块列表 |
| `VF_ENABLE_MOCK_CAMERA=1` | 仅测试环境启用虚拟相机 |
| `VF_PLC_HOST` / `VF_PLC_PORT` | PLC 地址与端口，默认 `127.0.0.1:502` |
| `VF_PLC_UNIT_ID` | Modbus 站号，默认 `1` |
| `VF_PLC_TIMEOUT_MS` / `VF_PLC_CONNECT_TIMEOUT_MS` | 响应超时 / 连接超时（毫秒） |
| `VF_PLC_RETRIES` / `VF_PLC_RETRY_DELAY_MS` | 失败重试次数与重试间隔 |
| `VF_PLC_RECONNECT` / `VF_PLC_RECONNECT_MIN_MS` / `VF_PLC_RECONNECT_MAX_MS` | 自动重连开关与退避区间 |
| `VF_PLC_AUTO_CONNECT=1` | 服务启动后按已保存配置自动连接 PLC |

配置写入使用临时文件 + 原子替换。保存、归档、通讯异常会写入记录警告并显示在界面，不会静默成功。

## 主要接口

| 功能 | 接口 |
|---|---|
| 运行自检 | `GET /api/health`（免登录） |
| 登录 / 退出 | `POST /api/login`、`POST /api/logout` |
| 当前帧 / 上传帧 | `GET/POST /api/frame` |
| 工业相机扫描/连接/断开 | `GET /api/cameras`、`POST /api/camera/connect`、`POST /api/camera/disconnect` |
| 拍照 / 连续预览 / 参数 | `POST /api/capture`、`GET /api/camera/stream`、`POST /api/camera/settings` |
| 检测 | `POST /api/inspect`，支持 `capture:true`、`expectedFrameId`、`expectedFrameSession` |
| 自动执行 | `POST /api/auto/start`、`POST /api/auto/stop`、`GET /api/auto/status` |
| 方案与标定 | `GET/POST /api/recipes`、`POST /api/calibration/pixel-scale`、`GET /api/calibrations` |
| 记录 | `GET /api/records`、`GET /api/records/:id`、`GET /api/records.csv`、`GET /api/records.json`、`GET /api/stats` |
| 图像 | `GET /api/images/:file` |
| 通讯 | `POST /api/plc/connect`、`POST /api/plc/config`、`POST /api/plc/disconnect`、`GET /api/plc/status`、`GET /api/plc/read`、`POST /api/plc/write` |

## PLC 通讯（Modbus TCP）

通讯链路实现在 `modules/plc.js` 与 `modules/comm/modbus-link.js`，只使用现有依赖 `modbus-serial`，不引入外部服务。

- 配置项：主机、端口、站号（0-255）、响应超时、连接超时、重试次数、重试间隔、自动重连开关与退避区间。
- 输出地址：`coilOk`（OK 线圈）、`coilNg`（NG 线圈）、`regCount`（零件数寄存器），默认 `0/1/2`，通过 `POST /api/plc/connect` 的 `mapping` 或 `POST /api/plc/config` 修改，保存到 `data/db.json` 的 `meta.plcMapping`；通讯参数保存到 `meta.plcConfig`。
- 断线处理：对端关闭、网络错误或请求超时会标记链路断开，按指数退避自动重连；读/写请求在重试前会先恢复连接。`POST /api/plc/disconnect` 为人工断开，会停止自动重连。
- 状态上报：`GET /api/plc/status` 返回 `connected`、`status`（`idle/connecting/connected/disconnected/reconnecting`）、`lastError`、`lastErrorAt`、`lastConnectedAt`、`lastSuccessAt`、`nextReconnectAt`、`reconnectAttempts`、`stats`（连接/重连/请求/重试/超时计数）以及当前 `mapping` 和通讯参数。
- 读写接口：`GET /api/plc/read` 支持 `area=holding|input|coil`；`POST /api/plc/write` 支持 `area=register|coil`。非法站号、地址、超时或重试参数直接返回 400，不会写入 PLC。
- 无真实 PLC 时可用 `test/helpers/modbus-slave.mjs` 的最小 Modbus TCP 从站验证读写、超时重试与断线重连（见 `test/plc.test.mjs`），或使用现有仿真模块的虚拟 PLC 检查输出记录。

## 验证证据

`evidence/20261216-camera-chain/` 保存上一轮接口/全量测试日志、真实相机拍照结果和页面截图。测试使用合成图验证测量链路，不能替代真实产线光源、镜头、硬触发和 PLC 现场验收。

## 算法模块（algo）

`modules/algo/` 提供可独立测试的算法内核：ROI 预处理、阈值（Otsu / Triangle / 自适应）、形态学、Canny 自适应边缘、ZNCC 模板匹配、条码校验与容错。默认随内核加载（`VF_MODULES` 末位 `algo`），可用 `VF_MODULES` 关闭。

- 接口：`GET /api/algo/params`（默认参数、参数元数据、算子适用场景）、`POST /api/algo/inspect`（对当前帧或传入图像执行算法流水线）。
- 算法适用场景与限制、基准结论见 `docs/algo-report.md`，基准数据见 `docs/algo-bench.json`，压测脚本 `node scripts/bench-algo.mjs`。
- 纯 JS 单测不依赖 Python：`test/algo-core.test.mjs`、`test/algo-pipeline.test.mjs`。

## 镜头调焦

- `GET /api/camera/focus`：返回 `{supported, focus|actual, min?, max?, step?, autofocus?, message?}`；不支持时 HTTP 200 + `{supported:false, reason}`。
- `POST /api/camera/focus`：`{focus:number}` 设定，`{autofocus:true}` 触发一次自动对焦，返回实际回读值。
- 未连接相机返回 409；前端在「镜头调焦」模块内直接显示原因并禁用控件。

## 并行交付合并说明

本版本合并了通讯（PLC）、视觉采集、算法内核、前端四条并行交付：

- 同名文件以对应方向的交付版本为准：`modules/plc.js` + `modules/comm/` 取通讯线；`modules/acquire.js`、`vision.js`、`ai.js`、`onnx.js` 取视觉线；`public/*` 取前端线；`modules/algo/` 取算法线。
- `core.js` 增加目录式模块加载与 `register(k)` 导出支持，并把 `algo` 加入默认模块列表。
- `README.md` 以通讯线版本为基线，补入算法模块、调焦接口与合并说明。
- 前端交互细节见 `FRONTEND-NOTES.md`。
