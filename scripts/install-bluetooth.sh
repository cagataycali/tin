#!/bin/sh
# Build the pinned Bluetooth Messaging core and the CoreBluetooth radio for std/mesh. No package scripts run.
# TIN_BTM_SOURCE can point to an existing clone. Only the named Git objects are compiled, never working files.
set -eu
rev=ada650054fe304f6c38c41190cc441c518764b25
native=$(cd "$(dirname "$0")/../src/native" && pwd)
[ "$(uname -s)" = Darwin ] || { echo 'The Bluetooth radio uses macOS CoreBluetooth.' >&2; exit 1; }
arch=$(uname -m)
case "$arch" in arm64) cpu=arm64 ;; x86_64) cpu=x64 ;; *) exit 1 ;; esac
out="${TIN_HOME:-$HOME/.tin}/btm-0.2.0/macos-$cpu"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [ -n "${TIN_BTM_SOURCE:-}" ]; then
  git -C "$TIN_BTM_SOURCE" archive --output="$tmp/src.tar" "$rev" core swift/Sources LICENSE
  tar -C "$tmp" -xf "$tmp/src.tar"
else
  # Fetch just the code we build. A full checkout also downloads apps and experiment data.
  git init -q "$tmp"
  git -C "$tmp" remote add origin https://github.com/cagataycali/bluetooth-messaging.git
  git -C "$tmp" fetch -q --depth 1 --filter=blob:none origin "$rev"
  git -C "$tmp" restore --source="$rev" --worktree -- core swift/Sources LICENSE
fi
cd "$tmp"
mkdir lib include
cp core/include/btm.h include/
echo 'module CBluetoothMessaging { header "btm.h" export * }' > include/module.modulemap
for src in core/src/*.c core/src/monocypher/*.c; do
  cc -std=c99 -O2 -Iinclude -c "$src" -o "$(basename "$src").o"
done
ar rcs lib/libbtm.a ./*.c.o
swiftc -O -parse-as-library -whole-module-optimization -emit-object -target "$arch-apple-macos13" \
  -module-name TinBluetooth -Iinclude -import-objc-header "$native/mesh_radio.h" \
  swift/Sources/BluetoothMessaging/*.swift "$native/mesh_radio.swift" -o radio.o
ar rcs lib/libtinradio.a radio.o
cat > bluetooth.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>NSBluetoothAlwaysUsageDescription</key>
<string>This Tin program uses Bluetooth Messaging to discover peers and exchange mesh messages.</string>
</dict></plist>
PLIST
mkdir -p "$out/include" "$out/lib"
cp LICENSE core/src/monocypher/LICENCE.md bluetooth.plist "$out/"
cp include/btm.h "$out/include/"
cp lib/libbtm.a lib/libtinradio.a "$out/lib/"
echo "Bluetooth Messaging 0.2.0 installed in $out"
