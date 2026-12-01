#!/usr/bin/env bash
# Builds the bundled guest IME. Supply the maintainer's keystore to sign an update.
set -eu
: "${JAVA_HOME:?Set JAVA_HOME to a JDK 17 directory}"
: "${ANDROID_HOME:?Set ANDROID_HOME to an SDK with Android 35 and Build Tools 35.0.0}"
: "${KEYBOARD_KEYSTORE:?Set KEYBOARD_KEYSTORE to the APK signing keystore}"
: "${KEYBOARD_STORE_PASSWORD:?Set KEYBOARD_STORE_PASSWORD for apksigner}"
root=$(cd "$(dirname "$0")/.." && pwd)
source_dir="$root/native/android"
build_tools="$ANDROID_HOME/build-tools/${BUILD_TOOLS_VERSION:-35.0.0}"
android_jar="$ANDROID_HOME/platforms/android-35/android.jar"
work=$(mktemp -d "${TMPDIR:-/tmp}/apk-preview-ime.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/classes" "$work/dex"
"$JAVA_HOME/bin/javac" --release 8 -cp "$android_jar" -d "$work/classes" "$source_dir/PreviewKeyboard.java"
"$JAVA_HOME/bin/jar" cf "$work/classes.jar" -C "$work/classes" .
"$build_tools/d8" --min-api 28 --lib "$android_jar" --output "$work/dex" "$work/classes.jar"
"$build_tools/aapt2" compile --dir "$source_dir/res" -o "$work/resources.zip"
"$build_tools/aapt2" link -I "$android_jar" --manifest "$source_dir/AndroidManifest.xml" -o "$work/unsigned.apk" "$work/resources.zip"
"$JAVA_HOME/bin/jar" uf "$work/unsigned.apk" -C "$work/dex" classes.dex
"$build_tools/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"
"$build_tools/apksigner" sign --ks "$KEYBOARD_KEYSTORE" --ks-pass env:KEYBOARD_STORE_PASSWORD --v4-signing-enabled false --out "$work/keyboard.apk" "$work/aligned.apk"
"$build_tools/apksigner" verify "$work/keyboard.apk"
cp "$work/keyboard.apk" "$source_dir/keyboard.apk"
