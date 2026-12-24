// SPDX-License-Identifier: GPL-2.0-only
// Spid9y Cam v2 — Direct WebCodecs + Single-Pass WebGL GPU Filter Renderer & Real-Time Latency Monitor

import { DirectVideoRenderer } from '/webgl-renderer.js';
import {
  DEFAULT_FILTERS,
  FILTER_PRESETS,
  RealtimeLatencyMonitor,
  normalizeFilterState,
} from '/lib/latency-stats.mjs';

const $ = (id) => document.getElementById(id);

let camera = {};
let webcam = {};
let receiver = {};
let busy = false;
let cameraListSig = '';
let webSamples = [];
let pendingMirror = null;
let monitorMirrored = false;
let showLatencyHud = true;
let filters = { ...DEFAULT_FILTERS };
let filterSyncTimer = null;

// Decoder state: 'webcodecs' | 'mjpeg'
const supportsWebCodecs = typeof window.VideoDecoder === 'function' && typeof window.EncodedVideoChunk === 'function';
let decoderMode = supportsWebCodecs ? 'webcodecs' : 'mjpeg';
let ws = null;
let wsReconnectTimer = null;
let videoDecoder = null;
let configuredCodec = '';
let waitingForKeyFrame = true;
let decodedFrameCount = 0;
let lastVideoFrameAt = 0;
const pendingFrameMeta = new Map(); // ptsUs -> { submitMs, muxMs, encodeMs }
let emaDecodeMs = 0;
let emaShaderMs = 0;
let lastGraphDrawAt = 0;

const canvas = $('video-canvas');
const renderer = new DirectVideoRenderer(canvas);
const latencyMonitor = new RealtimeLatencyMonitor(60);
const mjpegImg = $('preview-fallback');
const graphCanvas = $('latency-graph');
const graphCtx = graphCanvas ? graphCanvas.getContext('2d') : null;

const toggles = [
  ['ae', 'aeLockAvailable', 'exposureLocked'],
  ['awb', 'awbLockAvailable', 'whiteBalanceLocked'],
  ['focus', 'focusLockAvailable', 'focusLocked'],
  ['torch', 'torchAvailable', 'torch'],
  ['stabilization', 'stabilizationAvailable', 'stabilization'],
];

const filterSliders = [
  ['filter-smooth', 'smooth', 'filter-smooth-val', (v) => `${v}%`],
  ['filter-sharpen', 'sharpen', 'filter-sharpen-val', (v) => `${v}%`],
  ['filter-brightness', 'brightness', 'filter-brightness-val', (v) => (v > 0 ? `+${v}` : `${v}`)],
  ['filter-warmth', 'warmth', 'filter-warmth-val', (v) => (v > 0 ? `+${v}` : `${v}`)],
  ['filter-contrast', 'contrast', 'filter-contrast-val', (v) => (v > 0 ? `+${v}` : `${v}`)],
  ['filter-saturation', 'saturation', 'filter-saturation-val', (v) => (v > 0 ? `+${v}` : `${v}`)],
];

function rate(list, count) {
  const time = performance.now();
  if (list.length && count < list.at(-1)[1]) list.length = 0;
  list.push([time, count || 0]);
  if (list.length > 7) list.shift();
  return list.length > 1 ? ((list.at(-1)[1] - list[0][1]) * 1000) / (time - list[0][0]) : 0;
}

// ============================================================================
// Tab Navigation & Direct Viewfinder Mode
// ============================================================================

const tabButtons = Array.from(document.querySelectorAll('.nav-tab'));
const tabPanels = {
  monitor: $('panel-monitor'),
  outputs: $('panel-outputs'),
  pipeline: $('panel-pipeline'),
  setup: $('panel-setup'),
};

function selectTab(name) {
  for (const btn of tabButtons) {
    const active = btn.dataset.tab === name;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  for (const [key, panel] of Object.entries(tabPanels)) {
    panel.hidden = key !== name;
  }
}

for (const btn of tabButtons) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    selectTab(target);
    if (target !== 'monitor' && tabPanels[target]) {
      tabPanels[target].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  });
}

$('empty-setup-btn').addEventListener('click', () => {
  selectTab('setup');
  tabPanels.setup.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

function setViewfinderMode(active) {
  document.body.classList.toggle('is-viewfinder', active);
  $('exit-viewfinder').hidden = !active;
}

$('btn-viewfinder').addEventListener('click', () => setViewfinderMode(true));
$('exit-viewfinder').addEventListener('click', () => setViewfinderMode(false));

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('is-viewfinder')) {
    setViewfinderMode(false);
  }
});

// ============================================================================
// Real-Time Per-Frame Latency Monitor & Waveform Graph
// ============================================================================

function drawLatencyGraph(targetFps) {
  if (!graphCtx || !graphCanvas) return;
  const w = graphCanvas.width;
  const h = graphCanvas.height;
  const history = latencyMonitor.history;
  const budgetMs = 1000 / (targetFps >= 60 ? 60 : 30);

  graphCtx.clearRect(0, 0, w, h);

  // Determine vertical scale (always at least 25 ms so 16.7 ms budget sits cleanly in view)
  let maxVal = Math.max(25, budgetMs * 1.45);
  for (const s of history) {
    if (s.totalMs > maxVal) maxVal = s.totalMs * 1.15;
  }

  // Draw horizontal 1-frame budget threshold line
  const budgetY = h - Math.min(h - 6, (budgetMs / maxVal) * (h - 14)) - 4;
  graphCtx.save();
  graphCtx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  graphCtx.setLineDash([4, 4]);
  graphCtx.lineWidth = 1;
  graphCtx.beginPath();
  graphCtx.moveTo(0, budgetY);
  graphCtx.lineTo(w, budgetY);
  graphCtx.stroke();
  graphCtx.restore();

  if (history.length === 0) {
    graphCtx.fillStyle = '#64748b';
    graphCtx.font = '12px "JetBrains Mono", monospace';
    graphCtx.fillText('Awaiting live frames — start USB camera or loopback test', 12, h / 2 + 4);
    return;
  }

  const slots = latencyMonitor.maxSamples;
  const barGap = 2;
  const barW = Math.max(4, Math.floor((w - barGap * (slots - 1)) / slots));
  const startOffset = slots - history.length;

  for (let i = 0; i < history.length; i++) {
    const s = history[i];
    const x = (startOffset + i) * (barW + barGap);
    const scale = (h - 14) / maxVal;

    const capH = Math.max(1, s.captureEncodeMs * scale);
    const muxH = Math.max(1, s.pcMuxMs * scale);
    const gpuH = Math.max(1, (s.decodeMs + s.shaderMs) * scale);

    let y = h - 4;
    // Capture & encode (slate-blue)
    graphCtx.fillStyle = '#38bdf8';
    graphCtx.fillRect(x, y - capH, barW, capH);
    y -= capH;

    // USB + PC process (amber)
    graphCtx.fillStyle = '#f59e0b';
    graphCtx.fillRect(x, y - muxH, barW, muxH);
    y -= muxH;

    // GPU decode + shader (emerald or warning if total elevated)
    graphCtx.fillStyle = s.totalMs > 35 ? '#ef4444' : '#10b981';
    graphCtx.fillRect(x, y - gpuH, barW, gpuH);
  }
}

function updateLiveLatencyDisplay(targetFps) {
  const s = latencyMonitor.summary(targetFps);
  const active = s.count > 0 && Date.now() - latencyMonitor.lastSampleAt < 2500;
  const cur = active ? s.current : { captureEncodeMs: 0, pcMuxMs: 0, decodeMs: 0, shaderMs: 0, totalMs: 0 };
  const gpuTotal = cur.decodeMs + cur.shaderMs;
  const status = active ? s.status : { level: 'idle', label: 'Standby', frameBudgetMs: 1000 / (targetFps >= 60 ? 60 : 30) };

  $('metric-total-latency').textContent = `${cur.totalMs.toFixed(1)} ms`;
  $('metric-latency-grade').textContent = status.label;
  const primaryCell = $('metric-total-latency').closest('.metric-primary-cell');
  if (primaryCell) primaryCell.dataset.level = status.level;

  $('metric-capture').textContent = `${cur.captureEncodeMs.toFixed(1)} ms`;
  $('metric-mux').textContent = `${cur.pcMuxMs.toFixed(2)} ms`;
  $('metric-decode').textContent = decoderMode === 'webcodecs' ? `${gpuTotal.toFixed(1)} ms` : 'MJPEG';

  $('lat-avg').textContent = `${(active ? s.avgMs : 0).toFixed(1)} ms`;
  $('lat-p95').textContent = `${(active ? s.p95Ms : 0).toFixed(1)} ms`;
  $('lat-max').textContent = `${(active ? s.maxMs : 0).toFixed(1)} ms`;
  $('lat-jitter').textContent = `${(active ? s.jitterMs : 0).toFixed(1)} ms`;
  $('legend-budget').textContent = `1-frame budget: ${status.frameBudgetMs.toFixed(1)} ms`;
  $('filter-shader-cost').textContent = `${renderer.backend.toUpperCase()} ${emaShaderMs.toFixed(2)} ms`;

  // Update compact on-screen latency HUD
  const hud = $('latency-hud');
  hud.dataset.level = status.level;
  $('hud-total').textContent = `${cur.totalMs.toFixed(1)} ms`;
  $('hud-breakdown').textContent = `Cap ${cur.captureEncodeMs.toFixed(1)} · PC ${cur.pcMuxMs.toFixed(2)} · GPU ${gpuTotal.toFixed(1)} ms`;
  hud.hidden = !(showLatencyHud && active);

  drawLatencyGraph(targetFps);
}

// ============================================================================
// Direct Zero-Latency WebCodecs + Single-Pass WebGL Filter Renderer
// ============================================================================

function applyMirrorTransform() {
  const flipped = monitorMirrored || (webcam.running && webcam.mirror);
  renderer.setMirrored(flipped);
  mjpegImg.classList.toggle('is-mirrored', flipped);
}

function closeWebCodecs() {
  if (videoDecoder) {
    try { videoDecoder.close(); } catch {}
    videoDecoder = null;
  }
  configuredCodec = '';
  waitingForKeyFrame = true;
  pendingFrameMeta.clear();
}

async function ensureVideoDecoder(codecString) {
  if (!supportsWebCodecs) return false;
  const targetCodec = codecString || 'avc1.42e028';
  if (videoDecoder && videoDecoder.state === 'configured' && configuredCodec === targetCodec) {
    return true;
  }

  closeWebCodecs();

  const configs = [
    { codec: targetCodec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' },
    { codec: targetCodec, optimizeForLatency: true, hardwareAcceleration: 'no-preference' },
    { codec: 'avc1.42e028', optimizeForLatency: true, hardwareAcceleration: 'no-preference' },
  ];

  let chosen = null;
  for (const cfg of configs) {
    try {
      const check = await VideoDecoder.isConfigSupported(cfg);
      if (check.supported) {
        chosen = cfg;
        break;
      }
    } catch {}
  }

  if (!chosen) {
    switchDecoderMode('mjpeg');
    return false;
  }

  try {
    videoDecoder = new VideoDecoder({
      output: (videoFrame) => {
        const decodeDoneMs = performance.now();
        const meta = pendingFrameMeta.get(videoFrame.timestamp);
        pendingFrameMeta.delete(videoFrame.timestamp);
        if (pendingFrameMeta.size > 40) pendingFrameMeta.clear();

        // Single-pass direct GPU texture render with zero-latency filters
        const shaderMs = renderer.renderFrame(videoFrame);
        videoFrame.close();

        const decodeMs = meta ? Math.max(0.2, decodeDoneMs - meta.submitMs) : emaDecodeMs || 2.0;
        emaDecodeMs = emaDecodeMs === 0 ? decodeMs : emaDecodeMs * 0.8 + decodeMs * 0.2;
        emaShaderMs = emaShaderMs === 0 ? shaderMs : emaShaderMs * 0.8 + shaderMs * 0.2;

        latencyMonitor.push({
          captureEncodeMs: meta ? meta.encodeMs : (receiver.captureEncodeMs || 0),
          pcMuxMs: meta ? meta.muxMs : (receiver.telemetry?.avgMuxMs || 0),
          decodeMs,
          shaderMs,
        });

        decodedFrameCount++;
        lastVideoFrameAt = Date.now();

        // Throttle DOM/graph repaint to ~10 Hz so 60fps video stays 100% stutter-free
        if (decodeDoneMs - lastGraphDrawAt >= 100) {
          lastGraphDrawAt = decodeDoneMs;
          updateLiveLatencyDisplay(camera.targetFps || 60);
          updateMonitorVisibility();
        }
      },
      error: () => {
        waitingForKeyFrame = true;
        closeWebCodecs();
      },
    });
    videoDecoder.configure(chosen);
    configuredCodec = targetCodec;
    waitingForKeyFrame = true;
    $('footer-codec').textContent = `Codec: ${chosen.codec} · Renderer: ${renderer.backend.toUpperCase()} direct`;
    return true;
  } catch {
    switchDecoderMode('mjpeg');
    return false;
  }
}

function handleWsBinaryFrame(arrayBuffer) {
  if (decoderMode !== 'webcodecs') return;
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength <= 24) return;
  if (view.getUint8(0) !== 0x53 || view.getUint8(1) !== 0x39) return; // 'S9' magic

  const flags = view.getUint8(2);
  const isKeyFrame = (flags & 0x01) !== 0;
  const ptsUs = Number(view.getBigUint64(8, false));
  const muxMs = view.getUint32(16, false) / 1000;
  const encodeMs = view.getUint32(20, false) / 1000;
  const payload = new Uint8Array(arrayBuffer, 24);

  if (!videoDecoder || videoDecoder.state !== 'configured') {
    ensureVideoDecoder(configuredCodec || receiver.codec || 'avc1.42e028');
    return;
  }

  if (waitingForKeyFrame && !isKeyFrame) return;

  // Drop-to-IDR if decoder queue builds up (> 2 frames) so monitor latency NEVER grows
  if (videoDecoder.decodeQueueSize > 2) {
    if (!isKeyFrame) {
      waitingForKeyFrame = true;
      return;
    }
  }

  if (isKeyFrame) waitingForKeyFrame = false;

  const ts = ptsUs > 0 ? ptsUs : Math.round(performance.now() * 1000);
  pendingFrameMeta.set(ts, { submitMs: performance.now(), muxMs, encodeMs });

  try {
    videoDecoder.decode(
      new EncodedVideoChunk({
        type: isKeyFrame ? 'key' : 'delta',
        timestamp: ts,
        data: payload,
      })
    );
  } catch {
    waitingForKeyFrame = true;
  }
}

function connectVideoWebSocket() {
  if (decoderMode !== 'webcodecs') return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${proto}//${location.host}/ws/video`);
  socket.binaryType = 'arraybuffer';
  ws = socket;

  socket.onmessage = (event) => {
    if (typeof event.data === 'string') {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'config' && msg.codec) {
          ensureVideoDecoder(msg.codec);
        }
      } catch {}
    } else if (event.data instanceof ArrayBuffer) {
      handleWsBinaryFrame(event.data);
    }
  };

  socket.onclose = () => {
    if (ws === socket) ws = null;
    if (decoderMode === 'webcodecs') {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = setTimeout(connectVideoWebSocket, 600);
    }
  };

  socket.onerror = () => {
    try { socket.close(); } catch {}
  };
}

function disconnectVideoWebSocket() {
  clearTimeout(wsReconnectTimer);
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
  closeWebCodecs();
}

function switchDecoderMode(mode) {
  if (mode === 'webcodecs' && !supportsWebCodecs) {
    $('notice').textContent = 'WebCodecs VideoDecoder is unavailable in this browser; using MJPEG fallback.';
    mode = 'mjpeg';
  }
  decoderMode = mode;
  $('dec-webcodecs').classList.toggle('is-active', mode === 'webcodecs');
  $('dec-mjpeg').classList.toggle('is-active', mode === 'mjpeg');

  if (mode === 'webcodecs') {
    mjpegImg.hidden = true;
    mjpegImg.removeAttribute('src');
    canvas.hidden = false;
    $('meta-decoder').textContent = `Direct ${renderer.backend.toUpperCase()} GPU`;
    connectVideoWebSocket();
  } else {
    disconnectVideoWebSocket();
    canvas.hidden = true;
    mjpegImg.hidden = false;
    mjpegImg.src = `/preview.mjpg?t=${Date.now()}`;
    $('meta-decoder').textContent = 'MJPEG Fallback';
  }
  updateMonitorVisibility();
}

$('dec-webcodecs').addEventListener('click', () => switchDecoderMode('webcodecs'));
$('dec-mjpeg').addEventListener('click', () => switchDecoderMode('mjpeg'));

mjpegImg.addEventListener('load', () => {
  lastVideoFrameAt = Date.now();
  updateMonitorVisibility();
});

mjpegImg.addEventListener('error', () => {
  if (decoderMode === 'mjpeg') {
    setTimeout(() => {
      if (decoderMode === 'mjpeg') mjpegImg.src = `/preview.mjpg?t=${Date.now()}`;
    }, 1500);
  }
});

function updateMonitorVisibility() {
  const telemetryActive = Boolean(receiver.telemetry && receiver.telemetry.active);
  const live = Boolean(camera.running && (telemetryActive || Date.now() - lastVideoFrameAt < 2500));
  $('monitor-empty').hidden = live;
  $('monitor-scrim').hidden = !live;
  if (!live) $('latency-hud').hidden = true;
  document.body.dataset.streamState = live ? (receiver.loopbackActive ? 'loopback' : 'live') : 'idle';
}

// ============================================================================
// Zero-Latency GPU Camera Filters (Instant 0-ms Shader Update + Server Sync)
// ============================================================================

const presetButtons = Array.from(document.querySelectorAll('.preset-btn'));

function syncFilterUI() {
  for (const [id, key, valId, fmt] of filterSliders) {
    const el = $(id);
    if (document.activeElement !== el) el.value = String(filters[key]);
    $(valId).textContent = fmt(filters[key]);
  }
  for (const btn of presetButtons) {
    btn.classList.toggle('is-active', btn.dataset.preset === filters.preset);
  }
}

function applyFilters(next, persist = true) {
  filters = normalizeFilterState(next);
  renderer.setFilters(filters);
  syncFilterUI();
  if (persist) {
    clearTimeout(filterSyncTimer);
    filterSyncTimer = setTimeout(() => {
      fetch('/api/filters', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(filters),
      }).catch(() => {});
    }, 180);
  }
}

for (const btn of presetButtons) {
  btn.addEventListener('click', () => {
    const preset = FILTER_PRESETS[btn.dataset.preset];
    if (preset) {
      applyFilters(preset, true);
      $('notice').textContent = `Filter preset: ${btn.textContent} (single-pass GPU).`;
    }
  });
}

for (const [id, key, valId, fmt] of filterSliders) {
  $(id).addEventListener('input', () => {
    const val = Number($(id).value);
    $(valId).textContent = fmt(val);
    applyFilters({ ...filters, preset: 'custom', [key]: val }, true);
  });
}

$('reset-filters').addEventListener('click', () => {
  applyFilters(FILTER_PRESETS.natural, true);
  $('notice').textContent = 'Filters reset to Natural.';
});

$('toggle-hud').addEventListener('change', () => {
  showLatencyHud = $('toggle-hud').checked;
  updateLiveLatencyDisplay(camera.targetFps || 60);
});

// ============================================================================
// Status Polling & Control Sync
// ============================================================================

async function update() {
  try {
    const s = await fetch('/api/status').then((r) => r.json());
    camera = s.camera || {};
    webcam = s.webcam || {};
    receiver = s.receiver || {};
    const t = receiver.telemetry || {};

    $('url').value = s.sourceUrl;
    $('raw-url').value = s.rawUrl;
    $('udp-url').value = s.udpUrl;
    $('quick-udp-url').value = s.udpUrl;

    if (document.activeElement !== $('udp-enabled')) {
      $('udp-enabled').checked = Boolean(receiver.udpEnabled);
    }

    const online = Boolean(camera.version);
    const isLoopback = Boolean(receiver.loopbackActive);
    const fresh = Boolean(t.active);
    const activeFps = camera.targetFps || 30;
    const latSummary = latencyMonitor.summary(activeFps);

    if (camera.running) {
      const totalStr = latSummary.count > 0 ? `${latSummary.current.totalMs.toFixed(1)} ms total` : `${t.avgMuxMs.toFixed(2)} ms mux`;
      $('status').textContent = fresh
        ? (isLoopback
          ? `USB v2 loopback live · 1080p · ${t.fps.toFixed(1)} fps · ${totalStr}`
          : `Direct USB camera live · 1080p · ${t.fps.toFixed(1)} fps · ${totalStr}`)
        : 'Camera started · waiting for first keyframe';
    } else {
      $('status').textContent = camera.error || 'Connect your Android phone over USB or run the local loopback test.';
      if (latencyMonitor.history.length > 0 && Date.now() - latencyMonitor.lastSampleAt > 2500) {
        latencyMonitor.reset();
      }
    }

    $('meta-transport').textContent = isLoopback
      ? 'SP9V USB Loopback'
      : t.protocol === 'v2-framed'
        ? 'SP9V USB v2 Framed'
        : t.protocol === 'v1-annexb'
          ? 'USB Raw Annex-B'
          : 'USB v2 Direct';

    const primaryBtn = $('primary-action');
    if (isLoopback) {
      primaryBtn.textContent = 'Stop Loopback';
    } else if (online && camera.running) {
      primaryBtn.textContent = 'Stop Camera';
    } else if (online) {
      primaryBtn.textContent = 'Start Camera';
    } else {
      primaryBtn.textContent = 'Run USB Loopback';
    }

    $('btn-toggle-loopback').textContent = isLoopback ? 'Stop USB Loopback' : 'Run USB Loopback';

    const fpsVal = fresh ? t.fps : 0;
    const muxVal = fresh ? t.avgMuxMs : 0;
    const mbpsVal = fresh ? t.bitrateMbps : 0;
    const dropsVal = (camera.droppedFrames || 0) + (t.backpressureDrops || 0);

    $('metric-fps').textContent = `${fpsVal.toFixed(1)} fps`;
    $('metric-drops').textContent = `${dropsVal} drops · ${mbpsVal.toFixed(1)} Mbps`;

    $('scrim-mode').textContent = `${decoderMode === 'webcodecs' ? `Direct ${renderer.backend.toUpperCase()}` : 'MJPEG'} · ${activeFps} fps${isLoopback ? ' · Loopback' : ''}`;
    $('scrim-fps').textContent = `${fpsVal.toFixed(1)} fps · ${(latSummary.count > 0 ? latSummary.current.totalMs : muxVal).toFixed(1)} ms`;

    // Pipeline comparison table live cells
    $('stage-encoder').textContent = `${(camera.captureEncodeMs || receiver.captureEncodeMs || 0).toFixed(1)} ms (${activeFps} fps)`;
    $('stage-usb').textContent = t.protocol === 'v2-framed' ? 'SP9V 0-lookahead' : 'Annex-B direct';
    $('stage-mux').textContent = `${muxVal.toFixed(2)} ms`;
    $('stage-decode').textContent = decoderMode === 'webcodecs' ? `${(emaDecodeMs + emaShaderMs).toFixed(1)} ms` : 'MJPEG fallback';
    $('stage-webcam').textContent = webcam.running
      ? `${(webcam.handoffLatencyMs || 0).toFixed(1)} ms NV12`
      : 'Zero-queue NV12';

    // Camera selector & controls
    const cameras = camera.cameras || [];
    const sig = JSON.stringify(cameras);
    if (sig !== cameraListSig) {
      $('camera').replaceChildren(
        ...(cameras.length ? cameras.map((c) => new Option(c.name, c.id)) : [new Option('Waiting for USB phone', '')])
      );
      cameraListSig = sig;
    }
    if (document.activeElement !== $('camera') && camera.cameraId) {
      $('camera').value = camera.cameraId;
    }
    $('camera').disabled = busy || !cameras.length;

    $('start').disabled = busy || !online || camera.running;
    $('stop').disabled = busy || !camera.running;

    const fps60Supported = camera.supports60Fps !== false;
    $('fps-30').disabled = busy || !online;
    $('fps-60').disabled = busy || !online || !fps60Supported;
    $('fps-30').classList.toggle('is-active', activeFps < 60);
    $('fps-60').classList.toggle('is-active', activeFps >= 60);

    $('bitrate').disabled = busy || !online;
    if (document.activeElement !== $('bitrate') && camera.bitrate) {
      $('bitrate').value = String(camera.bitrate);
    }

    $('low-latency').checked = camera.lowLatency !== false;
    $('low-latency').disabled = busy || !online;

    for (const [id, available, value] of toggles) {
      $(id).checked = Boolean(camera[value]);
      $(id).disabled = busy || !online || !camera[available];
    }

    $('zoom').max = Math.min(camera.maxZoom || 1, 8);
    $('zoom').disabled = busy || !online || Number($('zoom').max) <= 1;
    if (document.activeElement !== $('zoom')) $('zoom').value = camera.zoom || 1;
    $('zoom-value').textContent = `${Number($('zoom').value).toFixed(1)}×`;

    $('ev').min = camera.evMin || 0;
    $('ev').max = camera.evMax || 0;
    $('ev').disabled = busy || !online || camera.evMin === camera.evMax;
    if (document.activeElement !== $('ev')) $('ev').value = camera.exposureCompensation || 0;
    const evDisplay = Number($('ev').value) * (camera.evStep || 0);
    $('ev-value').textContent = `${evDisplay >= 0 ? '+' : ''}${evDisplay.toFixed(1)} EV`;

    $('webcam').disabled = busy;
    $('webcam').textContent = webcam.running ? 'Stop webcam output' : 'Start webcam output';
    const webcamFps = rate(webSamples, webcam.uniqueFramesSent);
    $('webcam-metrics').textContent = webcam.running
      ? `OBS Virtual Camera · 1080p · ${webcamFps.toFixed(0)} fresh fps · ${(webcam.handoffLatencyMs || 0).toFixed(1)} ms handoff`
      : 'Webcam output is off';

    if (pendingMirror && (webcam.mirror === pendingMirror.value || Date.now() > pendingMirror.deadline)) {
      pendingMirror = null;
    }
    $('mirror').checked = pendingMirror ? pendingMirror.value : Boolean(webcam.mirror);
    $('mirror').disabled = busy || Boolean(pendingMirror) || !webcam.running || !webcam.supportsMirror;

    if (receiver.codec && decoderMode === 'webcodecs' && !configuredCodec) {
      ensureVideoDecoder(receiver.codec);
    }

    applyMirrorTransform();
    updateLiveLatencyDisplay(activeFps);
    updateMonitorVisibility();
  } catch {
    $('status').textContent = 'PC receiver unavailable. Run Start Native Camera.cmd.';
  }
}

async function command(endpoint, value, successText = 'Applied.') {
  busy = true;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Command failed');
    $('notice').textContent = successText;
  } catch (e) {
    $('notice').textContent = e.message;
  } finally {
    busy = false;
    await update();
  }
}

async function copyInput(inputId, btnId, defaultLabel) {
  const input = $(inputId);
  const btn = $(btnId);
  try {
    await navigator.clipboard.writeText(input.value);
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = defaultLabel; }, 1600);
  } catch {
    input.select();
    btn.textContent = 'Selected';
    setTimeout(() => { btn.textContent = defaultLabel; }, 1600);
  }
}

// ============================================================================
// Wire Every Interactive Control End-to-End
// ============================================================================

$('primary-action').addEventListener('click', () => {
  if (receiver.loopbackActive) {
    command('/api/loopback', { action: 'stop' }, 'USB loopback stopped.');
  } else if (camera.version && camera.running) {
    command('/api/control', { stop: true }, 'Camera stopped.');
  } else if (camera.version) {
    command('/api/control', { start: true }, 'Camera started.');
  } else {
    command('/api/loopback', { action: 'start', fps: 60 }, 'USB v2 loopback active at 1080p60.');
  }
});

$('empty-loopback-btn').addEventListener('click', () => {
  command('/api/loopback', { action: 'start', fps: 60 }, 'USB v2 loopback active at 1080p60.');
});

$('btn-toggle-loopback').addEventListener('click', () => {
  const action = receiver.loopbackActive ? 'stop' : 'start';
  command('/api/loopback', { action, fps: 60 }, action === 'start' ? 'USB v2 loopback started.' : 'USB loopback stopped.');
});

$('btn-keyframe').addEventListener('click', () => {
  command('/api/settings', { requestKeyFrame: true }, 'Instant IDR keyframe requested.');
});

$('udp-enabled').addEventListener('change', () => {
  command('/api/settings', { udpEnabled: $('udp-enabled').checked }, $('udp-enabled').checked ? 'Direct UDP push enabled.' : 'Direct UDP push paused.');
});

for (const [id, , key] of toggles) {
  $(id).addEventListener('change', () => command('/api/control', { [key]: $(id).checked }));
}

$('camera').addEventListener('change', () => command('/api/control', { cameraId: $('camera').value }));
$('start').addEventListener('click', () => command('/api/control', { start: true }, 'Camera started.'));
$('stop').addEventListener('click', () => command('/api/control', { stop: true }, 'Camera stopped.'));

$('fps-30').addEventListener('click', () => command('/api/control', { fps: 30 }, 'Switched to 30 fps.'));
$('fps-60').addEventListener('click', () => command('/api/control', { fps: 60 }, 'Switched to 60 fps zero-latency cadence.'));
$('bitrate').addEventListener('change', () => command('/api/control', { bitrate: Number($('bitrate').value) }, 'Bitrate updated.'));
$('low-latency').addEventListener('change', () => command('/api/control', { lowLatency: $('low-latency').checked }, 'Encoder latency mode updated.'));

$('zoom').addEventListener('input', () => {
  $('zoom-value').textContent = `${Number($('zoom').value).toFixed(1)}×`;
});
$('zoom').addEventListener('change', () => command('/api/control', { zoom: Number($('zoom').value) }));

$('ev').addEventListener('input', () => {
  const v = Number($('ev').value) * (camera.evStep || 0);
  $('ev-value').textContent = `${v >= 0 ? '+' : ''}${v.toFixed(1)} EV`;
});
$('ev').addEventListener('change', () => command('/api/control', { exposureCompensation: Number($('ev').value) }));

$('webcam').addEventListener('click', () => command('/api/webcam', { action: webcam.running ? 'stop' : 'start' }));
$('mirror').addEventListener('change', () => {
  pendingMirror = { value: $('mirror').checked, deadline: Date.now() + 10000 };
  command('/api/webcam', { mirror: pendingMirror.value });
});

$('monitor-mirror').addEventListener('change', () => {
  monitorMirrored = $('monitor-mirror').checked;
  applyMirrorTransform();
});

$('copy-quick-udp').addEventListener('click', () => copyInput('quick-udp-url', 'copy-quick-udp', 'Copy UDP URL'));
$('copy-udp').addEventListener('click', () => copyInput('udp-url', 'copy-udp', 'Copy UDP URL'));
$('copy').addEventListener('click', () => copyInput('url', 'copy', 'Copy HTTP URL'));
$('copy-raw').addEventListener('click', () => copyInput('raw-url', 'copy-raw', 'Copy H.264 URL'));

// Initialize UI & start WebCodecs + Direct GPU Renderer
syncFilterUI();
drawLatencyGraph(60);
switchDecoderMode(decoderMode);
update();
setInterval(update, 1000);

if (new URLSearchParams(location.search).get('autostart') === '1') {
  command('/api/loopback', { action: 'start', fps: 60 }, 'USB v2 loopback active.');
}
