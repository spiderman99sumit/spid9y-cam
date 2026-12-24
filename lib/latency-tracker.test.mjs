import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LatencyTracker } from './latency-tracker.mjs';

test('LatencyTracker computes accurate rolling FPS, bitrate, and mux latency', () => {
  const tracker = new LatencyTracker(30);
  const now = Date.now();
  // Simulate 16 frames at 60 fps (16.667ms apart), 25KB each (~12 Mbps), 0.35ms mux
  for (let i = 0; i < 16; i++) {
    tracker.recordFrame({
      bytes: 25_000,
      muxMs: 0.35,
      isKeyFrame: i === 0,
      protocol: 'v2-framed',
      arriveMs: 1000 + i * (1000 / 60),
      nowWallMs: now,
    });
  }

  const snap = tracker.snapshot(now);
  assert.equal(snap.active, true);
  assert.equal(snap.protocol, 'v2-framed');
  assert.ok(snap.fps >= 59 && snap.fps <= 61, `Expected ~60 fps, got ${snap.fps}`);
  assert.ok(snap.bitrateMbps >= 11.5 && snap.bitrateMbps <= 12.5, `Expected ~12 Mbps, got ${snap.bitrateMbps}`);
  assert.equal(snap.avgMuxMs, 0.35);
  assert.equal(snap.keyFrames, 1);
  assert.equal(snap.backpressureDrops, 0);

  tracker.recordDrop(2);
  assert.equal(tracker.snapshot(now).backpressureDrops, 2);

  // Stale timestamp marks inactive
  assert.equal(tracker.snapshot(now + 5000).active, false);
});
