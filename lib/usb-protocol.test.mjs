import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeUsbFrame,
  UsbStreamFramer,
  inspectAnnexBNals,
  buildCodecStringFromSps,
} from './usb-protocol.mjs';

const FAKE_SPS = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x28, 0xda, 0x01, 0xe0, 0x08, 0x9f, 0x96]);
const FAKE_PPS = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80]);
const FAKE_IDR = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00, 0x10]);
const FAKE_SLICE = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x24, 0x00, 0x20]);

test('encodeUsbFrame and UsbStreamFramer round-trip split TCP chunks with zero lookahead', () => {
  const frames = [];
  const configs = [];
  const framer = new UsbStreamFramer({
    onFrame: (f) => frames.push(f),
    onConfig: (c) => configs.push(c),
  });

  const configPkt = encodeUsbFrame(Buffer.concat([FAKE_SPS, FAKE_PPS]), {
    isConfig: true,
    ptsUs: 0,
    fps60: true,
    lowLatency: true,
  });
  const idrPkt = encodeUsbFrame(FAKE_IDR, {
    isKeyFrame: true,
    ptsUs: 16667,
    fps60: true,
    lowLatency: true,
  });
  const pPkt = encodeUsbFrame(FAKE_SLICE, {
    isKeyFrame: false,
    ptsUs: 33333,
    fps60: true,
    lowLatency: true,
  });

  const combined = Buffer.concat([configPkt, idrPkt, pPkt]);
  // Feed in tiny 7-byte arbitrary TCP chunks to stress reassembly
  for (let i = 0; i < combined.length; i += 7) {
    framer.push(combined.subarray(i, Math.min(combined.length, i + 7)));
  }

  assert.equal(framer.mode, 'v2');
  assert.equal(configs.length, 1);
  assert.equal(configs[0].codecString, 'avc1.42e028');
  assert.equal(frames.length, 2);
  assert.equal(frames[0].isKeyFrame, true);
  assert.equal(frames[0].ptsUs, 16667);
  assert.equal(frames[0].fps, 60);
  assert.equal(frames[0].lowLatency, true);
  assert.equal(frames[0].protocol, 'v2-framed');
  assert.deepEqual(frames[0].data, FAKE_IDR);
  assert.equal(frames[1].isKeyFrame, false);
  assert.equal(frames[1].ptsUs, 33333);
  assert.deepEqual(frames[1].data, FAKE_SLICE);
});

test('UsbStreamFramer auto-detects v1 raw Annex-B stream and emits frames on NAL boundaries', () => {
  const frames = [];
  const framer = new UsbStreamFramer({
    defaultFps: 30,
    onFrame: (f) => frames.push(f),
  });

  const raw = Buffer.concat([FAKE_SPS, FAKE_PPS, FAKE_IDR, FAKE_SLICE, FAKE_SLICE]);
  framer.push(raw);
  framer.flush();

  assert.equal(framer.mode, 'annexb');
  assert.equal(frames.length, 3);
  assert.equal(frames[0].isKeyFrame, true);
  assert.equal(frames[0].protocol, 'v1-annexb');
  assert.equal(frames[1].isKeyFrame, false);
  assert.equal(frames[2].isKeyFrame, false);
  assert.equal(buildCodecStringFromSps(FAKE_SPS), 'avc1.42e028');
});

test('inspectAnnexBNals identifies SPS, PPS, and IDR correctly', () => {
  const res = inspectAnnexBNals(Buffer.concat([FAKE_SPS, FAKE_PPS, FAKE_IDR]));
  assert.ok(res.sps);
  assert.ok(res.pps);
  assert.equal(res.isKeyFrame, true);
  assert.equal(res.hasVcl, true);
});

test('UsbStreamFramer groups multi-slice H.264 pictures into a single Access Unit', () => {
  const frames = [];
  const framer = new UsbStreamFramer({
    defaultFps: 60,
    onFrame: (f) => frames.push(f),
  });

  // Slice 0 of frame 1: first_mb_in_slice == 0 -> MSB is 1 (0x88)
  const idrSlice0 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x01]);
  // Slice 1 of frame 1: first_mb_in_slice > 0 -> MSB is 0 (0x08)
  const idrSlice1 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x08, 0x02]);
  // Slice 2 of frame 1: first_mb_in_slice > 0 -> MSB is 0 (0x04)
  const idrSlice2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x04, 0x03]);
  // Slice 0 of frame 2: first_mb_in_slice == 0 -> MSB is 1 (0x9a)
  const pSlice0 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x11]);
  // Slice 1 of frame 2: first_mb_in_slice > 0 -> MSB is 0 (0x1a)
  const pSlice1 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x1a, 0x12]);

  framer.push(Buffer.concat([FAKE_SPS, FAKE_PPS, idrSlice0, idrSlice1, idrSlice2, pSlice0, pSlice1]));
  framer.flush();

  assert.equal(frames.length, 2, 'Multi-slice pictures must reassemble into exactly 2 complete frames');
  assert.equal(frames[0].isKeyFrame, true);
  assert.equal(frames[0].data.length, FAKE_SPS.length + FAKE_PPS.length + idrSlice0.length + idrSlice1.length + idrSlice2.length);
  assert.equal(frames[1].isKeyFrame, false);
  assert.equal(frames[1].data.length, pSlice0.length + pSlice1.length);
});
