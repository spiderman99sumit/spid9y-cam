// SPDX-License-Identifier: GPL-2.0-only
// Spid9y Cam v2 — Zero-Dependency RFC 6455 Binary WebSocket Server for Direct WebCodecs Video

import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_VIDEO_MAGIC_0 = 0x53; // 'S'
const WS_VIDEO_MAGIC_1 = 0x39; // '9'
export const WS_VIDEO_HEADER_BYTES = 24;

export function computeWebSocketAccept(key) {
  return crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

/**
 * Wraps a raw binary payload into an unmasked RFC 6455 server->client WebSocket frame.
 */
export function encodeWsFrame(payload, opcode = 0x02) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

/**
 * Encodes a zero-latency binary video packet for the browser's WebCodecs VideoDecoder:
 *   [0..1]   0x53 0x39 ('S9')
 *   [2]      flags (bit0 = keyFrame, bit1 = fps60, bit2 = lowLatency)
 *   [3]      protocol version = 2
 *   [4..7]   uint32be sequence number
 *   [8..15]  uint64be ptsUs
 *   [16..19] uint32be serverMuxUs (microseconds spent muxing/framing on PC)
 *   [20..23] uint32be captureEncodeUs (microseconds spent in phone capture & AVC encode)
 *   [24..]   Annex-B H.264 Access Unit bytes (with SPS+PPS prepended on keyframes)
 */
export function encodeWsVideoPacket({ data, isKeyFrame, fps60, lowLatency, seq, ptsUs, muxUs = 0, encodeUs = 0, sps, pps }) {
  const parts = [];
  const header = Buffer.allocUnsafe(WS_VIDEO_HEADER_BYTES);
  header[0] = WS_VIDEO_MAGIC_0;
  header[1] = WS_VIDEO_MAGIC_1;
  header[2] = (isKeyFrame ? 0x01 : 0) | (fps60 ? 0x02 : 0) | (lowLatency ? 0x04 : 0);
  header[3] = 2;
  header.writeUInt32BE(seq >>> 0, 4);
  header.writeBigUInt64BE(BigInt(Math.max(0, Math.round(ptsUs || 0))), 8);
  header.writeUInt32BE(Math.max(0, Math.min(0xffffffff, Math.round(muxUs))), 16);
  header.writeUInt32BE(Math.max(0, Math.min(0xffffffff, Math.round(encodeUs))), 20);
  parts.push(header);

  if (isKeyFrame && sps && pps) {
    // Ensure SPS+PPS are present at the head of every keyframe for instant WebCodecs decode
    const head = data.subarray(0, Math.min(data.length, 16));
    const hasSps = head.length >= 5 && (
      (head[0] === 0 && head[1] === 0 && head[2] === 0 && head[3] === 1 && (head[4] & 0x1f) === 7) ||
      (head[0] === 0 && head[1] === 0 && head[2] === 1 && (head[3] & 0x1f) === 7)
    );
    if (!hasSps) {
      parts.push(sps, pps);
    }
  }
  parts.push(data);
  return encodeWsFrame(Buffer.concat(parts), 0x02);
}

/**
 * Performs an RFC 6455 HTTP -> WebSocket upgrade on a Node.js raw socket.
 */
export function upgradeWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || typeof key !== 'string') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = computeWebSocketAccept(key);
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 10000);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n` +
    'Cache-Control: no-store\r\n\r\n'
  );

  // Handle incoming client close/ping control frames minimally so the socket stays clean
  socket.on('data', (chunk) => {
    if (chunk.length < 2) return;
    const opcode = chunk[0] & 0x0f;
    if (opcode === 0x08) {
      try { socket.end(encodeWsFrame(Buffer.alloc(0), 0x08)); } catch {}
    } else if (opcode === 0x09) {
      try { socket.write(encodeWsFrame(Buffer.alloc(0), 0x0a)); } catch {}
    }
  });

  return {
    socket,
    needsKeyFrame: true,
    dropped: 0,
    sendText(obj) {
      if (socket.destroyed || !socket.writable) return false;
      const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
      socket.write(encodeWsFrame(Buffer.from(text, 'utf8'), 0x01));
      return true;
    },
    sendVideoFrame(wsFrameBuffer, isKeyFrame, maxBackpressureBytes = 96 * 1024) {
      if (socket.destroyed || !socket.writable) return false;
      if (this.needsKeyFrame && !isKeyFrame) {
        this.dropped++;
        return false;
      }
      if (socket.writableLength > maxBackpressureBytes) {
        // Never allow latency to accumulate in TCP send buffers: drop until next IDR keyframe
        this.needsKeyFrame = true;
        this.dropped++;
        return false;
      }
      if (isKeyFrame) this.needsKeyFrame = false;
      socket.write(wsFrameBuffer);
      return true;
    },
    close() {
      if (!socket.destroyed) {
        try { socket.end(encodeWsFrame(Buffer.alloc(0), 0x08)); } catch {}
        socket.destroy();
      }
    },
  };
}
