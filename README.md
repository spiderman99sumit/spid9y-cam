# Spid9y Cam v2

**Turn a spare Android phone into a USB webcam for OBS on Windows.**

Use it as a facecam, a second angle, or an overhead camera. You can see the feed and lock exposure and white balance from a browser on your PC, so the image can stay consistent while you stream or record. Video travels over USB and stays on your devices.

[Download the Windows beta](https://github.com/spiderman99sumit/spid9y-cam/releases/tag/v2.0.0-beta.1) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Tested compatibility](docs/COMPATIBILITY.md)

## Why use it?

- **Use the phone you already have.** Capture native 1080p on a compatible lens. Start at 30 fps and try 60 fps if your phone supports it.
- **Set up the shot from your PC.** Switch lenses, zoom, and lock exposure or white balance. The controls you see depend on the selected lens.
- **Send video straight to OBS.** The direct feed uses the phone's H.264 stream. The PC receiver packages it for OBS without encoding the video again.
- **Keep it local.** The app is free and open source. Camera capture runs over USB with no account, cloud relay, or watermark.

## What you need

- Windows 10 or 11, 64-bit, and OBS Studio.
- An Android 8 or newer phone with a lens and hardware encoder that support 1080p.
- A USB cable that transfers data, plus internet access for the one-time setup download.
- A microphone connected to your PC if you need audio. Spid9y Cam sends video only.

This is a public beta. Frame rate, camera controls, and response time depend on the phone, lens, lighting, and OBS settings.

## Set up the camera

1. Download **Spid9y-Cam-Windows.zip** from the [v2 beta release](https://github.com/spiderman99sumit/spid9y-cam/releases/tag/v2.0.0-beta.1). Extract the entire folder. If you're upgrading from v1, run **Stop Native Camera.cmd** in the old folder first.
2. Run **Setup Runtime.cmd** once to download and verify the tools the app uses.
3. Enable [USB debugging](https://developer.android.com/studio/run/device#set-up-a-device-for-development) on the phone. Connect one unlocked Android phone and accept the debugging prompt for your PC.
4. Run **Start Native Camera.cmd**. The launcher installs or updates the Android app and opens [the local control panel](http://localhost:8780). If the phone blocks the install, open the bundled **Spid9y-Cam-Android.apk** on the phone to install it manually.
5. Allow camera access and keep the phone unlocked with Spid9y Cam visible in landscape. Press **Start camera** in the control panel if the feed hasn't started.

## Add the feed to OBS

1. Add a **Media Source** and untick **Local File**.
2. Paste this into **Input**.

```text
udp://127.0.0.1:8880?fifo_size=65536&overrun_nonfatal=1
```

3. Set **Input Format** to `mpegts` and start at **0 MB** network buffering. If the feed stalls, try the HTTP input below and raise buffering to **1 MB**.

```text
http://127.0.0.1:8780/live.ts
```

### Use the webcam picker

In **OBS & Outputs**, click **Start webcam output**. Then choose **OBS Virtual Camera** in your app's camera picker, or add it as a **Video Capture Device** in OBS. This uses the virtual-camera component installed with OBS. Keep OBS's own **Start Virtual Camera** output off while Spid9y Cam uses that device.

## Try the preview without a phone

On Windows, run **Setup Runtime.cmd**, open PowerShell in the extracted folder, and run `.\tools\node.exe .\native-server.mjs`. Open [localhost:8780](http://localhost:8780) and click **Run USB Loopback** to see a generated test pattern. You can try the OBS inputs with that pattern, too. The test checks the PC-side video path without measuring your phone's camera or USB connection. Press **Ctrl+C** in PowerShell when you're done.

When you're using a real phone, run **Stop Native Camera.cmd** to stop the Windows receiver and its webcam output. Tap **Stop camera** on the phone to end capture.

## Source and feedback

[Build and test from source](https://github.com/spiderman99sumit/spid9y-cam/blob/main/docs/DEVELOPMENT.md) · [Report a bug](https://github.com/spiderman99sumit/spid9y-cam/issues/new/choose) · [Privacy](PRIVACY.md)

If you try the beta, include your phone model, Android version, lens, selected frame rate, and the OBS input you used when reporting a result.

Spid9y Cam is licensed under [GPL-2.0-only](LICENSE). Downloaded runtime tools keep their own licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md).
