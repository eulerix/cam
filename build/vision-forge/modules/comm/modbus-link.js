// Modbus TCP 链路管理：配置校验、请求超时、失败重试、断线自动重连与状态快照。
// 只被 modules/plc.js 使用，不直接注册 HTTP 路由。
'use strict';

const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 502,
  unitId: 1,
  timeoutMs: 2000,
  connectTimeoutMs: 3000,
  retries: 2,
  retryDelayMs: 150,
  reconnect: Object.freeze({ enabled: true, minDelayMs: 1000, maxDelayMs: 30000 })
});

// 这些错误说明链路本身不可用，需要断开重建；Modbus 异常码（非法地址等）不重连。
const CONNECTION_ERRNOS = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
  'EPIPE', 'ECONNABORTED', 'ERR_SOCKET_CLOSED', 'ENOTFOUND'
]);

const MAPPING_KEYS = ['coilOk', 'coilNg', 'regCount'];

function configError(message) {
  const error = new Error(message);
  error.status = 400;
  error.code = 'PLC_CONFIG_INVALID';
  return error;
}

function linkError(message, code) {
  const error = new Error(message);
  error.status = 400;
  if (code) error.code = code;
  return error;
}

function toInt(value, fallback, min, max, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw configError(`${name}必须是 ${min}-${max} 的整数`);
  }
  return number;
}

function toBool(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(text)) return true;
  if (['0', 'false', 'off', 'no'].includes(text)) return false;
  throw configError(`${name}必须是 true 或 false`);
}

function toHost(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).trim();
  if (!text || text.length > 255) throw configError('PLC 主机地址不能为空且不超过 255 个字符');
  if (/\s/.test(text)) throw configError('PLC 主机地址不能包含空白字符');
  return text;
}

// 合并并校验通讯配置；input 中未提供的字段沿用 base（缺省为内置默认值）。
function normalizeConfig(input = {}, base = DEFAULTS) {
  const current = base || DEFAULTS;
  const rawReconnect = input.reconnect === false
    ? { enabled: false }
    : (input.reconnect && typeof input.reconnect === 'object' ? input.reconnect : {});
  const baseReconnect = current.reconnect || DEFAULTS.reconnect;
  const reconnect = {
    enabled: toBool(rawReconnect.enabled, baseReconnect.enabled, '自动重连开关'),
    minDelayMs: toInt(rawReconnect.minDelayMs, baseReconnect.minDelayMs, 50, 600000, '重连最小间隔'),
    maxDelayMs: toInt(rawReconnect.maxDelayMs, baseReconnect.maxDelayMs, 50, 3600000, '重连最大间隔')
  };
  if (reconnect.maxDelayMs < reconnect.minDelayMs) {
    throw configError('重连最大间隔不能小于最小间隔');
  }
  return {
    host: toHost(input.host, current.host),
    port: toInt(input.port, current.port, 1, 65535, '端口'),
    unitId: toInt(input.unitId, current.unitId, 0, 255, '站号'),
    timeoutMs: toInt(input.timeoutMs, current.timeoutMs, 100, 600000, '响应超时'),
    connectTimeoutMs: toInt(input.connectTimeoutMs, current.connectTimeoutMs, 100, 600000, '连接超时'),
    retries: toInt(input.retries, current.retries, 0, 10, '重试次数'),
    retryDelayMs: toInt(input.retryDelayMs, current.retryDelayMs, 0, 60000, '重试间隔'),
    reconnect
  };
}

// 线圈/寄存器地址：0-65535；非法值直接拒绝，避免写错地址导致产线误动作。
function normalizeMapping(input = {}, base = { coilOk: 0, coilNg: 1, regCount: 2 }) {
  const mapping = { ...base };
  for (const key of MAPPING_KEYS) {
    const value = input?.[key];
    if (value === undefined || value === null || value === '') continue;
    const address = Number(value);
    if (!Number.isInteger(address) || address < 0 || address > 65535) {
      throw configError(`${key} 地址必须是 0-65535 的整数`);
    }
    mapping[key] = address;
  }
  return mapping;
}

function isConnectionError(error) {
  if (!error) return false;
  const errno = String(error.errno || error.code || '');
  if (CONNECTION_ERRNOS.has(errno)) return true;
  return /Port Not Open|Timed out|timeout|ECONN|socket hang up|not connected|连接|断开/i.test(String(error.message || ''));
}

function isTimeoutError(error) {
  return /Timed out|timeout|超时/i.test(String(error?.message || ''));
}

function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    if (timer.unref) timer.unref();
  });
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(linkError(message, 'ETIMEDOUT')), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class ModbusLink {
  constructor({ ModbusRTU, mapping, logger } = {}) {
    if (!ModbusRTU) throw new Error('ModbusLink 缺少 modbus-serial 客户端');
    this.ModbusRTU = ModbusRTU;
    this.mapping = typeof mapping === 'function' ? mapping : () => ({ coilOk: 0, coilNg: 1, regCount: 2 });
    this.log = typeof logger === 'function' ? logger : () => {};
    this.config = null;
    this.client = null;
    this.status = 'idle'; // idle | connecting | connected | disconnected | reconnecting
    this.manualStop = true;
    this.generation = 0;
    this.reconnectTimer = null;
    this.nextReconnectAt = null;
    this.reconnectAttempts = 0;
    this.pendingConnect = null;
    this.queue = Promise.resolve();
    this.lastError = null;
    this.lastErrorAt = null;
    this.lastErrorContext = null;
    this.lastConnectedAt = null;
    this.lastDisconnectedAt = null;
    this.lastSuccessAt = null;
    this.stats = {
      connectAttempts: 0, connects: 0, connectFailures: 0,
      disconnects: 0, reconnects: 0, reconnectFailures: 0,
      requests: 0, successes: 0, failures: 0, retries: 0, timeouts: 0
    };
    this.listeners = new Set();
  }

  get connected() {
    return this.status === 'connected' && Boolean(this.client && this.client.isOpen);
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _notify() {
    for (const listener of this.listeners) {
      try { listener(this); } catch (e) { this.log(`PLC 状态回调失败：${e.message}`); }
    }
  }

  setConfig(input = {}) {
    this.config = normalizeConfig(input, this.config || DEFAULTS);
    if (this.connected) {
      try {
        this.client.setTimeout(this.config.timeoutMs);
        this.client.setID(this.config.unitId);
      } catch { /* 配置应用失败不影响已有连接，下次重连会重新设置 */ }
    }
    return this.config;
  }

  _recordError(error, context) {
    const message = error?.message ? String(error.message) : String(error || '未知错误');
    this.lastError = context ? `${context}：${message}` : message;
    this.lastErrorAt = new Date().toISOString();
    this.lastErrorContext = context || null;
  }

  _abandonClient() {
    const client = this.client;
    this.client = null;
    this.generation += 1;
    if (!client) return;
    try {
      client.removeAllListeners('close');
      client.removeAllListeners('error');
      // 已废弃的客户端仍可能异步上报端口错误，保留空监听避免未捕获异常。
      client.on('error', () => {});
    } catch { /* ignore */ }
    try {
      const closing = client.close();
      if (closing && typeof closing.catch === 'function') closing.catch(() => {});
    } catch { /* 已断开时关闭失败可忽略 */ }
  }

  _attach(client, token) {
    const onDrop = reason => {
      if (token !== this.generation) return;
      if (this.status === 'connected') {
        this._handleDrop(new Error(reason));
      } else if (this.status === 'connecting') {
        this._recordError(new Error(reason));
      }
    };
    client.on('close', () => onDrop('PLC 连接被对端关闭（网络中断或设备重启）'));
    client.on('error', error => onDrop(`PLC 链路错误：${error?.message || error}`));
  }

  _reconcile() {
    if (this.status === 'connected' && (!this.client || !this.client.isOpen)) {
      this._handleDrop(new Error('PLC 连接已断开（套接字不可用）'));
    }
  }

  _handleDrop(error, context) {
    if (this.status !== 'connected') {
      this._recordError(error, context);
      this._notify();
      return;
    }
    this.status = 'disconnected';
    this.lastDisconnectedAt = new Date().toISOString();
    this.stats.disconnects += 1;
    this._recordError(error, context);
    this._abandonClient();
    this._scheduleReconnect();
    this._notify();
  }

  _clearReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.nextReconnectAt = null;
  }

  _scheduleReconnect() {
    const config = this.config;
    if (this.manualStop || !config || !config.reconnect.enabled || this.reconnectTimer) return;
    const exponent = Math.min(this.reconnectAttempts, 10);
    const base = Math.min(config.reconnect.maxDelayMs, config.reconnect.minDelayMs * 2 ** exponent);
    const jitter = 0.85 + Math.random() * 0.3;
    const delayMs = Math.max(config.reconnect.minDelayMs, Math.min(config.reconnect.maxDelayMs, Math.round(base * jitter)));
    this.status = 'reconnecting';
    this.nextReconnectAt = new Date(Date.now() + delayMs).toISOString();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.nextReconnectAt = null;
      if (this.manualStop || !this.config?.reconnect.enabled) return;
      this._autoReconnect();
    }, delayMs);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  async _autoReconnect() {
    if (this.connected) return;
    if (this.pendingConnect) {
      try { await this.pendingConnect; } catch { /* 由发起方处理错误 */ }
      return;
    }
    this.reconnectAttempts += 1;
    try {
      await this._open();
      this.stats.reconnects += 1;
      this.reconnectAttempts = 0;
      this.log(`PLC 已自动重连：${this.config.host}:${this.config.port}`);
    } catch (error) {
      this.stats.reconnectFailures += 1;
      this._recordError(error, '自动重连失败');
      this._scheduleReconnect();
      this._notify();
    }
  }

  async _open() {
    this._abandonClient();
    const token = this.generation;
    const config = this.config;
    if (!config) throw linkError('PLC 通讯配置尚未初始化', 'PLC_NOT_CONFIGURED');
    this.status = 'connecting';
    this._notify();
    this.stats.connectAttempts += 1;

    const client = new this.ModbusRTU();
    client.setTimeout(config.timeoutMs);
    client.setID(config.unitId);
    this.client = client;
    this._attach(client, token);
    try {
      await withTimeout(
        client.connectTCP(config.host, { port: config.port, timeout: config.connectTimeoutMs }),
        config.connectTimeoutMs + 1000,
        `PLC 连接超时（${config.host}:${config.port}）`
      );
      if (token !== this.generation) throw linkError('PLC 连接已被新的操作取消', 'PLC_CONNECT_CANCELLED');
      this.status = 'connected';
      this._clearReconnect();
      this.lastConnectedAt = new Date().toISOString();
      this.lastDisconnectedAt = null;
      this.stats.connects += 1;
      this.reconnectAttempts = 0;
      this._notify();
      return this.snapshot();
    } catch (error) {
      if (token === this.generation) {
        this.status = 'disconnected';
        this.lastDisconnectedAt = new Date().toISOString();
        this.stats.connectFailures += 1;
        if (isTimeoutError(error)) this.stats.timeouts += 1;
        this._recordError(error, '连接');
        this._abandonClient();
        this._notify();
      }
      throw error;
    }
  }

  // 手动连接：用户明确发起，失败后也按配置进入自动重连。
  async connect(input = {}) {
    this.setConfig(input);
    this.manualStop = false;
    this._clearReconnect();
    this.reconnectAttempts = 0;
    try {
      return await this._open();
    } catch (error) {
      if (this.config?.reconnect.enabled) this._scheduleReconnect();
      throw error;
    }
  }

  async disconnect() {
    this.manualStop = true;
    this._clearReconnect();
    const wasConnected = this.connected;
    this._abandonClient();
    this.status = 'disconnected';
    this.reconnectAttempts = 0;
    this.nextReconnectAt = null;
    if (wasConnected) {
      this.stats.disconnects += 1;
      this.lastDisconnectedAt = new Date().toISOString();
    }
    this._notify();
  }

  // 读/写前确保链路可用；并发调用共用同一次连接尝试。
  ensureConnected() {
    this._reconcile();
    if (this.connected) return Promise.resolve();
    if (this.manualStop) {
      return Promise.reject(linkError('PLC 未连接，请先执行连接', 'PLC_NOT_CONNECTED'));
    }
    if (!this.config) {
      return Promise.reject(linkError('PLC 通讯配置尚未初始化', 'PLC_NOT_CONFIGURED'));
    }
    if (!this.pendingConnect) {
      this.pendingConnect = this._open().finally(() => { this.pendingConnect = null; });
    }
    return this.pendingConnect.then(() => {
      if (!this.connected) throw linkError('PLC 连接失败', 'PLC_NOT_CONNECTED');
    }, error => {
      if (this.config?.reconnect.enabled) this._scheduleReconnect();
      throw error;
    });
  }

  _enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async _withRetry(label, operation) {
    this._reconcile();
    const attempts = (this.config?.retries ?? 0) + 1;
    let lastError = null;
    for (let index = 0; index < attempts; index += 1) {
      try {
        if (!this.connected) await this.ensureConnected();
        this.stats.requests += 1;
        const result = await this._enqueue(() => operation());
        this.stats.successes += 1;
        this.lastSuccessAt = new Date().toISOString();
        return result;
      } catch (error) {
        lastError = error;
        this.stats.failures += 1;
        if (isTimeoutError(error)) this.stats.timeouts += 1;
        this._recordError(error, label);
        // 非法地址/非法数据等协议错误重试无意义，直接失败。
        if (!isConnectionError(error)) break;
        this._handleDrop(error, label);
        if (index < attempts - 1) {
          this.stats.retries += 1;
          await sleep(this.config?.retryDelayMs ?? 0);
        }
      }
    }
    const error = lastError || linkError(`${label}失败`, 'PLC_REQUEST_FAILED');
    if (!error.code) error.code = 'PLC_REQUEST_FAILED';
    if (error.status === undefined) error.status = 400;
    error.attempts = attempts;
    throw error;
  }

  async readHoldingRegisters(address, length) {
    const addr = toInt(address, 0, 0, 65535, '寄存器地址');
    const count = toInt(length, 1, 1, 125, '读取长度');
    const result = await this._withRetry(`读取保持寄存器 ${addr}×${count}`, () => this.client.readHoldingRegisters(addr, count));
    return { address: addr, length: count, data: result?.data || [] };
  }

  async readInputRegisters(address, length) {
    const addr = toInt(address, 0, 0, 65535, '输入寄存器地址');
    const count = toInt(length, 1, 1, 125, '读取长度');
    const result = await this._withRetry(`读取输入寄存器 ${addr}×${count}`, () => this.client.readInputRegisters(addr, count));
    return { address: addr, length: count, data: result?.data || [] };
  }

  async readCoils(address, length) {
    const addr = toInt(address, 0, 0, 65535, '线圈地址');
    const count = toInt(length, 1, 1, 2000, '读取长度');
    const result = await this._withRetry(`读取线圈 ${addr}×${count}`, () => this.client.readCoils(addr, count));
    return { address: addr, length: count, data: result?.data || [] };
  }

  async writeCoil(address, value) {
    const addr = toInt(address, 0, 0, 65535, '线圈地址');
    if (typeof value !== 'boolean') throw configError('线圈值必须是布尔值');
    await this._withRetry(`写线圈 ${addr}=${value}`, () => this.client.writeCoil(addr, value));
    return { address: addr, value };
  }

  async writeCoils(address, values) {
    const addr = toInt(address, 0, 0, 65535, '线圈地址');
    const list = (Array.isArray(values) ? values : [values]).map(item => {
      if (typeof item === 'boolean') return item;
      if (item === 0 || item === '0' || item === 'false') return false;
      if (item === 1 || item === '1' || item === 'true') return true;
      throw configError('线圈值必须是布尔值或 0/1');
    });
    if (!list.length || list.length > 1968) throw configError('线圈写入数量必须是 1-1968');
    await this._withRetry(`写线圈 ${addr}×${list.length}`, () => this.client.writeCoils(addr, list));
    return { address: addr, values: list };
  }

  async writeRegister(address, value) {
    const addr = toInt(address, 0, 0, 65535, '寄存器地址');
    const number = toInt(value, 0, 0, 65535, '寄存器值');
    await this._withRetry(`写寄存器 ${addr}=${number}`, () => this.client.writeRegister(addr, number));
    return { address: addr, value: number };
  }

  async writeRegisters(address, values) {
    const addr = toInt(address, 0, 0, 65535, '寄存器地址');
    const list = (Array.isArray(values) ? values : [values]).map(item => toInt(item, 0, 0, 65535, '寄存器值'));
    if (!list.length || list.length > 123) throw configError('寄存器写入数量必须是 1-123');
    await this._withRetry(`写寄存器 ${addr}×${list.length}`, () => this.client.writeRegisters(addr, list));
    return { address: addr, values: list };
  }

  // 检测结果输出：OK/NG 线圈 + 零件数寄存器，地址全部来自 mapping。
  async writeResult(result) {
    const mapping = this.mapping();
    const decision = result?.decision;
    const count = Array.isArray(result?.parts) ? result.parts.length : 0;
    await this.writeCoil(mapping.coilOk, decision === 'OK');
    await this.writeCoil(mapping.coilNg, decision === 'NG');
    await this.writeRegister(mapping.regCount, count);
    return { mapping, decision, count };
  }

  snapshot(mapping) {
    this._reconcile();
    const config = this.config || DEFAULTS;
    const connected = this.connected;
    return {
      connected,
      status: connected ? 'connected' : this.status,
      host: config.host,
      port: config.port,
      unitId: config.unitId,
      timeoutMs: config.timeoutMs,
      connectTimeoutMs: config.connectTimeoutMs,
      retries: config.retries,
      retryDelayMs: config.retryDelayMs,
      reconnect: { ...config.reconnect },
      reconnectAttempts: this.reconnectAttempts,
      nextReconnectAt: this.nextReconnectAt,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      lastErrorContext: this.lastErrorContext,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectedAt: this.lastDisconnectedAt,
      lastSuccessAt: this.lastSuccessAt,
      stats: { ...this.stats },
      mapping: mapping !== undefined ? mapping : this.mapping()
    };
  }
}

module.exports = {
  ModbusLink,
  DEFAULTS,
  MAPPING_KEYS,
  normalizeConfig,
  normalizeMapping,
  isConnectionError,
  isTimeoutError
};
