// SPDX-License-Identifier: GPL-2.0-only
// Spid9y Cam v2 — Direct USB Binary Framing Protocol & Zero-Lookahead Annex-B Parser

export const USB_MAGIC = Buffer.from('SP9V', 'ascii');
export const USB_HEADER_BYTES = 17;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const FLAG_KEY_FRAME = 0x01;
export const FLAG_CODEC_CONFIG = 0x02;
export const FLAG_FPS_60 = 0x04;
export const FLAG_LOW_LATENCY = 0x08;

/**
 * Encodes a single H.264 Access Unit into a v2 SP9V USB binary frame.
 * Wire layout (17 bytes + payload):
 *   [0..3]   "SP9V" ASCII magic
 *   [4]      flags bitmask (IDR, config, 60fps, low-latency)
 *   [5..12]  uint64be capture timestamp in microseconds
 *   [13..16] uint32be payload byte length
 *   [17..]   raw Annex-B H.264 payload
 */
export function encodeUsbFrame(payload, options = {}) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length === 0 || buf.length > MAX_FRAME_BYTES) {
    throw new RangeError(`Invalid USB frame payload length: ${buf.length}`);
  }
  const header = Buffer.allocUnsafe(USB_HEADER_BYTES);
  USB_MAGIC.copy(header, 0);
  let flags = 0;
  if (options.isKeyFrame) flags |= FLAG_KEY_FRAME;
  if (options.isConfig) flags |= FLAG_CODEC_CONFIG;
  if (options.fps60) flags |= FLAG_FPS_60;
  if (options.lowLatency) flags |= FLAG_LOW_LATENCY;
  header[4] = flags;
  const ptsUs = BigInt(Math.max(0, Math.round(Number(options.ptsUs ?? 0))));
  header.writeBigUInt64BE(ptsUs, 5);
  header.writeUInt32BE(buf.length, 13);
  return Buffer.concat([header, buf]);
}

/**
 * Splits an Annex-B byte buffer into individual NAL units (preserving 4-byte start codes).
 */
export function splitAnnexBNals(buffer) {
  const nals = [];
  const len = buffer.length;
  let i = 0;
  let nalStart = -1;
  let startCodeLen = 0;

  while (i < len) {
    let found = 0;
    if (i + 3 < len && buffer[i] === 0 && buffer[i + 1] === 0 && buffer[i + 2] === 0 && buffer[i + 3] === 1) {
      found = 4;
    } else if (i + 2 < len && buffer[i] === 0 && buffer[i + 1] === 0 && buffer[i + 2] === 1) {
      found = 3;
    }

    if (found > 0) {
      if (nalStart >= 0 && i > nalStart + startCodeLen) {
        const headerByte = buffer[nalStart + startCodeLen];
        nals.push({
          type: headerByte & 0x1f,
          data: buffer.subarray(nalStart, i),
          body: buffer.subarray(nalStart + startCodeLen, i),
        });
      }
      nalStart = i;
      startCodeLen = found;
      i += found;
    } else {
      i++;
    }
  }

  if (nalStart >= 0 && len > nalStart + startCodeLen) {
    const headerByte = buffer[nalStart + startCodeLen];
    nals.push({
      type: headerByte & 0x1f,
      data: buffer.subarray(nalStart, len),
      body: buffer.subarray(nalStart + startCodeLen, len),
    });
  }
  return nals;
}

/**
 * Inspects an Annex-B H.264 Access Unit and extracts SPS, PPS, IDR status, and slice presence.
 */
export function inspectAnnexBNals(buffer) {
  const nals = splitAnnexBNals(buffer);
  let sps = null;
  let pps = null;
  let isKeyFrame = false;
  let hasVcl = false;
  for (const nal of nals) {
    if (nal.type === 7) sps = normalizeStartCode(nal.data);
    else if (nal.type === 8) pps = normalizeStartCode(nal.data);
    else if (nal.type === 5) {
      isKeyFrame = true;
      hasVcl = true;
    } else if (nal.type >= 1 && nal.type <= 4) {
      hasVcl = true;
    }
  }
  return { nals, sps, pps, isKeyFrame, hasVcl };
}

export function normalizeStartCode(nalWithStartCode) {
  if (
    nalWithStartCode.length >= 4 &&
    nalWithStartCode[0] === 0 &&
    nalWithStartCode[1] === 0 &&
    nalWithStartCode[2] === 0 &&
    nalWithStartCode[3] === 1
  ) {
    return Buffer.from(nalWithStartCode);
  }
  if (
    nalWithStartCode.length >= 3 &&
    nalWithStartCode[0] === 0 &&
    nalWithStartCode[1] === 0 &&
    nalWithStartCode[2] === 1
  ) {
    return Buffer.concat([Buffer.from([0x00]), nalWithStartCode]);
  }
  return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x01]), nalWithStartCode]);
}

/**
 * Builds an AVCC decoder configuration description (sps/pps) + codec string (e.g., avc1.42e028)
 * for browser WebCodecs VideoDecoder.configure().
 */
export function buildCodecStringFromSps(spsWithStartCode) {
  if (!spsWithStartCode || spsWithStartCode.length < 8) return 'avc1.42e028';
  let offset = 0;
  if (spsWithStartCode[0] === 0 && spsWithStartCode[1] === 0 && spsWithStartCode[2] === 0 && spsWithStartCode[3] === 1) {
    offset = 4;
  } else if (spsWithStartCode[0] === 0 && spsWithStartCode[1] === 0 && spsWithStartCode[2] === 1) {
    offset = 3;
  }
  if (offset + 4 > spsWithStartCode.length) return 'avc1.42e028';
  const profile = spsWithStartCode[offset + 1].toString(16).padStart(2, '0');
  const compat = spsWithStartCode[offset + 2].toString(16).padStart(2, '0');
  const level = spsWithStartCode[offset + 3].toString(16).padStart(2, '0');
  return `avc1.${profile}${compat}${level}`;
}

/**
 * Auto-detecting zero-lookahead USB H.264 stream framer.
 * Supports:
 *   - Protocol v2 ("SP9V" length-prefixed framed packets with exact capture timestamps)
 *   - Protocol v1 (raw Annex-B H.264 stream fallback for backward compatibility & tests)
 */
export class UsbStreamFramer {
  constructor({ onFrame, onConfig, onError, defaultFps = 30 } = {}) {
    this.onFrame = onFrame || (() => {});
    this.onConfig = onConfig || (() => {});
    this.onError = onError || (() => {});
    this.defaultFps = defaultFps;
    this.reset();
  }

  reset() {
    this.mode = 'detect'; // 'detect' | 'v2' | 'annexb'
    this.buffer = Buffer.alloc(0);
    this.sps = null;
    this.pps = null;
    this.codecString = 'avc1.42e028';
    this.frameIndex = 0;
    this.pendingNals = [];
    this.pendingHasVcl = false;
    this.pendingIsKey = false;
    this.v2SyncLost = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    const arriveMs = performance.now();
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);

    if (this.mode === 'detect') {
      if (this.buffer.length < 4) return;
      if (
        this.buffer[0] === USB_MAGIC[0] &&
        this.buffer[1] === USB_MAGIC[1] &&
        this.buffer[2] === USB_MAGIC[2] &&
        this.buffer[3] === USB_MAGIC[3]
      ) {
        this.mode = 'v2';
      } else {
        this.mode = 'annexb';
      }
    }

    if (this.mode === 'v2') {
      this._drainV2(arriveMs);
    } else {
      this._drainAnnexB(arriveMs);
    }
  }

  _drainV2(arriveMs) {
    while (this.buffer.length >= USB_HEADER_BYTES) {
      if (
        this.buffer[0] !== USB_MAGIC[0] ||
        this.buffer[1] !== USB_MAGIC[1] ||
        this.buffer[2] !== USB_MAGIC[2] ||
        this.buffer[3] !== USB_MAGIC[3]
      ) {
        const nextMagic = this.buffer.indexOf(USB_MAGIC, 1);
        this.v2SyncLost++;
        if (nextMagic < 0) {
          this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - 3));
          return;
        }
        this.buffer = this.buffer.subarray(nextMagic);
        if (this.buffer.length < USB_HEADER_BYTES) return;
      }

      const flags = this.buffer[4];
      const ptsUs = Number(this.buffer.readBigUInt64BE(5));
      const payloadLen = this.buffer.readUInt32BE(13);

      if (payloadLen === 0 || payloadLen > MAX_FRAME_BYTES) {
        this.onError(new Error(`Invalid SP9V frame length ${payloadLen}; resynchronizing.`));
        this.buffer = this.buffer.subarray(4);
        continue;
      }

      const totalLen = USB_HEADER_BYTES + payloadLen;
      if (this.buffer.length < totalLen) return;

      const payload = Buffer.from(this.buffer.subarray(USB_HEADER_BYTES, totalLen));
      this.buffer = this.buffer.subarray(totalLen);

      const inspected = inspectAnnexBNals(payload);
      let configUpdated = false;
      if (inspected.sps) {
        this.sps = inspected.sps;
        this.codecString = buildCodecStringFromSps(this.sps);
        configUpdated = true;
      }
      if (inspected.pps) {
        this.pps = inspected.pps;
        configUpdated = true;
      }
      if (configUpdated && this.sps && this.pps) {
        this.onConfig({ sps: this.sps, pps: this.pps, codecString: this.codecString });
      }

      const isConfigOnly = (flags & FLAG_CODEC_CONFIG) !== 0 && !inspected.hasVcl;
      if (isConfigOnly) continue;

      const isKeyFrame = (flags & FLAG_KEY_FRAME) !== 0 || inspected.isKeyFrame;
      const fps = (flags & FLAG_FPS_60) !== 0 ? 60 : this.defaultFps;
      const lowLatency = (flags & FLAG_LOW_LATENCY) !== 0;

      this.onFrame({
        data: payload,
        isKeyFrame,
        ptsUs,
        fps,
        lowLatency,
        protocol: 'v2-framed',
        sps: this.sps,
        pps: this.pps,
        codecString: this.codecString,
        seq: ++this.frameIndex,
        arriveMs,
      });
    }
  }

  _drainAnnexB(arriveMs) {
    // Locate all Annex-B start codes in buffer; emit completed NALs immediately without buffering extra frames.
    const positions = [];
    const buf = this.buffer;
    const len = buf.length;
    for (let i = 0; i < len - 2; i++) {
      if (buf[i] === 0 && buf[i + 1] === 0) {
        if (i + 3 < len && buf[i + 2] === 0 && buf[i + 3] === 1) {
          positions.push({ index: i, scLen: 4 });
          i += 3;
        } else if (buf[i + 2] === 1) {
          positions.push({ index: i, scLen: 3 });
          i += 2;
        }
      }
    }

    if (positions.length < 2) {
      if (this.buffer.length > MAX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
      }
      return;
    }

    for (let p = 0; p < positions.length - 1; p++) {
      const start = positions[p].index;
      const scLen = positions[p].scLen;
      const end = positions[p + 1].index;
      if (end <= start + scLen) continue;
      const nalBuf = Buffer.from(buf.subarray(start, end));
      const nalType = nalBuf[scLen] & 0x1f;
      this._handleAnnexBNal(nalType, nalBuf, arriveMs);
    }

    // Retain trailing incomplete NAL starting at the last start code
    this.buffer = Buffer.from(buf.subarray(positions[positions.length - 1].index));
  }

  _handleAnnexBNal(nalType, nalBuf, arriveMs) {
    const isVcl = nalType >= 1 && nalType <= 5;
    const isAuBoundary = nalType === 9 || nalType === 7 || nalType === 8 || nalType === 6;

    // Detect start of a new coded picture: in H.264 slice headers, first_mb_in_slice == 0
    // is Exp-Golomb coded as a leading '1' bit (0x80) in the first byte after the NAL header.
    let isFirstSliceOfPicture = false;
    if (isVcl) {
      const scLen = nalBuf[2] === 1 ? 3 : 4;
      if (nalBuf.length > scLen + 1) {
        isFirstSliceOfPicture = (nalBuf[scLen + 1] & 0x80) !== 0;
      } else {
        isFirstSliceOfPicture = true;
      }
    }

    // Flush the previous complete picture only when a new Access Unit begins
    if (this.pendingHasVcl && (isAuBoundary || isFirstSliceOfPicture)) {
      this._flushPendingAnnexB(arriveMs);
    }

    if (nalType === 7) {
      this.sps = normalizeStartCode(nalBuf);
      this.codecString = buildCodecStringFromSps(this.sps);
      if (this.sps && this.pps) {
        this.onConfig({ sps: this.sps, pps: this.pps, codecString: this.codecString });
      }
    } else if (nalType === 8) {
      this.pps = normalizeStartCode(nalBuf);
      if (this.sps && this.pps) {
        this.onConfig({ sps: this.sps, pps: this.pps, codecString: this.codecString });
      }
    }

    this.pendingNals.push(nalBuf);
    if (isVcl) {
      this.pendingHasVcl = true;
      if (nalType === 5) this.pendingIsKey = true;
    }
  }

  _flushPendingAnnexB(arriveMs) {
    if (!this.pendingHasVcl || this.pendingNals.length === 0) return;
    const data = Buffer.concat(this.pendingNals);
    const isKeyFrame = this.pendingIsKey;
    this.pendingNals = [];
    this.pendingHasVcl = false;
    this.pendingIsKey = false;

    const seq = ++this.frameIndex;
    const ptsUs = Math.round(((seq - 1) * 1_000_000) / this.defaultFps);
    this.onFrame({
      data,
      isKeyFrame,
      ptsUs,
      fps: this.defaultFps,
      lowLatency: true,
      protocol: 'v1-annexb',
      sps: this.sps,
      pps: this.pps,
      codecString: this.codecString,
      seq,
      arriveMs,
    });
  }

  flush() {
    if (this.mode === 'annexb' && this.buffer.length > 4) {
      const nals = splitAnnexBNals(this.buffer);
      this.buffer = Buffer.alloc(0);
      const arriveMs = performance.now();
      for (const nal of nals) {
        this._handleAnnexBNal(nal.type, Buffer.from(nal.data), arriveMs);
      }
      this._flushPendingAnnexB(arriveMs);
    }
  }
}
