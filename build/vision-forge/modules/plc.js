// PLC 模块：Modbus TCP 连接、读写、检测结果自动写入。
// 链路能力（超时/重试/断线重连/状态）由 modules/comm/modbus-link.js 提供。
module.exports = (k) => {
  const { route, state } = k;
  const ModbusRTU = require('modbus-serial');
  const { ModbusLink, DEFAULTS, normalizeConfig, normalizeMapping } = require('./comm/modbus-link');

  const DEFAULT_MAPPING = { coilOk: 0, coilNg: 1, regCount: 2 };

  // 输出地址可配置：默认 OK 线圈 0、NG 线圈 1、零件数寄存器 2；改过会存进 db.meta.plcMapping。
  const mapping = () => {
    try { return normalizeMapping(k.db.meta?.plcMapping || {}, DEFAULT_MAPPING); }
    catch { return { ...DEFAULT_MAPPING }; }
  };
  k.plcMapping = mapping;

  // 环境变量作为首次启动默认值；数据库里保存的配置优先于环境变量。
  const envInt = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    return Number.isInteger(value) ? value : fallback;
  };
  const envDefaults = {
    host: process.env.VF_PLC_HOST || DEFAULTS.host,
    port: envInt('VF_PLC_PORT', DEFAULTS.port),
    unitId: envInt('VF_PLC_UNIT_ID', DEFAULTS.unitId),
    timeoutMs: envInt('VF_PLC_TIMEOUT_MS', DEFAULTS.timeoutMs),
    connectTimeoutMs: envInt('VF_PLC_CONNECT_TIMEOUT_MS', DEFAULTS.connectTimeoutMs),
    retries: envInt('VF_PLC_RETRIES', DEFAULTS.retries),
    retryDelayMs: envInt('VF_PLC_RETRY_DELAY_MS', DEFAULTS.retryDelayMs),
    reconnect: {
      enabled: process.env.VF_PLC_RECONNECT === undefined || process.env.VF_PLC_RECONNECT === ''
        ? DEFAULTS.reconnect.enabled
        : ['1', 'true', 'on', 'yes'].includes(String(process.env.VF_PLC_RECONNECT).toLowerCase()),
      minDelayMs: envInt('VF_PLC_RECONNECT_MIN_MS', DEFAULTS.reconnect.minDelayMs),
      maxDelayMs: envInt('VF_PLC_RECONNECT_MAX_MS', DEFAULTS.reconnect.maxDelayMs)
    }
  };

  let initialConfig = { ...DEFAULTS, reconnect: { ...DEFAULTS.reconnect } };
  try { initialConfig = normalizeConfig(envDefaults, DEFAULTS); }
  catch (e) { console.warn(`[plc] 环境变量配置无效，已使用默认值：${e.message}`); }
  try {
    if (k.db.meta?.plcConfig) initialConfig = normalizeConfig(k.db.meta.plcConfig, initialConfig);
  } catch (e) { console.warn(`[plc] 已保存的通讯配置无效，已忽略：${e.message}`); }

  const link = new ModbusLink({ ModbusRTU, mapping, logger: message => console.warn(`[plc] ${message}`) });
  link.setConfig(initialConfig);

  // 把链路状态同步到共享 state.plc，保持既有接口（/api/state、仿真模块）字段不变。
  const syncState = () => {
    const snapshot = link.snapshot(mapping());
    Object.assign(state.plc, {
      client: link.client,
      connected: snapshot.connected,
      host: snapshot.host,
      port: snapshot.port,
      unitId: snapshot.unitId,
      status: snapshot.status,
      lastError: snapshot.lastError,
      lastErrorAt: snapshot.lastErrorAt,
      lastConnectedAt: snapshot.lastConnectedAt,
      lastDisconnectedAt: snapshot.lastDisconnectedAt,
      lastSuccessAt: snapshot.lastSuccessAt,
      reconnectAttempts: snapshot.reconnectAttempts,
      nextReconnectAt: snapshot.nextReconnectAt,
      stats: snapshot.stats
    });
    return snapshot;
  };
  link.subscribe(syncState);
  syncState();

  const persistComm = ({ config, mapping: nextMapping } = {}) => {
    try {
      k.db.meta = k.db.meta || {};
      if (nextMapping) k.db.meta.plcMapping = nextMapping;
      if (config) k.db.meta.plcConfig = config;
      k.persist();
    } catch (e) {
      console.warn(`[plc] 通讯配置保存失败（本次连接仍继续）：${e.message}`);
    }
  };

  // 检测流水线回调：OK/NG 线圈 + 零件数寄存器；失败会抛出，由 vision 记入记录警告。
  k.plcWriteResult = async (result) => {
    syncState();
    if (!link.connected) return;
    try {
      return await link.writeResult(result);
    } finally {
      syncState();
    }
  };

  route('get', '/api/plc/status', (_req, res) => {
    res.json(syncState());
  });

  route('post', '/api/plc/connect', async (req, res) => {
    const body = req.body || {};
    let config;
    let nextMapping;
    try {
      config = normalizeConfig(body, link.config || initialConfig);
      if (body.mapping !== undefined) nextMapping = normalizeMapping(body.mapping, mapping());
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message, code: e.code || 'PLC_CONFIG_INVALID' });
    }
    persistComm({ config, mapping: nextMapping });
    try {
      const snapshot = await link.connect(config);
      res.json({ ok: true, host: snapshot.host, port: snapshot.port, unitId: snapshot.unitId, ...syncState() });
    } catch (e) {
      const snapshot = syncState();
      res.status(400).json({
        error: e.message,
        code: e.code || 'PLC_CONNECT_FAILED',
        connected: false,
        status: snapshot.status,
        lastError: snapshot.lastError,
        lastErrorAt: snapshot.lastErrorAt,
        nextReconnectAt: snapshot.nextReconnectAt
      });
    }
  });

  // 只更新通讯参数（站号/地址/超时/重试/重连），已连接时按新参数重连。
  route('post', '/api/plc/config', async (req, res) => {
    const body = req.body || {};
    let config;
    let nextMapping;
    try {
      config = normalizeConfig(body, link.config || initialConfig);
      if (body.mapping !== undefined) nextMapping = normalizeMapping(body.mapping, mapping());
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message, code: e.code || 'PLC_CONFIG_INVALID' });
    }
    persistComm({ config, mapping: nextMapping });
    const active = link.connected || link.status === 'reconnecting';
    const target = mapping();
    if (active) {
      try {
        await link.connect(config);
      } catch (e) {
        return res.status(400).json({ error: e.message, code: e.code || 'PLC_CONNECT_FAILED', ...syncState() });
      }
    } else {
      link.setConfig(config);
    }
    res.json({ ok: true, ...syncState(), mapping: target });
  });

  route('post', '/api/plc/disconnect', async (_req, res) => {
    await link.disconnect();
    syncState();
    res.json({ ok: true });
  });

  route('get', '/api/plc/read', async (req, res) => {
    const area = String(req.query.area || 'holding').toLowerCase();
    if (!['holding', 'input', 'coil'].includes(area)) {
      return res.status(400).json({ error: 'area 必须是 holding、input 或 coil', code: 'PLC_CONFIG_INVALID' });
    }
    try {
      const address = Number(req.query.address ?? 0);
      const rawLength = req.query.length;
      const length = Number(rawLength === undefined || rawLength === '' ? (area === 'coil' ? 8 : 10) : rawLength);
      const result = area === 'coil'
        ? await link.readCoils(address, length)
        : area === 'input'
          ? await link.readInputRegisters(address, length)
          : await link.readHoldingRegisters(address, length);
      res.json({ area, address: result.address, data: result.data });
    } catch (e) {
      syncState();
      res.status(400).json({ error: e.message, code: e.code || 'PLC_READ_FAILED', status: state.plc.status, lastError: state.plc.lastError });
    }
  });

  route('post', '/api/plc/write', async (req, res) => {
    const body = req.body || {};
    const area = String(body.area || 'register').toLowerCase();
    if (!['register', 'coil'].includes(area)) {
      return res.status(400).json({ error: 'area 必须是 register 或 coil', code: 'PLC_CONFIG_INVALID' });
    }
    try {
      const address = Number(body.address ?? 0);
      const values = Array.isArray(body.values) ? body.values : [body.value];
      if (!values.length || values[0] === undefined || values[0] === null || values[0] === '') {
        throw new Error('缺少写入值');
      }
      const result = area === 'coil'
        ? (values.length > 1
          ? await link.writeCoils(address, values)
          : await link.writeCoil(address, coerceCoil(values[0])))
        : (values.length > 1
          ? await link.writeRegisters(address, values)
          : await link.writeRegister(address, values[0]));
      res.json({ ok: true, area, address: result.address, values: result.values || [result.value], result });
    } catch (e) {
      syncState();
      res.status(400).json({ error: e.message, code: e.code || 'PLC_WRITE_FAILED', status: state.plc.status, lastError: state.plc.lastError });
    }
  });

  function coerceCoil(value) {
    if (typeof value === 'boolean') return value;
    if (value === 0 || value === '0' || value === 'false' || value === 'off') return false;
    if (value === 1 || value === '1' || value === 'true' || value === 'on') return true;
    throw new Error('线圈值必须是布尔值或 0/1');
  }

  // 可选：启动即连接（产线重启后无需人工点“连接”）。
  if (['1', 'true', 'on', 'yes'].includes(String(process.env.VF_PLC_AUTO_CONNECT || '').toLowerCase())) {
    setImmediate(() => {
      link.connect().catch(e => console.warn(`[plc] 启动自动连接失败：${e.message}`));
    });
  }

  k.onShutdown?.(() => link.disconnect());
};
