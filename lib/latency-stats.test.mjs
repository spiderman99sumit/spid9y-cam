import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RealtimeLatencyMonitor,
  FILTER_PRESETS,
  normalizeFilterState,
  hasActiveFilters,
  buildFfmpegFilterChain,
  classifyLatency,
} from './latency-stats.mjs';

test('RealtimeLatencyMonitor computes accurate current, avg, min, p95, max, and health status', () => {
  const mon = new RealtimeLatencyMonitor(10);
  assert.equal(mon.summary(60).status.level, 'idle');

  const frames = [
    { captureEncodeMs: 5.0, pcMuxMs: 0.2, decodeMs: 3.1, shaderMs: 0.2 }, // 8.5
    { captureEncodeMs: 5.2, pcMuxMs: 0.3, decodeMs: 3.5, shaderMs: 0.2 }, // 9.2
    { captureEncodeMs: 5.5, pcMuxMs: 0.2, decodeMs: 4.0, shaderMs: 0.3 }, // 10.0
    { captureEncodeMs: 6.0, pcMuxMs: 0.4, decodeMs: 5.2, shaderMs: 0.4 }, // 12.0
    { captureEncodeMs: 5.1, pcMuxMs: 0.2, decodeMs: 3.0, shaderMs: 0.2 }, // 8.5
  ];

  for (const f of frames) mon.push(f);
  const s = mon.summary(60);

  assert.equal(s.count, 5);
  assert.equal(s.current.totalMs, 8.5);
  assert.equal(s.minMs, 8.5);
  assert.equal(s.maxMs, 12);
  assert.equal(s.avgMs, 9.64);
  assert.equal(s.p95Ms, 12);
  assert.equal(s.status.level, 'optimal');

  assert.equal(classifyLatency(24, 60).level, 'good');
  assert.equal(classifyLatency(55, 60).level, 'elevated');
});

test('Filter presets, clamping, and FFmpeg zero-latency filter chain work deterministically', () => {
  assert.equal(hasActiveFilters(FILTER_PRESETS.natural), false);
  assert.equal(hasActiveFilters(FILTER_PRESETS.studio), true);

  const clamped = normalizeFilterState({ smooth: 180, brightness: -99, warmth: 42, sharpen: -10 });
  assert.equal(clamped.smooth, 100);
  assert.equal(clamped.brightness, -50);
  assert.equal(clamped.warmth, 42);
  assert.equal(clamped.sharpen, 0);

  const chain = buildFfmpegFilterChain(FILTER_PRESETS.studio, true);
  assert.match(chain, /^hflip,/);
  assert.match(chain, /eq=brightness=/);
  assert.match(chain, /colorbalance=rm=/);
  assert.match(chain, /unsharp=/);
  assert.match(chain, /setsar=1$/);

  assert.equal(buildFfmpegFilterChain(FILTER_PRESETS.natural, false), 'setsar=1');
});
