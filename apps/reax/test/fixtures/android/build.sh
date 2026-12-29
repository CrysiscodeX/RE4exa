#!/bin/sh
# Builds notes.apk from src/ (unsigned; it is read, never installed). Made with a JDK 21 and Ubuntu 24.04's packages
# aapt, dalvik-exchange and android-sdk-platform-23, unpacked under the folder given: sh build.sh <folder>
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$1" && pwd)
sdk=$root/usr/lib/android-sdk
jar=$sdk/platforms/android-23/android.jar
libs=$(find "$root" -name '*.so*' -exec dirname {} \; | sort -u | paste -sd: -)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/classes"
javac -nowarn -source 8 -target 8 -bootclasspath "$jar" -d "$work/classes" "$here/src/Notes.java"
java -cp "$sdk/build-tools/debian/lib/dx.jar" com.android.dx.command.Main --dex --min-sdk-version=23 \
  --output="$work/classes.dex" "$work/classes"
LD_LIBRARY_PATH=$libs "$sdk/build-tools/debian/aapt" package -f -M "$here/src/AndroidManifest.xml" -S "$here/src/res" -I "$jar" \
  -F "$work/notes.apk"
touch -d '2026-01-01T00:00:00Z' "$work/classes.dex"
(cd "$work" && zip -q -X notes.apk classes.dex)
cp "$work/notes.apk" "$here/notes.apk"
