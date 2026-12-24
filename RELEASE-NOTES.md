# Spid9y Cam v2.0.0-beta.1

Turn a compatible Android phone into a USB camera for OBS on Windows. This beta adds a direct OBS input over local UDP, a new browser monitor, and a 60 fps option on supported phones.

## Install or upgrade

1. Download and extract **Spid9y-Cam-Windows.zip**. If you have an older Spid9y Cam receiver running, stop it from its old folder first.
2. Run **Setup Runtime.cmd**. Connect one unlocked Android phone with USB debugging enabled.
3. Run **Start Native Camera.cmd** to install or update the app and open the controls. Use **Spid9y-Cam-Android.apk** for a manual install if needed.
4. Follow the [OBS setup guide](https://github.com/spiderman99sumit/spid9y-cam#add-the-feed-to-obs). Use **SHA256SUMS.txt** if you want to verify the downloads.

## What changed

- The Windows receiver now packages H.264 for OBS directly and supports both UDP and HTTP inputs.
- The local monitor shows camera controls, stream stats, and a generated test pattern you can try without a phone.
- Compatible phones can try 1080p at 60 fps. Start at 30 fps if your phone or lens has trouble at 60 fps.
- The launcher updates an older installed APK. The APK is signed with the same certificate as the first public beta.

## Beta testing

The Android build, Windows runtime setup, and automated receiver tests passed. This package has yet to be tested end to end on a physical phone with OBS. Spid9y Cam sends video only and needs the Android app to stay visible. If you find a problem, [report it here](https://github.com/spiderman99sumit/spid9y-cam/issues/new/choose).
