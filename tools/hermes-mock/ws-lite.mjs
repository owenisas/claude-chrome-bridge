// Minimal RFC 6455 server side for the Hermes mock: handshake, text frames, ping/pong, close,
// fragmentation. Zero dependencies. Not a general WebSocket library.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 8 * 1024 * 1024;

export function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

export function rejectUpgrade(socket, status = 403, text = 'Forbidden') {
  // Starlette answers a WebSocket closed before accept() with a plain 403.
  socket.write(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export class WsConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#finish(1006, ''));
    socket.on('error', () => this.#finish(1006, ''));
    socket.setNoDelay(true);
  }

  #finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }

  #onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const frame = this.#parseFrame();
      if (!frame) return;
      this.#handle(frame);
      if (this.closed) return;
    }
  }

  #parseFrame() {
    const b = this.buffer;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let length = b[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (b.length < 4) return null;
      length = b.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (b.length < 10) return null;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAX_FRAME)) { this.terminate(1009); return null; }
      length = Number(big);
      offset = 10;
    }
    if (length > MAX_FRAME) { this.terminate(1009); return null; }
    const maskLength = masked ? 4 : 0;
    if (b.length < offset + maskLength + length) return null;
    let payload = b.subarray(offset + maskLength, offset + maskLength + length);
    if (masked) {
      const mask = b.subarray(offset, offset + 4);
      const out = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) out[i] = payload[i] ^ mask[i & 3];
      payload = out;
    }
    this.buffer = b.subarray(offset + maskLength + length);
    return { fin, opcode, payload };
  }

  #handle({ fin, opcode, payload }) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      this.#sendFrame(0x8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
      this.socket.end();
      this.#finish(code, reason);
      return;
    }
    if (opcode === 0x9) { this.#sendFrame(0xa, payload); return; }
    if (opcode === 0xa) { this.emit('pong', payload); return; }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) { this.#message(opcode, payload); return; }
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      return;
    }
    if (opcode === 0x0) {
      this.fragments.push(payload);
      if (fin) {
        const whole = Buffer.concat(this.fragments);
        this.fragments = [];
        this.#message(this.fragmentOpcode, whole);
      }
    }
  }

  #message(opcode, payload) {
    if (opcode === 0x1) this.emit('message', payload.toString('utf8'));
  }

  #sendFrame(opcode, payload) {
    if (this.closed && opcode !== 0x8) return false;
    if (this.socket.destroyed || !this.socket.writable) return false;
    const length = payload.length;
    let header;
    if (length < 126) header = Buffer.from([0x80 | opcode, length]);
    else if (length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(length), 2); }
    this.socket.write(Buffer.concat([header, payload]));
    return true;
  }

  sendText(text) {
    return this.#sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  ping() {
    return this.#sendFrame(0x9, Buffer.alloc(0));
  }

  /** Clean close handshake. */
  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBytes = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBytes.length);
    payload.writeUInt16BE(code, 0);
    reasonBytes.copy(payload, 2);
    this.#sendFrame(0x8, payload);
    this.socket.end();
    setTimeout(() => { if (!this.socket.destroyed) this.socket.destroy(); }, 500).unref();
  }

  /** Abrupt loss (cable pulled): no close frame. */
  terminate() {
    this.socket.destroy();
    this.#finish(1006, '');
  }
}

/** Complete the upgrade. `protocol` is echoed in Sec-WebSocket-Protocol when given. */
export function acceptUpgrade(req, socket, protocol) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
  ];
  if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  return new WsConnection(socket);
}
