# The Android display app

A browser pointed at the [home server](../home-server/README.md) is enough to be a display. The app in `android/`
is the same display page in a wrapper that does what a browser cannot:

- runs full screen with the system bars hidden, and keeps the screen on;
- can be chosen as the device's **home app**, so the device starts straight
  into the display and the Home button comes back to it;
- shows its own "Connecting" text until Wallport's page has loaded, never a
  browser error page, and never navigates anywhere but the Wallport server;
- when the device is provisioned with the app as **device owner**, locks the
  device to the app (no status bar, no recent apps, no lock screen).

It uses only Android platform APIs (no libraries) and supports Android 5 and
later. The display page inside it is the one every display uses, so pairing
and everything else work the same.

## Install

1. On the tablet, open `https://<your Wallport>/downloads/wallport-display.apk`
   in its browser and install it (Android asks you to allow installing from
   that browser the first time).
2. Open **Wallport**. Enter the server address if it is not already filled in
   and choose **Connect**. The display shows its pairing code.
3. Press the Home button and choose **Wallport**, **Always**, to make it the
   home app.

To change the server later, or to reach Android's settings, tap the top-left
corner of the screen seven times within five seconds.

## Full kiosk lock (optional)

Making the app device owner needs a device with no accounts on it (a fresh or
factory-reset tablet), USB debugging, and one command from a computer:

    adb shell dpm set-device-owner io.wallport.display/.AdminReceiver

After that the app locks the device to itself each time it starts, makes
itself the home app, disables the lock screen and keeps the screen on whenever
the device has power. To undo it, factory-reset the device.

## Build

You need JDK 17, Gradle 8.11 and the Android SDK (platform 35):

    cd android && gradle assembleRelease

That signs the app with your debug key. To sign a release, set
`WALLPORT_KEYSTORE_FILE` (a PKCS#12 file whose key alias is `wallport`) and
`WALLPORT_KEYSTORE_PASSWORD`. A new build installs over an old one only if both
were signed with the same key, so keep that key safe and never commit it.

`ci-setup.sh` installs Gradle and the SDK on a plain Linux machine with JDK 17,
as the GitHub checks do. To have the home server offer the app, copy the APK to
`home-server/downloads/wallport-display.apk`. The server then serves it at
`/downloads/wallport-display.apk`.
