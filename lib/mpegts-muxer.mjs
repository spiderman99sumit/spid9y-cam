// SPDX-License-Identifier: GPL-2.0-only
// Spid9y Cam v2 — Pure-JS Zero-Buffer MPEG-TS Muxer (0-frame muxing latency)
// Wraps each H.264 Access Unit into 188-byte MPEG-TS packets with PAT, PMT, PCR, and 90kHz PTS.

const TS_PACKET_SIZE = 188;
const PAT_PID = 0x0000;
const PMT_PID = 0x1000;
const VIDEO_PID = 0x0100;
const AUD_NAL = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0]);

// Precomputed MPEG-2 CRC-32 table (polynomial 0x04C11DB7)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i << 24;
  for (let bit = 0; bit < 8; bit++) {
    c = (c & 0x80000000) !== 0 ? ((c << 1) ^ 0x04c11db7) >>> 0 : (c << 1) >>> 0;
  }
  CRC_TABLE[i] = c >>> 0;
}

export function mpegCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function buildPsiSectionPacket(pid, sectionBody, cc) {
  const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
  pkt[0] = 0x47;
  pkt[1] = 0x40 | ((pid >> 8) & 0x1f); // PUSI = 1
  pkt[2] = pid & 0xff;
  pkt[3] = 0x10 | (cc & 0x0f); // Payload only
  pkt[4] = 0x00; // pointer_field = 0
  sectionBody.copy(pkt, 5);
  const crc = mpegCrc32(sectionBody);
  const crcPos = 5 + sectionBody.length;
  pkt[crcPos] = (crc >>> 24) & 0xff;
  pkt[crcPos + 1] = (crc >>> 16) & 0xff;
  pkt[crcPos + 2] = (crc >>> 8) & 0xff;
  pkt[crcPos + 3] = crc & 0xff;
  return pkt;
}

function buildPatSection() {
  // table_id=0x00, section_syntax_indicator=1, section_length=13 (9 + 4 CRC)
  return Buffer.from([
    0x00, 0xb0, 0x0d,
    0x00, 0x01, // transport_stream_id = 1
    0xc1,       // version=0, current_next=1
    0x00, 0x00, // section_number=0, last_section_number=0
    0x00, 0x01, // program_number = 1
    0xe0 | ((PMT_PID >> 8) & 0x1f), PMT_PID & 0xff,
  ]);
}

function buildPmtSection() {
  // table_id=0x02, section_syntax_indicator=1, section_length=18 (14 + 4 CRC)
  return Buffer.from([
    0x02, 0xb0, 0x12,
    0x00, 0x01, // program_number = 1
    0xc1,       // version=0, current_next=1
    0x00, 0x00, // section_number=0, last_section_number=0
    0xe0 | ((VIDEO_PID >> 8) & 0x1f), VIDEO_PID & 0xff, // PCR_PID = VIDEO_PID
    0xf0, 0x00, // program_info_length = 0
    0x1b,       // stream_type = 0x1B (H.264 / AVC)
    0xe0 | ((VIDEO_PID >> 8) & 0x1f), VIDEO_PID & 0xff, // elementary_PID
    0xf0, 0x00, // ES_info_length = 0
  ]);
}

function encodePts90k(pts90k) {
  const v = BigInt(pts90k) & 0x1ffffffffn;
  return Buffer.from([
    0x21 | (Number((v >> 29n) & 0x0en)),
    Number((v >> 22n) & 0xffn),
    0x01 | (Number((v >> 14n) & 0xfen)),
    Number((v >> 7n) & 0xffn),
    0x01 | (Number((v << 1n) & 0xfen)),
  ]);
}

function writePcr(target, offset, pcrBase90k) {
  const base = BigInt(pcrBase90k) & 0x1ffffffffn;
  target[offset] = Number((base >> 25n) & 0xffn);
  target[offset + 1] = Number((base >> 17n) & 0xffn);
  target[offset + 2] = Number((base >> 9n) & 0xffn);
  target[offset + 3] = Number((base >> 1n) & 0xffn);
  target[offset + 4] = (Number(base & 1n) << 7) | 0x7e;
  target[offset + 5] = 0x00;
}

function hasStartCodePrefix(buf, nalType) {
  for (let i = 0; i < Math.min(buf.length - 4, 64); i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 0 && buf[i + 3] === 1 && i + 4 < buf.length && (buf[i + 4] & 0x1f) === nalType) return true;
      if (buf[i + 2] === 1 && (buf[i + 3] & 0x1f) === nalType) return true;
    }
  }
  return false;
}

const PAT_SECTION = buildPatSection();
const PMT_SECTION = buildPmtSection();

export class ZeroLatencyTsMuxer {
  constructor() {
    this.reset();
  }

  reset() {
    this.patCc = 0;
    this.pmtCc = 0;
    this.videoCc = 0;
    this.basePtsUs = null;
    this.lastPts90k = 0;
    this.frameCount = 0;
  }

  /**
   * Builds fresh PAT + PMT packets (376 bytes) for instant client sync.
   */
  buildPsiPackets() {
    const pat = buildPsiSectionPacket(PAT_PID, PAT_SECTION, this.patCc);
    this.patCc = (this.patCc + 1) & 0x0f;
    const pmt = buildPsiSectionPacket(PMT_PID, PMT_SECTION, this.pmtCc);
    this.pmtCc = (this.pmtCc + 1) & 0x0f;
    return Buffer.concat([pat, pmt]);
  }

  /**
   * Muxes a single H.264 Access Unit into 188-byte MPEG-TS packets immediately (0-frame delay).
   */
  muxAccessUnit({ data, isKeyFrame = false, ptsUs = 0, fps = 30, sps = null, pps = null }) {
    const chunks = [];

    // Emit PAT + PMT before every IDR keyframe (and on the very first frame)
    if (isKeyFrame || this.frameCount === 0) {
      chunks.push(this.buildPsiPackets());
    }

    // Compute clean, monotonic 90kHz PTS
    let pts90k;
    const step = Math.round(90000 / (fps || 30));
    if (ptsUs > 0) {
      if (this.basePtsUs === null) {
        this.basePtsUs = ptsUs;
        pts90k = 9000; // 100ms initial offset so PTS >= PCR cleanly
      } else {
        const deltaUs = ptsUs - this.basePtsUs;
        pts90k = 9000 + Math.round((deltaUs * 90) / 1000);
        if (pts90k <= this.lastPts90k) {
          pts90k = this.lastPts90k + step;
        }
      }
    } else {
      pts90k = this.frameCount === 0 ? 9000 : this.lastPts90k + step;
    }
    this.lastPts90k = pts90k;
    this.frameCount++;

    // Ensure AUD and (on keyframes) SPS+PPS are present in the Access Unit
    const auParts = [];
    if (!hasStartCodePrefix(data, 9)) {
      auParts.push(AUD_NAL);
    }
    if (isKeyFrame && sps && !hasStartCodePrefix(data, 7)) {
      auParts.push(sps);
    }
    if (isKeyFrame && pps && !hasStartCodePrefix(data, 8)) {
      auParts.push(pps);
    }
    auParts.push(data);
    const auBuffer = auParts.length === 1 ? auParts[0] : Buffer.concat(auParts);

    // Build PES header (14 bytes: 6-byte prefix + 3-byte flags + 5-byte PTS)
    const pesHeader = Buffer.alloc(14);
    pesHeader[0] = 0x00;
    pesHeader[1] = 0x00;
    pesHeader[2] = 0x01;
    pesHeader[3] = 0xe0; // Video stream 0
    pesHeader[4] = 0x00; // Unbounded video PES packet length
    pesHeader[5] = 0x00;
    pesHeader[6] = 0x80; // Marker bits '10'
    pesHeader[7] = 0x80; // PTS present
    pesHeader[8] = 0x05; // PES header data length = 5 bytes
    encodePts90k(pts90k).copy(pesHeader, 9);

    const pes = Buffer.concat([pesHeader, auBuffer]);
    let offset = 0;
    let firstPacket = true;

    while (offset < pes.length) {
      const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
      pkt[0] = 0x47;
      pkt[1] = (firstPacket ? 0x40 : 0x00) | ((VIDEO_PID >> 8) & 0x1f);
      pkt[2] = VIDEO_PID & 0xff;

      const remaining = pes.length - offset;

      if (firstPacket) {
        // First TS packet of every frame carries PCR (8-byte adaptation field: len=7, flags, 6-byte PCR)
        const baseAfLen = 8; // 1 byte length + 1 byte flags + 6 bytes PCR
        const maxPayload = TS_PACKET_SIZE - 4 - baseAfLen; // 176 bytes
        const payloadLen = Math.min(remaining, maxPayload);
        const stuffing = maxPayload - payloadLen;
        const afFieldLen = 7 + stuffing;

        pkt[3] = 0x30 | (this.videoCc & 0x0f); // Adaptation + Payload
        pkt[4] = afFieldLen;
        pkt[5] = (isKeyFrame ? 0x50 : 0x10); // random_access_indicator (on IDR) + PCR_flag
        writePcr(pkt, 6, Math.max(0, pts90k - 180));
        // Stuffing bytes from 12 .. 4 + afFieldLen are already 0xff
        const payloadStart = 5 + afFieldLen;
        pes.copy(pkt, payloadStart, offset, offset + payloadLen);
        offset += payloadLen;
        firstPacket = false;
      } else if (remaining < TS_PACKET_SIZE - 4) {
        // Last packet needs adaptation stuffing to hit exact 188 bytes
        const payloadLen = remaining;
        const totalAfBytes = TS_PACKET_SIZE - 4 - payloadLen;
        pkt[3] = 0x30 | (this.videoCc & 0x0f);
        pkt[4] = totalAfBytes - 1;
        if (totalAfBytes > 1) {
          pkt[5] = 0x00; // No flags; remaining bytes already 0xff
        }
        pes.copy(pkt, 4 + totalAfBytes, offset, offset + payloadLen);
        offset += payloadLen;
      } else {
        // Full 184-byte payload packet
        pkt[3] = 0x10 | (this.videoCc & 0x0f);
        pes.copy(pkt, 4, offset, offset + 184);
        offset += 184;
      }

      this.videoCc = (this.videoCc + 1) & 0x0f;
      chunks.push(pkt);
    }

    return Buffer.concat(chunks);
  }
}

/**
 * Splits a 188-byte-aligned MPEG-TS buffer into MTU-safe UDP datagrams (7 * 188 = 1316 bytes).
 */
export function chunkTsForUdp(tsBuffer, packetsPerDatagram = 7) {
  const chunkSize = TS_PACKET_SIZE * packetsPerDatagram;
  const datagrams = [];
  for (let offset = 0; offset < tsBuffer.length; offset += chunkSize) {
    datagrams.push(tsBuffer.subarray(offset, Math.min(tsBuffer.length, offset + chunkSize)));
  }
  return datagrams;
}
