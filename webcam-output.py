"""Spid9y Cam v2 — Zero-Latency 1080p30/60 Virtual Webcam Output (OBS Virtual Camera).

Key v2 latency eliminations:
  1. Direct raw Annex-B H.264 ingest (/live.h264) — skips MPEG-TS muxing & demuxing overhead.
  2. FFmpeg slice-only decoding (-thread_type slice -flags low_delay -probesize 32 -analyzeduration 0)
     eliminates the 8-16 frame (~250-500ms) default frame-level multithreading buffer!
  3. Unbuffered stdout pipe (bufsize=0) + single-slot LatestFrameSlot atomic swap — zero FIFO queue.
  4. Event-driven immediate camera.send() the exact millisecond a fresh USB frame finishes decoding.
"""
import json
import os
import pathlib
import shutil
import subprocess
import threading
import time

import numpy as np
import pyvirtualcam

ROOT = pathlib.Path(__file__).resolve().parent
WIDTH, HEIGHT = 1920, 1080
FRAME_BYTES = WIDTH * HEIGHT * 3 // 2
PORT = int(os.environ.get('NATIVE_PORT', '8780'))
stop = threading.Event()
decoder = None
ffmpeg = str(ROOT / 'tools' / 'ffmpeg.exe') if (ROOT / 'tools' / 'ffmpeg.exe').exists() else shutil.which('ffmpeg')


class LatestFrameSlot:
    """Zero-queue single-slot handoff: always keeps only the newest decoded frame."""

    def __init__(self):
        self._cond = threading.Condition()
        self._frame = None
        self._ts = 0.0
        self._seq = 0
        self.dropped_stale = 0

    def publish(self, frame_bytes):
        now = time.monotonic()
        with self._cond:
            if self._frame is not None:
                self.dropped_stale += 1
            self._frame = frame_bytes
            self._ts = now
            self._seq += 1
            self._cond.notify()

    def take(self, timeout_s):
        with self._cond:
            if self._frame is None:
                self._cond.wait(timeout=timeout_s)
            if self._frame is None:
                return None, 0.0
            frame = self._frame
            ts = self._ts
            self._frame = None
            return frame, ts

    def clear(self):
        with self._cond:
            self._frame = None
            self._ts = 0.0


slot = LatestFrameSlot()
metrics = {
    "decodedFrames": 0,
    "uniqueFramesSent": 0,
    "framesSent": 0,
    "droppedStaleFrames": 0,
    "handoffLatencyMs": 0.0,
    "lastFrameAt": 0,
    "error": "",
    "mirror": False,
    "fps": 30,
    "lowLatency": True,
}


def load_settings():
    try:
        data = json.loads((ROOT / 'webcam-settings.json').read_text(encoding='utf-8'))
        fps = 60 if int(data.get('fps', 30)) >= 60 else 30
        filters = data.get('filters') if isinstance(data.get('filters'), dict) else {}
        return {
            'mirror': data.get('mirror') is True,
            'fps': fps,
            'filters': filters,
        }
    except (OSError, ValueError, TypeError):
        return {'mirror': False, 'fps': 30, 'filters': {}}


def build_vf(settings):
    parts = []
    if settings.get('mirror'):
        parts.append('hflip')
    f = settings.get('filters') or {}
    brightness = max(-50, min(50, int(f.get('brightness', 0) or 0)))
    contrast = max(-50, min(50, int(f.get('contrast', 0) or 0)))
    saturation = max(-50, min(50, int(f.get('saturation', 0) or 0)))
    warmth = max(-50, min(50, int(f.get('warmth', 0) or 0)))
    sharpen = max(0, min(100, int(f.get('sharpen', 0) or 0)))
    if brightness or contrast or saturation:
        parts.append(f'eq=brightness={brightness * 0.004:.3f}:contrast={1 + contrast * 0.008:.3f}:saturation={1 + saturation * 0.012:.3f}')
    if warmth:
        parts.append(f'colorbalance=rm={warmth * 0.004:.3f}:bm={-warmth * 0.004:.3f}')
    if sharpen > 0:
        parts.append(f'unsharp=5:5:{sharpen * 0.012:.2f}:5:5:0.0')
    parts.append('setsar=1')
    return ','.join(parts)


def read_exact(stream, size):
    data = bytearray(size)
    view = memoryview(data)
    offset = 0
    while offset < size and not stop.is_set():
        count = stream.readinto(view[offset:])
        if not count:
            return None
        offset += count
    return data if offset == size else None


def decode():
    global decoder
    creationflags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
    while not stop.is_set():
        try:
            settings = load_settings()
            mirror = settings['mirror']
            metrics['mirror'] = mirror
            metrics['fps'] = settings['fps']
            vf = build_vf(settings)
            # Direct raw H.264 stream with slice-only threading (0 frame-threading buffer!)
            cmd = [
                ffmpeg, '-hide_banner', '-loglevel', 'error',
                '-fflags', '+nobuffer+discardcorrupt+flush_packets',
                '-flags', 'low_delay',
                '-flags2', '+fast',
                '-avioflags', 'direct',
                '-probesize', '32',
                '-analyzeduration', '0',
                '-thread_type', 'slice',
                '-threads', '2',
                '-f', 'h264',
                '-i', f'http://127.0.0.1:{PORT}/live.h264',
                '-an', '-sn',
                '-vf', vf,
                '-pix_fmt', 'nv12',
                '-f', 'rawvideo', 'pipe:1',
            ]
            decoder = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                creationflags=creationflags,
                bufsize=0,
            )
            while not stop.is_set():
                frame = read_exact(decoder.stdout, FRAME_BYTES)
                if frame is None:
                    break
                metrics['decodedFrames'] += 1
                metrics['error'] = ''
                metrics['lastFrameAt'] = int(time.time() * 1000)
                slot.publish(frame)
        except Exception as error:
            metrics['error'] = str(error)
        finally:
            if decoder:
                decoder.terminate()
                try:
                    decoder.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    decoder.kill()
                if decoder.stdout:
                    decoder.stdout.close()
        stop.wait(0.25)


def main():
    black = np.empty((HEIGHT * 3 // 2, WIDTH), dtype=np.uint8)
    black[:HEIGHT] = 16
    black[HEIGHT:] = 128
    last_frame, last_time = black, 0.0
    start = time.monotonic()
    last_save = 0.0
    settings = load_settings()
    active_fps = settings['fps']
    requested_mirror = settings['mirror']
    ema_handoff_ms = 0.0

    try:
        with pyvirtualcam.Camera(WIDTH, HEIGHT, active_fps, fmt=pyvirtualcam.PixelFormat.NV12, backend='obs') as camera:
            print(f'Spid9y Cam v2 Webcam ready: {camera.device} | 1920x1080 | {active_fps} fps | Zero-Queue NV12', flush=True)
            threading.Thread(target=decode, name='H264ZeroLatencyDecoder', daemon=True).start()
            frame_period = 1.0 / active_fps
            while not stop.is_set():
                raw, frame_ts = slot.take(timeout_s=frame_period)
                if raw is not None:
                    last_frame = np.frombuffer(raw, dtype=np.uint8).reshape(HEIGHT * 3 // 2, WIDTH)
                    last_time = frame_ts
                    handoff_ms = (time.monotonic() - frame_ts) * 1000.0
                    ema_handoff_ms = handoff_ms if ema_handoff_ms == 0.0 else (ema_handoff_ms * 0.8 + handoff_ms * 0.2)
                    metrics['handoffLatencyMs'] = round(ema_handoff_ms, 2)
                    # Push immediately upon decode without artificial sleep_until_next_frame delay!
                    camera.send(last_frame)
                    metrics['framesSent'] += 1
                    metrics['uniqueFramesSent'] += 1
                else:
                    # Only pace idle/repeat frames when no fresh USB frame arrived
                    camera.send(last_frame if time.monotonic() - last_time < 2.0 else black)
                    metrics['framesSent'] += 1

                now = time.monotonic()
                if now - last_save >= 1.0:
                    desired = load_settings()
                    if desired['mirror'] != requested_mirror:
                        requested_mirror = desired['mirror']
                        if decoder:
                            decoder.terminate()
                        slot.clear()
                        last_time = 0.0
                    metrics['droppedStaleFrames'] = slot.dropped_stale
                    state = {
                        **metrics,
                        'pid': os.getpid(),
                        'decoderPid': decoder.pid if decoder else None,
                        'device': camera.device,
                        'width': WIDTH,
                        'height': HEIGHT,
                        'targetFps': active_fps,
                        'elapsed': now - start,
                        'running': True,
                        'updatedAt': int(time.time() * 1000),
                    }
                    temp = ROOT / 'webcam-runtime.tmp'
                    temp.write_text(json.dumps(state), encoding='utf-8')
                    temp.replace(ROOT / 'webcam-runtime.json')
                    last_save = now
    finally:
        stop.set()
        if decoder:
            decoder.terminate()


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
