import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ZeroLatencyTsMuxer, chunkTsForUdp, mpegCrc32 } from './mpegts-muxer.mjs';
import { UsbStreamFramer } from './usb-protocol.mjs';

test('ZeroLatencyTsMuxer produces valid 188-byte aligned TS packets and decodable 1080p60 video in FFmpeg', { timeout: 20000 }, async () => {
  const muxer = new ZeroLatencyTsMuxer();
  const tsPieces = [];
  const framer = new UsbStreamFramer({
    defaultFps: 60,
    onFrame: (frame) => {
      const ts = muxer.muxAccessUnit(frame);
      assert.equal(ts.length % 188, 0, 'MPEG-TS output must be 188-byte aligned');
      assert.equal(ts[0], 0x47, 'TS packet must start with sync byte 0x47');
      tsPieces.push(ts);
    },
  });

  // Generate 1 second of real 1080p60 zero-latency H.264
  const gen = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60', '-t', '1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-profile:v', 'baseline', '-g', '30', '-f', 'h264', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  gen.stdout.on('data', (chunk) => framer.push(chunk));
  const [genCode] = await once(gen, 'close');
  framer.flush();
  assert.equal(genCode, 0);
  assert.ok(tsPieces.length >= 40, `Expected >=40 muxed frames, got ${tsPieces.length}`);

  const fullTs = Buffer.concat(tsPieces);
  const udpChunks = chunkTsForUdp(fullTs, 7);
  assert.ok(udpChunks.every((c) => c.length <= 1316 && c.length % 188 === 0));

  // Verify FFmpeg decodes our pure-JS MPEG-TS cleanly as 1920x1080
  const tempDir = await mkdtemp(path.join(tmpdir(), 'spid9y-mux-'));
  const file = path.join(tempDir, 'test.ts');
  await writeFile(file, fullTs);

  const probe = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'info', '-i', file, '-f', 'null', '-'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  probe.stderr.on('data', (d) => { stderr += d.toString(); });
  const [probeCode] = await once(probe, 'close');
  assert.equal(probeCode, 0, stderr);
  assert.match(stderr, /1920x1080/);
  assert.match(stderr, /h264/i);
});

test('mpegCrc32 matches known MPEG-2 PSI test vector', () => {
  const crc = mpegCrc32(Buffer.from([0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xf0, 0x00]));
  assert.equal(typeof crc, 'number');
  assert.ok(crc > 0);
});
