#!/bin/sh
# Prepares a plain JDK 17 container to build the app: Gradle and the Android
# SDK command-line tools, both kept in .cache/ between pipeline runs.
# Needs: curl, unzip, a JDK. Sets nothing itself; the caller exports
# ANDROID_HOME and adds $GRADLE_DIST/bin to PATH (see .github/workflows/ci.yml).
set -eu

GRADLE_VERSION=8.11.1
GRADLE_SHA256=f397b287023acdba1e9f6fc5ea72d22dd63669d59ed4a289a29b1a76eee151c6
CMDLINE_TOOLS=commandlinetools-linux-11076708_latest.zip

: "${ANDROID_HOME:?set ANDROID_HOME}"
: "${GRADLE_DIST:?set GRADLE_DIST}"

if [ ! -x "$GRADLE_DIST/bin/gradle" ]; then
  work="$(mktemp -d)"
  curl -fsSL -o "$work/gradle.zip" "https://services.gradle.org/distributions/gradle-$GRADLE_VERSION-bin.zip"
  echo "$GRADLE_SHA256  $work/gradle.zip" | sha256sum -c -
  unzip -q "$work/gradle.zip" -d "$work"
  rm -rf "$GRADLE_DIST"
  mkdir -p "$(dirname "$GRADLE_DIST")"
  mv "$work/gradle-$GRADLE_VERSION" "$GRADLE_DIST"
  rm -rf "$work"
fi

if [ ! -x "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" ]; then
  work="$(mktemp -d)"
  curl -fsSL -o "$work/tools.zip" "https://dl.google.com/android/repository/$CMDLINE_TOOLS"
  unzip -q "$work/tools.zip" -d "$work"
  mkdir -p "$ANDROID_HOME/cmdline-tools"
  rm -rf "$ANDROID_HOME/cmdline-tools/latest"
  mv "$work/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest"
  rm -rf "$work"
fi

# Accepting the licences lets the build fetch the platform and build tools it needs.
yes | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null 2>&1 || true
"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" "platforms;android-35" "build-tools;35.0.0" "platform-tools" >/dev/null
