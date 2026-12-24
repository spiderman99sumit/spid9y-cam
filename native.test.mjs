import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodeUsbFrame, UsbStreamFramer } from './lib/usb-protocol.mjs';

async function getFreePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

test('Spid9y Cam v2 receiver remuxes direct USB H.264 into zero-buffer MPEG-TS, UDP, raw H.264, and lazy JPEG preview', { timeout: 30000 }, async () => {
  const children = [];
  const sockets = new Set();
  let receiver;
  let diagnostics = '';

  const video = net.createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    // Generate real 1080p30 H.264 and wrap into v2 SP9V USB binary packets
    const generator = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-re',
      '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-t', '10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-profile:v', 'baseline', '-g', '30', '-bf', '0', '-f', 'h264', 'pipe:1',
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(generator);

    const splitter = new UsbStreamFramer({
      defaultFps: 30,
      onFrame: (au) => {
        if (!socket.destroyed) {
          const framed = encodeUsbFrame(au.data, {
            isKeyFrame: au.isKeyFrame,
            ptsUs: au.ptsUs,
            fps60: false,
            lowLatency: true,
          });
          socket.write(framed);
        }
      },
    });

    generator.stdout.on('data', (chunk) => splitter.push(chunk));
    generator.stderr.on('data', (d) => { diagnostics += d; });
    socket.on('close', () => generator.kill());
  });

  let exposureLocked = false;
  let lastCommand = {};
  const control = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', (d) => {
      const command = JSON.parse(d);
      if (Object.keys(command).length) lastCommand = command;
      if (typeof command.exposureLocked === 'boolean') exposureLocked = command.exposureLocked;
      socket.end(`${JSON.stringify({ running: true, connected: true, encodedFrames: 30, exposureLocked, version: '2.0.0' })}\n`);
    });
  });

  const udpSink = dgram.createSocket('udp4');
  let udpBytes = 0;
  udpSink.on('message', (msg) => {
    if (msg.length % 188 === 0 && msg[0] === 0x47) udpBytes += msg.length;
  });
  await new Promise((resolve) => udpSink.bind(0, '127.0.0.1', resolve));
  const udpPort = udpSink.address().port;

  await new Promise((resolve) => video.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => control.listen(0, '127.0.0.1', resolve));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;

  try {
    receiver = spawn(process.execPath, ['native-server.mjs'], {
      windowsHide: true,
      env: {
        ...process.env,
        NATIVE_PORT: String(port),
        NATIVE_VIDEO_PORT: String(video.address().port),
        NATIVE_CONTROL_PORT: String(control.address().port),
        NATIVE_UDP_PORT: String(udpPort),
        NATIVE_RUNTIME_FILE: 'tools/native-test-runtime.json',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const ready = new Promise((resolve, reject) => {
      receiver.stdout.on('data', (d) => {
        diagnostics += d;
        if (d.toString().includes('Spid9y Cam:')) resolve();
      });
      receiver.on('error', reject);
      receiver.on('exit', (code) => { if (code) reject(new Error(diagnostics)); });
    });
    receiver.stderr.on('data', (d) => { diagnostics += d; });
    await ready;

    // 1. Security checks: block cross-origin and cross-site requests
    const blocked = await fetch(`${base}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://external.invalid' },
      body: JSON.stringify({ exposureLocked: true }),
    });
    assert.equal(blocked.status, 403);
    for (const route of ['/api/status', '/preview.mjpg', '/live.ts', '/live.h264']) {
      assert.equal((await fetch(base + route, { headers: { Origin: 'https://external.invalid' } })).status, 403);
      assert.equal((await fetch(base + route, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    }
    assert.equal((await fetch(`${base}/api/status`)).headers.get('access-control-allow-origin'), null);

    // 2. Control forwarding (including v2 fps, bitrate, lowLatency fields and discarding unknown keys)
    const locked = await fetch(`${base}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exposureLocked: true }),
    }).then((r) => r.json());
    assert.equal(locked.exposureLocked, true);

    const remote = {
      cameraId: '1',
      focusLocked: true,
      zoom: 1.5,
      exposureCompensation: 2,
      torch: false,
      stabilization: true,
      fps: 60,
      bitrate: 16000000,
      lowLatency: true,
    };
    await fetch(`${base}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...remote, unexpected: 'discard' }),
    });
    assert.deepEqual(lastCommand, remote);

    assert.equal((await fetch(`${base}/native.js`)).status, 200);
    assert.equal((await fetch(`${base}/native.css`)).status, 200);
    assert.equal((await fetch(`${base}/api/webcam`, { method: 'POST', headers: { Origin: 'https://external.invalid' }, body: '{"action":"start"}' })).status, 403);

    // 3. Verify lazy MJPEG fallback preview, raw H.264 stream, pure-JS MPEG-TS stream, and UDP push
    const previewTask = (async () => {
      const response = await fetch(`${base}/preview.mjpg`, { signal: AbortSignal.timeout(15000) });
      const reader = response.body.getReader();
      let buffer = Buffer.alloc(0);
      try {
        while (buffer.indexOf(Buffer.from([255, 217])) < 0) {
          const part = await reader.read();
          if (part.done) throw new Error('Preview ended');
          buffer = Buffer.concat([buffer, Buffer.from(part.value)]);
        }
        assert.ok(buffer.indexOf(Buffer.from([255, 216])) >= 0);
      } finally {
        await reader.cancel();
      }
    })();

    const rawH264Task = (async () => {
      const response = await fetch(`${base}/live.h264`, { signal: AbortSignal.timeout(15000) });
      assert.equal(response.headers.get('content-type'), 'video/h264');
      const reader = response.body.getReader();
      let got = 0;
      try {
        while (got < 40000) {
          const part = await reader.read();
          if (part.done) throw new Error('Raw H.264 ended early');
          got += part.value.length;
        }
      } finally {
        await reader.cancel();
      }
    })();

    const response = await fetch(`${base}/live.ts`, { signal: AbortSignal.timeout(15000) });
    assert.equal(response.headers.get('content-type'), 'video/mp2t');
    const reader = response.body.getReader();
    const pieces = [];
    let length = 0;
    try {
      while (length < 500000) {
        const part = await reader.read();
        if (part.done) throw new Error(`Video ended before enough data: ${diagnostics}`);
        pieces.push(Buffer.from(part.value));
        length += part.value.length;
      }
    } finally {
      await reader.cancel();
    }

    await Promise.all([previewTask, rawH264Task]);

    // Verify UDP MPEG-TS datagrams arrived directly
    assert.ok(udpBytes > 50000, `Expected UDP MPEG-TS bytes > 50KB, got ${udpBytes}`);

    // Verify telemetry reports v2-framed protocol and sub-10ms pure-JS muxing
    const status = await fetch(`${base}/api/status`).then((r) => r.json());
    assert.equal(status.app.version, '2.0.0');
    assert.equal(status.receiver.telemetry.protocol, 'v2-framed');
    assert.ok(status.receiver.telemetry.avgMuxMs < 15, `Expected fast mux, got ${status.receiver.telemetry.avgMuxMs}ms`);

    // Verify pure-JS MPEG-TS decodes cleanly in FFmpeg as 1920x1080 30fps
    const temp = await mkdtemp(path.join(tmpdir(), 'spid9y-v2-verify-'));
    const file = path.join(temp, 'native-stream.ts');
    await writeFile(file, Buffer.concat(pieces));
    const probe = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'info', '-i', file, '-t', '1', '-f', 'null', '-'], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let probeOutput = '';
    probe.stderr.on('data', (d) => { probeOutput += d; });
    const [code] = await once(probe, 'close');
    assert.equal(code, 0, probeOutput);
    assert.match(probeOutput, /1920x1080/);
    assert.match(probeOutput, /30 fps/);
  } finally {
    receiver?.kill();
    for (const child of children) child.kill();
    for (const socket of sockets) socket.destroy();
    try { udpSink.close(); } catch {}
    await Promise.all([
      new Promise((resolve) => video.close(resolve)),
      new Promise((resolve) => control.close(resolve)),
    ]);
  }
});
