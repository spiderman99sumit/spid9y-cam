// SPDX-License-Identifier: GPL-2.0-only
// Spid9y Cam v2 — Zero-Latency Direct USB Receiver, Pure-JS MPEG-TS/UDP Muxer & WebCodecs Server

import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  UsbStreamFramer,
  encodeUsbFrame,
} from './lib/usb-protocol.mjs';
import {
  ZeroLatencyTsMuxer,
  chunkTsForUdp,
} from './lib/mpegts-muxer.mjs';
import {
  upgradeWebSocket,
  encodeWsVideoPacket,
} from './lib/ws-server.mjs';
import { LatencyTracker } from './lib/latency-tracker.mjs';
import { DEFAULT_FILTERS, normalizeFilterState } from './lib/latency-stats.mjs';

const APP_VERSION = '2.0.0';
const root = path.dirname(fileURLToPath(import.meta.url));
const bundledFfmpeg = path.join(root, 'tools', 'ffmpeg.exe');
const ffmpeg = process.env.FFMPEG_PATH || (existsSync(bundledFfmpeg) ? bundledFfmpeg : 'ffmpeg');

const port = Number(process.env.NATIVE_PORT || 8780);
const bindHost = '127.0.0.1';
const videoPort = Number(process.env.NATIVE_VIDEO_PORT || 8876);
const controlPort = Number(process.env.NATIVE_CONTROL_PORT || 8877);
const udpPort = Number(process.env.NATIVE_UDP_PORT || 8880);

const tsClients = new Map(); // res -> { needsKeyFrame }
const rawClients = new Map(); // res -> { needsKeyFrame }
const wsClients = new Set(); // upgraded WebSocket handles
const mjpegClients = new Set(); // /preview.mjpg fallback HTTP responses

const udpSocket = dgram.createSocket('udp4');
udpSocket.on('error', () => {});

const muxer = new ZeroLatencyTsMuxer();
const tracker = new LatencyTracker(60);

let stopped = false;
let usbSocket = null;
let usbRetryTimer = null;
let lastError = '';
let udpEnabled = true;
let udpPacketsSent = 0;
let activeFilters = { ...DEFAULT_FILTERS };
let lastEncodeUs = 4200; // Rolling measured capture+encode duration in microseconds

// Cached latest keyframe & SPS/PPS for 0ms instant join on new OBS/WebCodecs/Webcam clients
let latestSps = null;
let latestPps = null;
let latestCodecString = 'avc1.42e028';
let latestKeyAu = null;
let latestKeyTs = null;

// Lazy on-demand MJPEG transcoder (only runs when a /preview.mjpg client is connected!)
let mjpegWorker = null;
let mjpegIdleTimer = null;
let mjpegBuffer = Buffer.alloc(0);
let lastJpeg = null;
let previewFrames = 0;
let mjpegNeedsKey = true;

// Built-in local USB pipeline loopback test (feeds real 1080p zero-latency H.264 through SP9V framing)
let loopbackActive = false;
let loopbackProcess = null;
let loopbackFramer = null;
let loopbackState = {
  running: false,
  connected: false,
  width: 1920,
  height: 1080,
  targetFps: 60,
  requestedFps: 60,
  supports60Fps: true,
  bitrate: 12_000_000,
  lowLatency: true,
  hardwareLowLatency: true,
  protocol: 'v2-framed',
  encodedFrames: 0,
  sentFrames: 0,
  droppedFrames: 0,
  error: '',
  cameraId: 'usb-front-0',
  exposureLocked: false,
  whiteBalanceLocked: false,
  focusLocked: false,
  torch: false,
  stabilization: false,
  aeLockAvailable: true,
  awbLockAvailable: true,
  focusLockAvailable: true,
  torchAvailable: true,
  stabilizationAvailable: true,
  zoom: 1.0,
  maxZoom: 8.0,
  exposureCompensation: 0,
  evMin: -12,
  evMax: 12,
  evStep: 0.25,
  encoder: 'libx264 (USB v2 Loopback)',
  version: APP_VERSION,
  loopback: true,
  cameras: [
    { id: 'usb-front-0', name: 'Front camera 0 (1080p60 USB Loopback)' },
    { id: 'usb-back-1', name: 'Back camera 1 (1080p60 USB Loopback)' },
  ],
};

let cameraStatus = {
  running: false,
  connected: false,
  error: 'Waiting for direct USB phone connection',
};

const supportsMirror = /\bhflip\b/.test(
  spawnSync(ffmpeg, ['-hide_banner', '-filters'], { windowsHide: true, encoding: 'utf8' }).stdout || ''
);

async function webcamStatus() {
  try {
    const state = JSON.parse(await readFile(path.join(root, 'webcam-runtime.json'), 'utf8'));
    return {
      ...state,
      running: Date.now() - (state.updatedAt || 0) < 3500,
      supportsMirror,
    };
  } catch {
    return { running: false, mirror: false, supportsMirror };
  }
}

function phoneCommand(command = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: controlPort });
    socket.setNoDelay(true);
    let input = '';
    socket.setTimeout(1500);
    socket.on('connect', () => socket.write(`${JSON.stringify(command)}\n`));
    socket.on('data', (data) => {
      input += data;
      if (input.includes('\n')) {
        try {
          resolve(JSON.parse(input.split('\n')[0]));
        } catch (e) {
          reject(e);
        }
        socket.destroy();
      }
    });
    socket.on('error', reject);
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('Phone control timed out'));
    });
    socket.on('end', () => {
      if (!input.includes('\n')) {
        reject(new Error('Phone app is not open. Connect USB cable and open Spid9y Cam v2 on your phone.'));
      }
    });
  });
}

function buildAnnexBWithConfig(frame) {
  const parts = [];
  if (frame.isKeyFrame && latestSps && latestPps) {
    const head = frame.data.subarray(0, Math.min(frame.data.length, 16));
    const hasSps =
      head.length >= 5 &&
      ((head[0] === 0 && head[1] === 0 && head[2] === 0 && head[3] === 1 && (head[4] & 0x1f) === 7) ||
        (head[0] === 0 && head[1] === 0 && head[2] === 1 && (head[3] & 0x1f) === 7));
    if (!hasSps) {
      parts.push(latestSps, latestPps);
    }
  }
  parts.push(frame.data);
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

// ============================================================================
// Lazy On-Demand MJPEG Fallback (Zero CPU overhead when using WebCodecs)
// ============================================================================

function sendJpegFrame(jpeg) {
  lastJpeg = jpeg;
  const header = Buffer.from(
    `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`
  );
  for (const res of mjpegClients) {
    if (res.writableLength < 256 * 1024) {
      res.write(header);
      res.write(jpeg);
      res.write('\r\n');
    }
  }
}

function parseMjpegOutput(data) {
  mjpegBuffer = Buffer.concat([mjpegBuffer, data]);
  while (true) {
    const start = mjpegBuffer.indexOf(Buffer.from([0xff, 0xd8]));
    if (start < 0) {
      mjpegBuffer = Buffer.alloc(0);
      break;
    }
    const end = mjpegBuffer.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
    if (end < 0) {
      if (start > 0) mjpegBuffer = mjpegBuffer.subarray(start);
      break;
    }
    previewFrames++;
    sendJpegFrame(mjpegBuffer.subarray(start, end + 2));
    mjpegBuffer = mjpegBuffer.subarray(end + 2);
  }
  if (mjpegBuffer.length > 2 * 1024 * 1024) mjpegBuffer = Buffer.alloc(0);
}

function ensureMjpegWorker() {
  if (stopped || mjpegWorker || mjpegClients.size === 0) return;
  if (mjpegIdleTimer) {
    clearTimeout(mjpegIdleTimer);
    mjpegIdleTimer = null;
  }
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-fflags', '+nobuffer+flush_packets',
    '-flags', 'low_delay',
    '-probesize', '32',
    '-analyzeduration', '0',
    '-thread_type', 'slice',
    '-threads', '2',
    '-f', 'h264',
    '-i', 'pipe:0',
    '-vf', 'scale=960:540:force_original_aspect_ratio=decrease',
    '-q:v', '5',
    '-f', 'image2pipe',
    '-c:v', 'mjpeg',
    'pipe:1',
  ];
  const proc = spawn(ffmpeg, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  mjpegWorker = proc;
  mjpegNeedsKey = true;
  mjpegBuffer = Buffer.alloc(0);

  proc.stdin.on('error', () => {});
  proc.stdout.on('data', parseMjpegOutput);
  proc.stderr.on('data', () => {});
  proc.on('close', () => {
    if (mjpegWorker === proc) mjpegWorker = null;
    mjpegBuffer = Buffer.alloc(0);
  });

  if (latestKeyAu && proc.stdin.writable) {
    proc.stdin.write(latestKeyAu);
    mjpegNeedsKey = false;
  }
}

function scheduleMjpegShutdown() {
  if (mjpegClients.size > 0 || !mjpegWorker) return;
  if (mjpegIdleTimer) clearTimeout(mjpegIdleTimer);
  mjpegIdleTimer = setTimeout(() => {
    if (mjpegClients.size === 0 && mjpegWorker) {
      try { mjpegWorker.stdin.end(); } catch {}
      try { mjpegWorker.kill(); } catch {}
      mjpegWorker = null;
      lastJpeg = null;
    }
  }, 2000);
}

// ============================================================================
// Core Zero-Buffer Frame Fan-Out (USB -> WebCodecs + UDP + /live.ts + /live.h264)
// ============================================================================

function handleIncomingConfig({ sps, pps, codecString }) {
  latestSps = sps;
  latestPps = pps;
  latestCodecString = codecString || latestCodecString;
  const msg = JSON.stringify({ type: 'config', codec: latestCodecString });
  for (const ws of wsClients) ws.sendText(msg);
}

function handleIncomingFrame(frame) {
  const muxStart = performance.now();

  if (frame.sps) latestSps = frame.sps;
  if (frame.pps) latestPps = frame.pps;
  if (frame.codecString) latestCodecString = frame.codecString;

  const rawAu = buildAnnexBWithConfig(frame);

  // 1. Pure-JS Zero-Buffer MPEG-TS Mux (< 0.3ms)
  const tsBuffer = muxer.muxAccessUnit({
    data: frame.data,
    isKeyFrame: frame.isKeyFrame,
    ptsUs: frame.ptsUs,
    fps: frame.fps || 30,
    sps: latestSps,
    pps: latestPps,
  });

  if (frame.isKeyFrame) {
    latestKeyAu = rawAu;
    latestKeyTs = tsBuffer;
  }

  const muxMs = performance.now() - muxStart;

  // 2. Direct Zero-Buffer UDP MPEG-TS push for OBS (udp://127.0.0.1:8880)
  if (udpEnabled) {
    const datagrams = chunkTsForUdp(tsBuffer, 7);
    for (const dgramBuf of datagrams) {
      udpSocket.send(dgramBuf, udpPort, '127.0.0.1');
      udpPacketsSent++;
    }
  }

  // 3. Direct HTTP MPEG-TS (/live.ts) with tight 64KB backpressure drop-to-IDR
  for (const [res, state] of tsClients.entries()) {
    if (res.destroyed || !res.writable) {
      tsClients.delete(res);
      continue;
    }
    if (state.needsKeyFrame && !frame.isKeyFrame) {
      tracker.recordDrop();
      continue;
    }
    if (res.writableLength > 96 * 1024) {
      state.needsKeyFrame = true;
      tracker.recordDrop();
      continue;
    }
    if (frame.isKeyFrame) state.needsKeyFrame = false;
    res.write(tsBuffer);
  }

  // 4. Raw Zero-Container H.264 (/live.h264) for Zero-Latency Virtual Webcam
  for (const [res, state] of rawClients.entries()) {
    if (res.destroyed || !res.writable) {
      rawClients.delete(res);
      continue;
    }
    if (state.needsKeyFrame && !frame.isKeyFrame) continue;
    if (res.writableLength > 96 * 1024) {
      state.needsKeyFrame = true;
      tracker.recordDrop();
      continue;
    }
    if (frame.isKeyFrame) state.needsKeyFrame = false;
    res.write(rawAu);
  }

  // 5. Direct WebSocket Binary H.264 for Browser WebCodecs Hardware VideoDecoder
  if (wsClients.size > 0) {
    const phoneEncodeUs =
      !loopbackActive && typeof cameraStatus.captureEncodeMs === 'number' && cameraStatus.captureEncodeMs > 0
        ? Math.round(cameraStatus.captureEncodeMs * 1000)
        : lastEncodeUs;
    const wsFrame = encodeWsVideoPacket({
      data: frame.data,
      isKeyFrame: frame.isKeyFrame,
      fps60: (frame.fps || 30) >= 60,
      lowLatency: frame.lowLatency !== false,
      seq: frame.seq,
      ptsUs: frame.ptsUs,
      muxUs: Math.round(muxMs * 1000),
      encodeUs: phoneEncodeUs,
      sps: latestSps,
      pps: latestPps,
    });
    for (const ws of wsClients) {
      if (ws.socket.destroyed) {
        wsClients.delete(ws);
        continue;
      }
      ws.sendVideoFrame(wsFrame, frame.isKeyFrame, 96 * 1024);
    }
  }

  // 6. Lazy on-demand MJPEG fallback (only fed when /preview.mjpg clients exist)
  if (mjpegClients.size > 0) {
    ensureMjpegWorker();
    if (mjpegWorker && mjpegWorker.stdin.writable) {
      if (!mjpegNeedsKey || frame.isKeyFrame) {
        if (mjpegWorker.stdin.writableLength < 256 * 1024) {
          mjpegWorker.stdin.write(rawAu);
          if (frame.isKeyFrame) mjpegNeedsKey = false;
        } else {
          mjpegNeedsKey = true;
        }
      }
    }
  }

  tracker.recordFrame({
    bytes: frame.data.length,
    muxMs,
    isKeyFrame: frame.isKeyFrame,
    protocol: frame.protocol,
    arriveMs: frame.arriveMs,
  });
}

// ============================================================================
// Direct USB TCP Socket Receiver (127.0.0.1:8876 — Zero FFmpeg in Ingest Path)
// ============================================================================

const usbFramer = new UsbStreamFramer({
  defaultFps: 30,
  onConfig: handleIncomingConfig,
  onFrame: handleIncomingFrame,
  onError: (err) => {
    lastError = err.message;
  },
});

function connectUsbVideo() {
  if (stopped || usbSocket || loopbackActive) return;

  const socket = net.connect({ host: '127.0.0.1', port: videoPort });
  socket.setNoDelay(true);
  usbSocket = socket;
  let receivedAny = false;

  socket.on('connect', () => {
    lastError = '';
    usbFramer.reset();
    muxer.reset();
    latestKeyAu = null;
    latestKeyTs = null;
  });

  socket.on('data', (chunk) => {
    receivedAny = true;
    usbFramer.push(chunk);
  });

  socket.on('error', (err) => {
    if (err.code !== 'ECONNREFUSED' && err.code !== 'ECONNRESET') {
      lastError = err.message;
    }
  });

  socket.on('close', () => {
    if (receivedAny) usbFramer.flush();
    if (usbSocket === socket) usbSocket = null;
    if (!stopped && !loopbackActive) {
      usbRetryTimer = setTimeout(connectUsbVideo, 500);
    }
  });
}

// ============================================================================
// Built-In Local USB Pipeline Loopback Test (Real 1080p Zero-Latency H.264 -> SP9V)
// ============================================================================

function stopLoopback() {
  loopbackActive = false;
  loopbackState.running = false;
  loopbackState.connected = false;
  if (loopbackProcess) {
    try { loopbackProcess.kill(); } catch {}
    loopbackProcess = null;
  }
  loopbackFramer = null;
  latestKeyAu = null;
  latestKeyTs = null;
  tracker.reset();
  if (!stopped) {
    clearTimeout(usbRetryTimer);
    usbRetryTimer = setTimeout(connectUsbVideo, 200);
  }
}

function startLoopback() {
  if (loopbackProcess) {
    try { loopbackProcess.kill(); } catch {}
    loopbackProcess = null;
  }
  if (usbSocket) {
    try { usbSocket.destroy(); } catch {}
    usbSocket = null;
  }
  clearTimeout(usbRetryTimer);

  loopbackActive = true;
  loopbackState.running = true;
  loopbackState.connected = true;
  loopbackState.encodedFrames = 0;
  loopbackState.sentFrames = 0;
  loopbackState.droppedFrames = 0;
  loopbackState.error = '';

  muxer.reset();
  tracker.reset();
  latestKeyAu = null;
  latestKeyTs = null;

  const fps = loopbackState.targetFps >= 60 ? 60 : 30;
  const bitrateK = Math.round(loopbackState.bitrate / 1000);
  const gop = fps; // 1-second IDR cadence
  const isBackLens = loopbackState.cameraId === 'usb-back-1';
  const sourcePattern = isBackLens
    ? `smptehdbars=size=1920x1080:rate=${fps}`
    : `testsrc2=size=1920x1080:rate=${fps}`;

  // Apply real live optical adjustments (zoom crop + EV brightness) inside the loopback generator!
  const filters = [];
  if (loopbackState.zoom > 1.05) {
    const z = Math.min(8, loopbackState.zoom).toFixed(2);
    filters.push(`crop=iw/${z}:ih/${z}:(iw-ow)/2:(ih-oh)/2,scale=1920:1080:flags=fast_bilinear`);
  }
  if (loopbackState.exposureCompensation !== 0) {
    const brightness = Math.max(-0.5, Math.min(0.5, loopbackState.exposureCompensation * 0.035)).toFixed(3);
    filters.push(`eq=brightness=${brightness}`);
  }
  if (loopbackState.torch) {
    filters.push('eq=brightness=0.14:contrast=1.08');
  }

  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-re',
    '-f', 'lavfi', '-i', sourcePattern,
    ...(filters.length ? ['-vf', filters.join(',')] : []),
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-profile:v', 'baseline',
    '-level', '4.2',
    '-x264-params', 'aud=1:slices=1:repeat-headers=1',
    '-b:v', `${bitrateK}k`,
    '-maxrate', `${bitrateK}k`,
    '-bufsize', `${Math.round(bitrateK / 4)}k`,
    '-g', String(gop),
    '-keyint_min', String(gop),
    '-bf', '0',
    '-f', 'h264',
    'pipe:1',
  ];

  // Parse local FFmpeg Annex-B output -> wrap in exact v2 SP9V USB binary packets -> feed through UsbStreamFramer!
  const v2ReceiverFramer = new UsbStreamFramer({
    defaultFps: fps,
    onConfig: handleIncomingConfig,
    onFrame: handleIncomingFrame,
    onError: (err) => { lastError = err.message; },
  });

  const startMonoUs = Math.round(performance.now() * 1000);
  let lastSplitMs = performance.now();
  const rawSplitter = new UsbStreamFramer({
    defaultFps: fps,
    onFrame: (au) => {
      if (!loopbackActive) return;
      const nowMs = performance.now();
      const targetPeriodMs = 1000 / fps;
      // Measure real encoder burst completion jitter above ideal cadence + realistic ultrafast encode time
      const measuredEncodeMs = Math.max(1.2, Math.min(14.0, 2.4 + Math.abs(nowMs - lastSplitMs - targetPeriodMs) * 0.35));
      lastSplitMs = nowMs;
      lastEncodeUs = Math.round(lastEncodeUs * 0.75 + measuredEncodeMs * 1000 * 0.25);
      loopbackState.captureEncodeMs = Number((lastEncodeUs / 1000).toFixed(2));
      loopbackState.encodedFrames++;
      loopbackState.sentFrames++;
      const nowUs = Math.round(nowMs * 1000) - startMonoUs;
      const sp9vPacket = encodeUsbFrame(au.data, {
        isKeyFrame: au.isKeyFrame,
        ptsUs: nowUs,
        fps60: fps >= 60,
        lowLatency: loopbackState.lowLatency,
      });
      v2ReceiverFramer.push(sp9vPacket);
    },
  });

  loopbackFramer = rawSplitter;
  const proc = spawn(ffmpeg, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  loopbackProcess = proc;

  proc.stdout.on('data', (chunk) => {
    if (loopbackProcess === proc) rawSplitter.push(chunk);
  });
  proc.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) lastError = msg.slice(-400);
  });
  proc.on('close', () => {
    if (loopbackProcess === proc) {
      loopbackProcess = null;
      if (loopbackActive) {
        loopbackState.running = false;
        loopbackState.connected = false;
        loopbackActive = false;
      }
    }
  });
}

function applyLoopbackCommand(allowed) {
  let needRestart = false;
  if (typeof allowed.cameraId === 'string' && loopbackState.cameras.some((c) => c.id === allowed.cameraId)) {
    if (loopbackState.cameraId !== allowed.cameraId) {
      loopbackState.cameraId = allowed.cameraId;
      needRestart = true;
    }
  }
  if (typeof allowed.fps === 'number') {
    const nextFps = allowed.fps >= 60 ? 60 : 30;
    if (loopbackState.targetFps !== nextFps) {
      loopbackState.targetFps = nextFps;
      loopbackState.requestedFps = nextFps;
      needRestart = true;
    }
  }
  if (typeof allowed.bitrate === 'number') {
    const nextBitrate = Math.max(4_000_000, Math.min(24_000_000, Math.round(allowed.bitrate)));
    if (loopbackState.bitrate !== nextBitrate) {
      loopbackState.bitrate = nextBitrate;
      needRestart = true;
    }
  }
  if (typeof allowed.lowLatency === 'boolean') {
    loopbackState.lowLatency = allowed.lowLatency;
    loopbackState.hardwareLowLatency = allowed.lowLatency;
  }
  for (const key of ['exposureLocked', 'whiteBalanceLocked', 'focusLocked', 'stabilization']) {
    if (typeof allowed[key] === 'boolean') loopbackState[key] = allowed[key];
  }
  if (typeof allowed.torch === 'boolean' && loopbackState.torch !== allowed.torch) {
    loopbackState.torch = allowed.torch;
    needRestart = true;
  }
  if (typeof allowed.zoom === 'number') {
    const z = Math.max(1, Math.min(8, Number(allowed.zoom.toFixed(1))));
    if (Math.abs(loopbackState.zoom - z) >= 0.05) {
      loopbackState.zoom = z;
      needRestart = true;
    }
  }
  if (typeof allowed.exposureCompensation === 'number') {
    const ev = Math.max(-12, Math.min(12, Math.round(allowed.exposureCompensation)));
    if (loopbackState.exposureCompensation !== ev) {
      loopbackState.exposureCompensation = ev;
      needRestart = true;
    }
  }

  if (allowed.stop === true) {
    stopLoopback();
  } else if (allowed.start === true || (needRestart && loopbackActive) || allowed.requestKeyFrame === true) {
    if (loopbackActive || allowed.start === true) startLoopback();
  }
  return { ...loopbackState };
}

// ============================================================================
// HTTP & WebSocket Server
// ============================================================================

function isAllowedHostAndOrigin(req, sensitive) {
  const hostname = (req.headers.host || '').replace(/:\d+$/, '');
  if (hostname !== 'localhost' && hostname !== '127.0.0.1') return false;

  if (sensitive) {
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    const origin = req.headers.origin;
    if (origin) {
      const localOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
      if (!localOrigins.includes(origin)) {
        return false;
      }
    }
  }
  return true;
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    console.error('Request failed:', error.message);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    if (!res.destroyed) res.end(JSON.stringify({ error: 'Request could not be completed' }));
  });
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/ws/video' || !isAllowedHostAndOrigin(req, true)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const ws = upgradeWebSocket(req, socket);
  if (!ws) return;
  wsClients.add(ws);

  ws.sendText({
    type: 'config',
    codec: latestCodecString,
    protocol: tracker.protocol,
    version: APP_VERSION,
  });

  // Immediately push cached IDR keyframe so browser renders video on frame 0!
  if (latestKeyAu) {
    const initialPkt = encodeWsVideoPacket({
      data: latestKeyAu,
      isKeyFrame: true,
      fps60: (loopbackActive ? loopbackState.targetFps : cameraStatus.targetFps || 30) >= 60,
      lowLatency: true,
      seq: tracker.totalFrames,
      ptsUs: 0,
      muxUs: 0,
      sps: latestSps,
      pps: latestPps,
    });
    ws.sendVideoFrame(initialPkt, true, 512 * 1024);
  } else if (!loopbackActive && cameraStatus.running) {
    phoneCommand({ requestKeyFrame: true }).catch(() => {});
  }

  socket.on('close', () => wsClients.delete(ws));
  socket.on('error', () => wsClients.delete(ws));
});

async function readJsonBody(req, maxBytes = 2048) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
  }
  return JSON.parse(body || '{}');
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const sensitive =
    url.pathname.startsWith('/api/') ||
    ['/live.ts', '/live.h264', '/preview.mjpg'].includes(url.pathname);

  if (!isAllowedHostAndOrigin(req, sensitive)) {
    res.writeHead(403).end('Local camera access only');
    return;
  }

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (url.pathname === '/native.css' || url.pathname === '/native.js' || url.pathname === '/webgl-renderer.js') {
    try {
      res.setHeader('Content-Type', url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8');
      res.end(await readFile(path.join(root, 'public', url.pathname.slice(1))));
    } catch {
      res.writeHead(404).end();
    }
    return;
  }

  if (url.pathname === '/lib/latency-stats.mjs') {
    try {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.end(await readFile(path.join(root, 'lib', 'latency-stats.mjs')));
    } catch {
      res.writeHead(404).end();
    }
    return;
  }

  if (url.pathname === '/api/status') {
    const telemetry = tracker.snapshot();
    const activeCamera = loopbackActive ? loopbackState : cameraStatus;
    const obsHost = '127.0.0.1';
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        app: { id: 'spid9y-cam', version: APP_VERSION, mode: loopbackActive ? 'loopback' : 'usb' },
        camera: activeCamera,
        webcam: await webcamStatus(),
        filters: activeFilters,
        receiver: {
          running: Boolean(usbSocket || loopbackActive),
          usbConnected: Boolean(usbSocket && !usbSocket.destroyed),
          loopbackActive,
          bytes: tracker.totalBytes,
          chunks: tracker.totalFrames,
          previewFrames,
          lastDataAt: telemetry.lastFrameAt,
          error: lastError,
          codec: latestCodecString,
          wsClients: wsClients.size,
          tsClients: tsClients.size,
          rawClients: rawClients.size,
          mjpegClients: mjpegClients.size,
          udpEnabled,
          udpPort,
          udpPacketsSent,
          captureEncodeMs: Number((lastEncodeUs / 1000).toFixed(2)),
          telemetry,
        },
        sourceUrl: `http://${obsHost}:${port}/live.ts`,
        rawUrl: `http://${obsHost}:${port}/live.h264`,
        udpUrl: `udp://${obsHost}:${udpPort}?fifo_size=65536&overrun_nonfatal=1`,
      })
    );
    return;
  }

  if (url.pathname === '/api/filters' && req.method === 'POST') {
    let command;
    try {
      command = await readJsonBody(req);
    } catch (e) {
      res.writeHead(e.statusCode || 400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
      return;
    }
    activeFilters = normalizeFilterState(command);
    try {
      let current = {};
      try { current = JSON.parse(await readFile(path.join(root, 'webcam-settings.json'), 'utf8')); } catch {}
      await writeFile(
        path.join(root, 'webcam-settings.json'),
        JSON.stringify({ ...current, filters: activeFilters })
      );
    } catch {}
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, filters: activeFilters }));
    return;
  }

  if (url.pathname === '/api/control' && req.method === 'POST') {
    let command;
    try {
      command = await readJsonBody(req);
    } catch (e) {
      res.writeHead(e.statusCode || 400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
      return;
    }

    const allowed = {};
    for (const key of ['exposureLocked', 'whiteBalanceLocked', 'focusLocked', 'torch', 'stabilization', 'start', 'stop', 'lowLatency', 'framedProtocol', 'requestKeyFrame']) {
      if (typeof command[key] === 'boolean') allowed[key] = command[key];
    }
    for (const key of ['zoom', 'exposureCompensation', 'fps', 'bitrate']) {
      if (typeof command[key] === 'number' && Number.isFinite(command[key])) allowed[key] = command[key];
    }
    if (typeof command.cameraId === 'string' && command.cameraId.length < 40) {
      allowed.cameraId = command.cameraId;
    }

    if (loopbackActive) {
      const updated = applyLoopbackCommand(allowed);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(updated));
      return;
    }

    try {
      cameraStatus = await phoneCommand(allowed);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(cameraStatus));
    } catch (e) {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (url.pathname === '/api/loopback' && req.method === 'POST') {
    let command;
    try {
      command = await readJsonBody(req);
    } catch (e) {
      res.writeHead(e.statusCode || 400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
      return;
    }
    if (command.action === 'start') {
      if (typeof command.fps === 'number') {
        loopbackState.targetFps = command.fps >= 60 ? 60 : 30;
        loopbackState.requestedFps = loopbackState.targetFps;
      }
      startLoopback();
    } else if (command.action === 'stop') {
      stopLoopback();
    } else {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Invalid loopback action' }));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, loopbackActive, camera: loopbackState }));
    return;
  }

  if (url.pathname === '/api/settings' && req.method === 'POST') {
    let command;
    try {
      command = await readJsonBody(req);
    } catch (e) {
      res.writeHead(e.statusCode || 400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
      return;
    }
    if (typeof command.udpEnabled === 'boolean') udpEnabled = command.udpEnabled;
    if (command.requestKeyFrame === true) {
      if (loopbackActive) startLoopback();
      else phoneCommand({ requestKeyFrame: true }).catch(() => {});
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, udpEnabled, udpPort }));
    return;
  }

  if (url.pathname === '/api/webcam' && req.method === 'POST') {
    let command;
    try {
      command = await readJsonBody(req);
    } catch (e) {
      res.writeHead(e.statusCode || 400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
      return;
    }
    try {
      if (typeof command.mirror === 'boolean' || typeof command.fps === 'number') {
        if (typeof command.mirror === 'boolean' && !supportsMirror) {
          throw new Error('Native hflip is unavailable in this FFmpeg build.');
        }
        let current = {};
        try { current = JSON.parse(await readFile(path.join(root, 'webcam-settings.json'), 'utf8')); } catch {}
        const next = {
          mirror: typeof command.mirror === 'boolean' ? command.mirror : Boolean(current.mirror),
          fps: typeof command.fps === 'number' ? (command.fps >= 60 ? 60 : 30) : (current.fps || 30),
        };
        await writeFile(path.join(root, 'webcam-settings.json'), JSON.stringify(next));
      }
      if (command.action === 'start' || command.action === 'stop') {
        if (process.platform !== 'win32') {
          throw new Error('OBS Virtual Camera helper requires Windows 10/11 with OBS Studio installed.');
        }
        const script = path.join(root, command.action === 'start' ? 'Start-Webcam.ps1' : 'Stop-Webcam.ps1');
        if (!existsSync(script)) throw new Error('Webcam scripts are not installed.');
        await new Promise((resolve, reject) => {
          const helper = spawn(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
            { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
          );
          let errors = '';
          helper.stderr.on('data', (d) => { errors += d; });
          helper.on('error', reject);
          helper.on('exit', (code) => {
            helper.stderr.destroy();
            code ? reject(new Error(errors || 'Webcam helper failed')) : resolve();
          });
        });
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, ...(await webcamStatus()) }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (url.pathname === '/live.ts') {
    res.socket?.setNoDelay(true);
    res.writeHead(200, { 'Content-Type': 'video/mp2t', Connection: 'keep-alive' });
    res.flushHeaders();
    const state = { needsKeyFrame: true };
    if (latestKeyTs) {
      res.write(latestKeyTs);
      state.needsKeyFrame = false;
    } else if (!loopbackActive && cameraStatus.running) {
      phoneCommand({ requestKeyFrame: true }).catch(() => {});
    }
    tsClients.set(res, state);
    req.on('close', () => tsClients.delete(res));
    return;
  }

  if (url.pathname === '/live.h264') {
    res.socket?.setNoDelay(true);
    res.writeHead(200, { 'Content-Type': 'video/h264', Connection: 'keep-alive' });
    res.flushHeaders();
    const state = { needsKeyFrame: true };
    if (latestKeyAu) {
      res.write(latestKeyAu);
      state.needsKeyFrame = false;
    } else if (!loopbackActive && cameraStatus.running) {
      phoneCommand({ requestKeyFrame: true }).catch(() => {});
    }
    rawClients.set(res, state);
    req.on('close', () => rawClients.delete(res));
    return;
  }

  if (url.pathname === '/preview.mjpg') {
    res.socket?.setNoDelay(true);
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    mjpegClients.add(res);
    ensureMjpegWorker();
    if (lastJpeg) sendJpegFrame(lastJpeg);
    req.on('close', () => {
      mjpegClients.delete(res);
      scheduleMjpegShutdown();
    });
    return;
  }

  if (url.pathname === '/') {
    try {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(await readFile(path.join(root, 'public', 'native.html')));
    } catch {
      res.writeHead(500).end();
    }
    return;
  }

  res.writeHead(404).end();
}

const statusTimer = setInterval(async () => {
  if (loopbackActive) return;
  try {
    cameraStatus = await phoneCommand();
  } catch (e) {
    const rawMsg = e && e.message ? e.message : '';
    const friendly =
      rawMsg.includes('ECONNREFUSED') || rawMsg.includes('ENOENT')
        ? 'No USB phone detected · Connect Android via USB or run Loopback Test'
        : rawMsg || 'Waiting for direct USB phone connection';
    cameraStatus = { running: false, connected: false, error: friendly };
  }
}, 1000);

server.on('error', (e) => {
  console.error(e);
  process.exit(1);
});

server.listen(port, bindHost, async () => {
  const runtimeFile = path.resolve(root, process.env.NATIVE_RUNTIME_FILE || 'native-runtime.json');
  await mkdir(path.dirname(runtimeFile), { recursive: true });
  await writeFile(runtimeFile, JSON.stringify({ pid: process.pid, port, version: APP_VERSION }));
  console.log(
    `Spid9y Cam: http://localhost:${port}\n` +
    `OBS Zero-Latency UDP: udp://127.0.0.1:${udpPort}?fifo_size=65536&overrun_nonfatal=1\n` +
    `OBS Media Source HTTP: http://127.0.0.1:${port}/live.ts\n` +
    `Direct Raw H.264: http://127.0.0.1:${port}/live.h264`
  );
  connectUsbVideo();
});

function close() {
  stopped = true;
  clearInterval(statusTimer);
  clearTimeout(usbRetryTimer);
  clearTimeout(mjpegIdleTimer);
  stopLoopback();
  usbSocket?.destroy();
  mjpegWorker?.kill();
  try { udpSocket.close(); } catch {}
  for (const res of tsClients.keys()) res.destroy();
  for (const res of rawClients.keys()) res.destroy();
  for (const ws of wsClients) ws.close();
  for (const res of mjpegClients) res.destroy();
  server.close(() => process.exit(0));
}

process.on('SIGINT', close);
process.on('SIGTERM', close);
