import test from 'node:test';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { j, get, post, dataDir } from './helpers/server.mjs';
import { ModbusSlave } from './helpers/modbus-slave.mjs';

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(check, timeoutMs = 6000, intervalMs = 80) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('等待条件超时');
}

const status = async () => (await get('/api/plc/status')).body;

test('PLC status starts disconnected with configurable mapping and comm parameters', async () => {
  const body = await status();
  if (body.connected !== false) throw new Error(`初始状态不应已连接：${body.status}`);
  if (body.client !== undefined) throw new Error('状态接口不应泄露 Modbus 客户端对象');
  const mapping = body.mapping || {};
  for (const key of ['coilOk', 'coilNg', 'regCount']) {
    if (!Number.isInteger(mapping[key])) throw new Error(`缺少输出地址配置 ${key}`);
  }
  if (!Number.isInteger(body.timeoutMs) || !Number.isInteger(body.retries)) throw new Error('缺少超时/重试配置');
  if (!body.reconnect || typeof body.reconnect.enabled !== 'boolean') throw new Error('缺少重连配置');
  if (!body.stats || body.stats.requests !== 0) throw new Error('初始统计应为 0');
});

test('read and write are rejected when no PLC is connected', async () => {
  const read = await get('/api/plc/read?address=0&length=2');
  if (read.response.status !== 400 || !read.body.error) throw new Error('未连接时读取应返回 400');
  const write = await post('/api/plc/write', { address: 1, value: 5 });
  if (write.response.status !== 400 || !write.body.error) throw new Error('未连接时写入应返回 400');
});

test('connect failure is reported with last error and never hangs', async () => {
  const port = await freePort(); // 端口已释放，连接必然被拒绝
  const started = Date.now();
  const result = await post('/api/plc/connect', {
    host: '127.0.0.1', port, unitId: 3,
    timeoutMs: 300, connectTimeoutMs: 500, retries: 0,
    reconnect: { enabled: false }
  });
  if (Date.now() - started > 5000) throw new Error('连接失败路径耗时异常');
  if (result.response.status !== 400) throw new Error(`期望 400，实际 ${result.response.status}`);
  if (result.body.connected !== false || !result.body.error) throw new Error('失败响应缺少错误信息');
  const body = await status();
  if (body.connected !== false) throw new Error('失败后仍显示已连接');
  if (!body.lastError || !body.lastErrorAt) throw new Error('未上报最近错误');
  if (body.stats.connectFailures < 1) throw new Error('未统计连接失败次数');
});

test('connected link reads/writes registers and coils with configured station and addresses', async () => {
  const slave = new ModbusSlave();
  const port = await slave.start();
  slave.setRegister(0, 11);
  slave.setRegister(1, 22);
  slave.setRegister(2, 33);
  slave.setRegister(3, 44);
  slave.setCoil(4, true);
  try {
    const connect = await post('/api/plc/connect', {
      host: '127.0.0.1', port, unitId: 5,
      timeoutMs: 1000, connectTimeoutMs: 1000, retries: 1, retryDelayMs: 100,
      reconnect: { enabled: true, minDelayMs: 200, maxDelayMs: 1000 },
      mapping: { coilOk: 10, coilNg: 11, regCount: 12 }
    });
    if (connect.response.status !== 200 || connect.body.connected !== true) {
      throw new Error(`连接模拟器失败：${connect.body.error}`);
    }
    const body = await status();
    if (body.unitId !== 5 || body.port !== port) throw new Error('站号/端口未按配置生效');
    if (body.mapping.coilOk !== 10 || body.mapping.coilNg !== 11 || body.mapping.regCount !== 12) {
      throw new Error('输出地址配置未生效');
    }
    if (body.retries !== 1 || body.timeoutMs !== 1000) throw new Error('超时/重试配置未生效');
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
    if (saved.meta?.plcMapping?.coilOk !== 10 || saved.meta?.plcConfig?.unitId !== 5) {
      throw new Error('通讯配置或输出地址未持久化');
    }

    const read = await get('/api/plc/read?address=0&length=4');
    if (read.response.status !== 200) throw new Error(`读取失败：${read.body.error}`);
    if (JSON.stringify(read.body.data) !== JSON.stringify([11, 22, 33, 44])) {
      throw new Error(`保持寄存器数据错误：${JSON.stringify(read.body.data)}`);
    }
    const coils = await get('/api/plc/read?area=coil&address=4&length=3');
    if (!Array.isArray(coils.body.data) || coils.body.data[0] !== true) throw new Error('线圈读取失败');
    if (slave.requests.at(-1).unitId !== 5) throw new Error('请求站号与配置不一致');

    const write = await post('/api/plc/write', { address: 6, value: 4321 });
    if (write.response.status !== 200 || slave.getRegister(6) !== 4321) throw new Error('寄存器写入失败');
    const coilWrite = await post('/api/plc/write', { area: 'coil', address: 7, value: true });
    if (coilWrite.response.status !== 200 || !slave.getCoil(7)) throw new Error('线圈写入失败');
  } finally {
    await slave.stop();
  }
});

test('request timeout is retried and the link reconnects', async () => {
  const slave = new ModbusSlave();
  const port = await slave.start();
  slave.setRegister(0, 7);
  slave.setRegister(1, 8);
  try {
    const connect = await post('/api/plc/connect', {
      host: '127.0.0.1', port, unitId: 1,
      timeoutMs: 200, connectTimeoutMs: 1000, retries: 2, retryDelayMs: 50,
      reconnect: { enabled: true, minDelayMs: 200, maxDelayMs: 1000 }
    });
    if (connect.body.connected !== true) throw new Error(`连接失败：${connect.body.error}`);

    slave.dropNext(1); // 第一次请求不响应，触发 200ms 超时
    const read = await get('/api/plc/read?address=0&length=2');
    if (read.response.status !== 200) throw new Error(`重试后仍失败：${read.body.error}`);
    if (JSON.stringify(read.body.data) !== JSON.stringify([7, 8])) throw new Error('重试后数据错误');
    const body = await status();
    if (body.connected !== true) throw new Error('重试成功后链路未恢复');
    if (body.stats.retries < 1) throw new Error('未统计重试次数');
    if (body.stats.timeouts < 1) throw new Error('未统计超时次数');
    if (body.stats.successes < 1) throw new Error('未统计成功请求');
  } finally {
    await slave.stop();
  }
});

test('inspection result writes configured OK/NG coils and part count register', async () => {
  const slave = new ModbusSlave();
  const port = await slave.start();
  try {
    const connect = await post('/api/plc/connect', {
      host: '127.0.0.1', port, unitId: 2,
      timeoutMs: 1000, connectTimeoutMs: 1000, retries: 1, retryDelayMs: 50,
      reconnect: { enabled: false },
      mapping: { coilOk: 20, coilNg: 21, regCount: 22 }
    });
    if (connect.body.connected !== true) throw new Error(`连接失败：${connect.body.error}`);

    let shot = await post('/api/sim/shot', { scenario: 'ok' });
    if (!shot.body.ok) throw new Error(shot.body.error);
    let inspect = await post('/api/inspect', { recipeId: 'default' });
    if (inspect.body.decision !== 'OK') throw new Error(`期望 OK，实际 ${inspect.body.decision}`);
    if (inspect.body.plcError) throw new Error(`OK 输出失败：${inspect.body.plcError}`);
    if (!slave.getCoil(20) || slave.getCoil(21)) throw new Error('OK 线圈输出错误');
    if (slave.getRegister(22) !== inspect.body.count) throw new Error('零件数寄存器输出错误');

    shot = await post('/api/sim/shot', { scenario: 'ng' });
    if (!shot.body.ok) throw new Error(shot.body.error);
    inspect = await post('/api/inspect', { recipeId: 'default' });
    if (inspect.body.decision !== 'NG') throw new Error(`期望 NG，实际 ${inspect.body.decision}`);
    if (inspect.body.plcError) throw new Error(`NG 输出失败：${inspect.body.plcError}`);
    if (slave.getCoil(20) || !slave.getCoil(21)) throw new Error('NG 线圈输出错误');
    if (slave.getRegister(22) !== inspect.body.count) throw new Error('NG 零件数寄存器输出错误');
  } finally {
    await slave.stop();
  }
});

test('dropped connection reconnects automatically and resumes reads', async () => {
  const slave = new ModbusSlave();
  const port = await slave.start();
  slave.setRegister(0, 1234);
  try {
    const connect = await post('/api/plc/connect', {
      host: '127.0.0.1', port, unitId: 1,
      timeoutMs: 300, connectTimeoutMs: 1000, retries: 1, retryDelayMs: 50,
      reconnect: { enabled: true, minDelayMs: 200, maxDelayMs: 1000 }
    });
    if (connect.body.connected !== true) throw new Error(`连接失败：${connect.body.error}`);
    const first = await get('/api/plc/read?address=0&length=1');
    if (first.response.status !== 200) throw new Error(`首次读取失败：${first.body.error}`);

    await slave.stop(); // 模拟 PLC/网络掉线
    await waitFor(async () => !(await status()).connected, 4000);
    const dropped = await status();
    if (!dropped.lastError) throw new Error('掉线后未上报最近错误');
    if (dropped.status !== 'reconnecting' && dropped.status !== 'disconnected') {
      throw new Error(`掉线状态异常：${dropped.status}`);
    }

    const revived = new ModbusSlave();
    revived.setRegister(0, 4321);
    await revived.start(port); // 同一端口恢复，等待自动重连
    try {
      await waitFor(async () => (await status()).connected, 8000);
      const read = await get('/api/plc/read?address=0&length=1');
      if (read.response.status !== 200) throw new Error(`重连后读取失败：${read.body.error}`);
      if (read.body.data[0] !== 4321) throw new Error('重连后读取到旧连接数据');
      const body = await status();
      if (body.stats.reconnects < 1) throw new Error('未统计自动重连次数');
      if (body.lastSuccessAt == null) throw new Error('未记录最近成功时间');
    } finally {
      await revived.stop();
    }
  } finally {
    await slave.stop();
  }
});

test('manual disconnect stops automatic reconnection', async () => {
  const slave = new ModbusSlave();
  const port = await slave.start();
  try {
    const connect = await post('/api/plc/connect', {
      host: '127.0.0.1', port,
      reconnect: { enabled: true, minDelayMs: 200, maxDelayMs: 1000 }
    });
    if (connect.body.connected !== true) throw new Error(`连接失败：${connect.body.error}`);
    const off = await post('/api/plc/disconnect', {});
    if (off.response.status !== 200 || off.body.ok !== true) throw new Error('断开接口返回异常');
    const body = await status();
    if (body.connected !== false || body.status !== 'disconnected') throw new Error('断开后状态错误');
    if (body.nextReconnectAt !== null) throw new Error('手动断开后仍计划重连');
    await new Promise(resolve => setTimeout(resolve, 600));
    const later = await status();
    if (later.connected !== false || later.status !== 'disconnected') throw new Error('手动断开后发生了自动重连');
  } finally {
    await slave.stop();
  }
});

test('invalid station, address and read area are rejected', async () => {
  const badUnit = await post('/api/plc/connect', { host: '127.0.0.1', port: 502, unitId: 999 });
  if (badUnit.response.status !== 400 || badUnit.body.code !== 'PLC_CONFIG_INVALID') {
    throw new Error(`非法站号未被拒绝：${badUnit.response.status}`);
  }
  const badMapping = await post('/api/plc/connect', { mapping: { coilOk: -1 } });
  if (badMapping.response.status !== 400) throw new Error('非法线圈地址未被拒绝');
  const badArea = await j('/api/plc/read?area=unknown&address=0&length=1');
  if (badArea.response.status !== 400) throw new Error('非法读取区域未被拒绝');
});
