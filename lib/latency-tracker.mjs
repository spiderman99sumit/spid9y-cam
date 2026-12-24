// SPDX-License-Identifier: GPL-2.0-only
// Spid9y Cam v2 — Real-Time Pipeline Latency & Throughput Telemetry Tracker

export class LatencyTracker {
  constructor(windowSize = 60) {
    this.windowSize = windowSize;
    this.reset();
  }

  reset() {
    this.samples = [];
    this.totalFrames = 0;
    this.totalBytes = 0;
    this.keyFrames = 0;
    this.backpressureDrops = 0;
    this.lastArriveMs = 0;
    this.lastFrameAt = 0;
    this.protocol = 'idle';
  }

  recordFrame({ bytes, muxMs, isKeyFrame, protocol, arriveMs = performance.now(), nowWallMs = Date.now() }) {
    const intervalMs = this.lastArriveMs > 0 ? Math.max(0, arriveMs - this.lastArriveMs) : 0;
    this.lastArriveMs = arriveMs;
    this.lastFrameAt = nowWallMs;
    this.totalFrames++;
    this.totalBytes += bytes;
    if (isKeyFrame) this.keyFrames++;
    if (protocol) this.protocol = protocol;

    this.samples.push({ arriveMs, bytes, muxMs, intervalMs });
    if (this.samples.length > this.windowSize) {
      this.samples.shift();
    }
  }

  recordDrop(count = 1) {
    this.backpressureDrops += count;
  }

  snapshot(nowWallMs = Date.now()) {
    const active = this.lastFrameAt > 0 && nowWallMs - this.lastFrameAt < 2500;
    const count = this.samples.length;
    if (!active || count < 2) {
      return {
        active,
        protocol: active ? this.protocol : 'idle',
        fps: 0,
        bitrateMbps: 0,
        avgMuxMs: 0,
        p95MuxMs: 0,
        jitterMs: 0,
        frameIntervalMs: 0,
        totalFrames: this.totalFrames,
        keyFrames: this.keyFrames,
        backpressureDrops: this.backpressureDrops,
        lastFrameAt: this.lastFrameAt,
      };
    }

    const first = this.samples[0];
    const last = this.samples[count - 1];
    const spanMs = Math.max(1, last.arriveMs - first.arriveMs);
    const fps = ((count - 1) * 1000) / spanMs;

    let windowBytes = 0;
    const muxList = [];
    const intervals = [];
    for (let i = 1; i < count; i++) {
      windowBytes += this.samples[i].bytes;
      muxList.push(this.samples[i].muxMs);
      if (this.samples[i].intervalMs > 0) intervals.push(this.samples[i].intervalMs);
    }

    const bitrateMbps = (windowBytes * 8) / (spanMs * 1000);
    muxList.sort((a, b) => a - b);
    const avgMuxMs = muxList.reduce((acc, v) => acc + v, 0) / muxList.length;
    const p95MuxMs = muxList[Math.min(muxList.length - 1, Math.floor(muxList.length * 0.95))];

    const avgInterval = intervals.length
      ? intervals.reduce((acc, v) => acc + v, 0) / intervals.length
      : 0;
    const jitterMs = intervals.length
      ? intervals.reduce((acc, v) => acc + Math.abs(v - avgInterval), 0) / intervals.length
      : 0;

    return {
      active,
      protocol: this.protocol,
      fps: Number(fps.toFixed(1)),
      bitrateMbps: Number(bitrateMbps.toFixed(2)),
      avgMuxMs: Number(avgMuxMs.toFixed(2)),
      p95MuxMs: Number(p95MuxMs.toFixed(2)),
      jitterMs: Number(jitterMs.toFixed(2)),
      frameIntervalMs: Number(avgInterval.toFixed(1)),
      totalFrames: this.totalFrames,
      keyFrames: this.keyFrames,
      backpressureDrops: this.backpressureDrops,
      lastFrameAt: this.lastFrameAt,
    };
  }
}
