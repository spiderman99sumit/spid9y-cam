// SPDX-License-Identifier: GPL-2.0-only
// Spid9y Cam v2 — Shared Real-Time Latency Analytics & Zero-Latency Filter Engine Logic
// Pure ES module shared by both Node.js unit tests and the browser studio UI.

export const DEFAULT_FILTERS = Object.freeze({
  preset: 'natural',
  smooth: 0,      // 0..100 (edge-preserving bilateral face smoothing)
  sharpen: 0,     // 0..100 (single-pass unsharp crispness)
  brightness: 0,  // -50..50
  contrast: 0,    // -50..50
  warmth: 0,      // -50..50
  saturation: 0,  // -50..50
});

export const FILTER_PRESETS = Object.freeze({
  natural: { ...DEFAULT_FILTERS, preset: 'natural' },
  studio: {
    preset: 'studio',
    smooth: 38,
    sharpen: 18,
    brightness: 6,
    contrast: 8,
    warmth: 8,
    saturation: 6,
  },
  daylight: {
    preset: 'daylight',
    smooth: 15,
    sharpen: 24,
    brightness: 10,
    contrast: 10,
    warmth: -6,
    saturation: 10,
  },
  portrait: {
    preset: 'portrait',
    smooth: 52,
    sharpen: 12,
    brightness: 4,
    contrast: 6,
    warmth: 16,
    saturation: 8,
  },
});

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, n));
}

export function normalizeFilterState(input = {}) {
  const presetName = typeof input.preset === 'string' && input.preset in FILTER_PRESETS
    ? input.preset
    : 'custom';
  return {
    preset: presetName,
    smooth: Math.round(clamp(input.smooth ?? 0, 0, 100)),
    sharpen: Math.round(clamp(input.sharpen ?? 0, 0, 100)),
    brightness: Math.round(clamp(input.brightness ?? 0, -50, 50)),
    contrast: Math.round(clamp(input.contrast ?? 0, -50, 50)),
    warmth: Math.round(clamp(input.warmth ?? 0, -50, 50)),
    saturation: Math.round(clamp(input.saturation ?? 0, -50, 50)),
  };
}

export function hasActiveFilters(filters) {
  const f = normalizeFilterState(filters);
  return (
    f.smooth !== 0 ||
    f.sharpen !== 0 ||
    f.brightness !== 0 ||
    f.contrast !== 0 ||
    f.warmth !== 0 ||
    f.saturation !== 0
  );
}

/**
 * Generates an optional single-pass low-overhead FFmpeg filter chain for webcam-output.py
 * matching the GPU preview settings without introducing multi-frame lookahead buffers.
 */
export function buildFfmpegFilterChain(filters, mirror = false) {
  const f = normalizeFilterState(filters);
  const parts = [];
  if (mirror) parts.push('hflip');

  const needEq = f.brightness !== 0 || f.contrast !== 0 || f.saturation !== 0;
  if (needEq) {
    const b = (f.brightness * 0.004).toFixed(3);
    const c = (1 + f.contrast * 0.008).toFixed(3);
    const s = (1 + f.saturation * 0.012).toFixed(3);
    parts.push(`eq=brightness=${b}:contrast=${c}:saturation=${s}`);
  }

  if (f.warmth !== 0) {
    const w = (f.warmth * 0.004).toFixed(3);
    const negW = (-f.warmth * 0.004).toFixed(3);
    parts.push(`colorbalance=rm=${w}:bm=${negW}`);
  }

  if (f.sharpen > 0) {
    const amount = (f.sharpen * 0.012).toFixed(2);
    parts.push(`unsharp=5:5:${amount}:5:5:0.0`);
  }

  parts.push('setsar=1');
  return parts.join(',');
}

/**
 * Classifies total end-to-end latency relative to the current frame budget.
 */
export function classifyLatency(totalMs, targetFps = 60) {
  const frameBudgetMs = 1000 / (targetFps >= 60 ? 60 : 30);
  if (totalMs <= 0) {
    return { level: 'idle', label: 'Standby', frameBudgetMs };
  }
  if (totalMs <= frameBudgetMs * 1.15) {
    return { level: 'optimal', label: 'Zero-latency (< 1 frame)', frameBudgetMs };
  }
  if (totalMs <= 35) {
    return { level: 'good', label: 'Stream-ready low latency', frameBudgetMs };
  }
  return { level: 'elevated', label: 'Elevated latency', frameBudgetMs };
}

/**
 * Sliding-window per-frame latency monitor for the browser real-time monitor & graph.
 */
export class RealtimeLatencyMonitor {
  constructor(maxSamples = 60) {
    this.maxSamples = maxSamples;
    this.reset();
  }

  reset() {
    this.history = [];
    this.lastSampleAt = 0;
  }

  push({ captureEncodeMs = 0, pcMuxMs = 0, decodeMs = 0, shaderMs = 0, timestamp = Date.now() }) {
    const cap = Math.max(0, Number(captureEncodeMs) || 0);
    const mux = Math.max(0, Number(pcMuxMs) || 0);
    const dec = Math.max(0, Number(decodeMs) || 0);
    const shd = Math.max(0, Number(shaderMs) || 0);
    const totalMs = cap + mux + dec + shd;

    const sample = {
      captureEncodeMs: Number(cap.toFixed(2)),
      pcMuxMs: Number(mux.toFixed(2)),
      decodeMs: Number(dec.toFixed(2)),
      shaderMs: Number(shd.toFixed(2)),
      totalMs: Number(totalMs.toFixed(2)),
      timestamp,
    };

    this.history.push(sample);
    if (this.history.length > this.maxSamples) {
      this.history.shift();
    }
    this.lastSampleAt = timestamp;
    return sample;
  }

  summary(targetFps = 60) {
    const count = this.history.length;
    if (count === 0) {
      return {
        count: 0,
        current: { captureEncodeMs: 0, pcMuxMs: 0, decodeMs: 0, shaderMs: 0, totalMs: 0 },
        avgMs: 0,
        minMs: 0,
        p95Ms: 0,
        maxMs: 0,
        jitterMs: 0,
        status: classifyLatency(0, targetFps),
      };
    }

    const current = this.history[count - 1];
    const totals = this.history.map((s) => s.totalMs);
    const sorted = [...totals].sort((a, b) => a - b);
    const avgMs = totals.reduce((a, b) => a + b, 0) / count;
    const minMs = sorted[0];
    const maxMs = sorted[count - 1];
    const p95Ms = sorted[Math.min(count - 1, Math.floor(count * 0.95))];
    const jitterMs = totals.reduce((acc, v) => acc + Math.abs(v - avgMs), 0) / count;

    return {
      count,
      current,
      avgMs: Number(avgMs.toFixed(2)),
      minMs: Number(minMs.toFixed(2)),
      p95Ms: Number(p95Ms.toFixed(2)),
      maxMs: Number(maxMs.toFixed(2)),
      jitterMs: Number(jitterMs.toFixed(2)),
      status: classifyLatency(current.totalMs, targetFps),
    };
  }
}
