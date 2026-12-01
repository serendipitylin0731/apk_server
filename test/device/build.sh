#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=$1
tools="$ANDROID_HOME/build-tools/35.0.0"
platform="$ANDROID_HOME/platforms/android-35/android.jar"
mkdir -p "$out/classes" "$out/dex"
javac --release 8 -classpath "$platform" -d "$out/classes" "$here/Probe.java"
"$tools/d8" --min-api 30 --lib "$platform" --output "$out/dex" "$out/classes/example/apkpreview/gestures/Probe.class"
"$tools/aapt2" link -I "$platform" --manifest "$here/AndroidManifest.xml" -o "$out/base.apk"
(cd "$out/dex" && zip -q "$out/base.apk" classes.dex)
"$tools/zipalign" -f 4 "$out/base.apk" "$out/aligned.apk"
keytool -genkeypair -keystore "$out/debug.p12" -storepass android -keypass android -alias fixture -keyalg RSA -dname CN=GestureProbe -validity 30
"$tools/apksigner" sign --ks "$out/debug.p12" --ks-pass pass:android --out "$out/probe.apk" "$out/aligned.apk"
