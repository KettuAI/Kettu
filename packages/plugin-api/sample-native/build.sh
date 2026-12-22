#!/bin/sh
# Builds build/Pulse.app for both kinds of Mac, which plugin.json names for a plugin that is loaded
# from this folder, and build/Pulse.zip, the file a release would hold.
set -eu
cd "$(dirname "$0")"
app=build/Pulse.app/Contents
rm -rf build
mkdir -p "$app/MacOS"
cp Pulse/Info.plist "$app/Info.plist"
for arch in arm64 x86_64; do
  swiftc -O -target "$arch-apple-macos13.0" Pulse/main.swift -o "build/Pulse-$arch"
done
lipo -create build/Pulse-arm64 build/Pulse-x86_64 -output "$app/MacOS/Pulse"
rm build/Pulse-arm64 build/Pulse-x86_64
# With a Developer ID and notarytool the user only has to agree once; see docs/plugin-api/native.md.
codesign --force --sign "${SIGN_AS:--}" --options runtime build/Pulse.app
ditto -c -k --keepParent build/Pulse.app build/Pulse.zip
shasum -a 256 build/Pulse.zip
stat -f 'size %z' build/Pulse.zip
