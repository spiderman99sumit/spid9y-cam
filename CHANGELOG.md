# Changelog

## 2.0.0-beta.1

- Added selectable 30/60 fps capture on supported phones, bitrate controls, and a smaller Android video queue.
- Added frame timestamps and a new USB format. The receiver can also read the original raw H.264 stream.
- Added direct UDP output for OBS and moved MPEG-TS packaging into the Windows receiver. HTTP output remains available.
- Redesigned the browser monitor with WebCodecs video, stream stats, and a generated test pattern.
- Changed the virtual webcam to use the raw H.264 feed and pass the latest decoded frame to OBS Virtual Camera.
- Restricted the receiver to local connections and added automatic APK upgrades from the first public beta.

## 0.1.0-beta.1

First public beta, extracted from the working native prototype and rebranded as Spid9y Cam.

- Native Camera2 → hardware AVC 1080p30 target over local USB-forwarded sockets.
- Front camera default and web controls for supported camera settings.
- Direct OBS MPEG-TS stream and optional existing OBS virtual-camera output.
- Optional native horizontal mirroring without another encoding step.
