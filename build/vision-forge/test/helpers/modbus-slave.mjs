// 测试用最小 Modbus TCP 从站：支持 FC1/2/3/4/5/6/16，可模拟丢包与断线。
import net from 'node:net';

export class ModbusSlave {
  constructor({ unitId = 1 } = {}) {
    this.unitId = unitId;
    this.holding = new Map();
    this.coils = new Map();
    this.requests = [];
    this.dropCount = 0;
    this.delayMs = 0;
    this.sockets = new Set();
    this.server = null;
    this.port = 0;
  }

  setRegister(address, value) {
    this.holding.set(Number(address), Number(value) & 0xffff);
  }

  getRegister(address) {
    return this.holding.get(Number(address)) ?? 0;
  }

  setCoil(address, value) {
    this.coils.set(Number(address), Boolean(value));
  }

  getCoil(address) {
    return this.coils.get(Number(address)) ?? false;
  }

  // 丢弃接下来 n 个请求（不响应），用于触发客户端超时与重试。
  dropNext(n = 1) {
    this.dropCount += Number(n) || 1;
  }

  async start(port = 0) {
    this.server = net.createServer(socket => {
      this.sockets.add(socket);
      let buffer = Buffer.alloc(0);
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 6) {
          const length = buffer.readUInt16BE(4);
          const total = 6 + length;
          if (buffer.length < total) return;
          const frame = buffer.subarray(0, total);
          buffer = buffer.subarray(total);
          this._handle(socket, frame);
        }
      });
      socket.on('error', () => {});
      socket.on('close', () => this.sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
    return this.port;
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise(resolve => server.close(resolve));
  }

  _handle(socket, frame) {
    const transactionId = frame.readUInt16BE(0);
    const unitId = frame.readUInt8(6);
    const pdu = frame.subarray(7);
    const fc = pdu.readUInt8(0);
    const address = pdu.length >= 3 ? pdu.readUInt16BE(1) : 0;
    const quantity = pdu.length >= 5 ? pdu.readUInt16BE(3) : 0;
    this.requests.push({ fc, address, quantity, unitId, time: Date.now() });

    if (this.dropCount > 0) {
      this.dropCount -= 1;
      return;
    }
    const respond = () => socket.write(this._response(transactionId, unitId, pdu, fc, address, quantity));
    if (this.delayMs > 0) setTimeout(respond, this.delayMs);
    else respond();
  }

  _response(transactionId, unitId, pdu, fc, address, quantity) {
    let body;
    if (fc === 1 || fc === 2) {
      const byteCount = Math.ceil(quantity / 8);
      const data = Buffer.alloc(byteCount);
      for (let i = 0; i < quantity; i++) {
        if (this.getCoil(address + i)) data[i >> 3] |= 1 << (i % 8);
      }
      body = Buffer.concat([Buffer.from([fc, byteCount]), data]);
    } else if (fc === 3 || fc === 4) {
      const data = Buffer.alloc(quantity * 2);
      for (let i = 0; i < quantity; i++) data.writeUInt16BE(this.getRegister(address + i), i * 2);
      body = Buffer.concat([Buffer.from([fc, quantity * 2]), data]);
    } else if (fc === 5) {
      const value = pdu.readUInt16BE(3) === 0xff00;
      this.setCoil(address, value);
      body = Buffer.from(pdu.subarray(0, 5));
    } else if (fc === 6) {
      this.setRegister(address, pdu.readUInt16BE(3));
      body = Buffer.from(pdu.subarray(0, 5));
    } else if (fc === 16) {
      const count = pdu.readUInt16BE(3);
      for (let i = 0; i < count; i++) this.setRegister(address + i, pdu.readUInt16BE(5 + i * 2));
      body = Buffer.from(pdu.subarray(0, 5));
    } else {
      body = Buffer.from([fc | 0x80, 1]);
    }
    const mbap = Buffer.alloc(6);
    mbap.writeUInt16BE(transactionId, 0);
    mbap.writeUInt16BE(0, 2);
    mbap.writeUInt16BE(body.length + 1, 4);
    return Buffer.concat([mbap, Buffer.from([unitId]), body]);
  }
}
