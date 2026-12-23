#!/bin/sh
# Build the pinned Bluetooth Messaging core and the radio for std/mesh: CoreBluetooth on macOS, BlueZ on Linux.
# No package scripts run.
# TIN_BTM_SOURCE can point to an existing clone. Only the named Git objects are compiled, never working files.
set -eu
rev=84aec96ceb80a1866ba26dee2be985416c3610b8
native=$(cd "$(dirname "$0")/../src/native" && pwd)
case "$(uname -s)" in
  Darwin) os=macos ;;
  Linux) os=linux ;;
  *) echo 'The Bluetooth radio needs macOS (CoreBluetooth) or Linux (BlueZ).' >&2; exit 1 ;;
esac
arch=$(uname -m)
case "$arch" in arm64 | aarch64) cpu=arm64 ;; x86_64) cpu=x64 ;; *) echo "No Bluetooth radio for $arch." >&2; exit 1 ;; esac
if [ $os = linux ] && ! printf '#include <systemd/sd-bus.h>\n' | cc -E - >/dev/null 2>&1; then
  echo 'The Bluetooth radio talks to BlueZ through libsystemd: install its headers (Debian and Ubuntu: libsystemd-dev, Fedora: systemd-devel).' >&2
  exit 1
fi
out="${TIN_HOME:-$HOME/.tin}/btm-0.2.0/$os-$cpu"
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
mkdir -p "$out/include" "$out/lib"
if [ $os = linux ]; then
  cc -std=c11 -O2 -Iinclude -I"$native" -c "$native/mesh_radio_bluez.c" -o radio.o
else
swiftc -O -parse-as-library -whole-module-optimization -emit-object -target "$arch-apple-macos13" \
  -module-name TinBluetooth -Iinclude -import-objc-header "$native/mesh_radio.h" \
  swift/Sources/BluetoothMessaging/*.swift "$native/mesh_radio.swift" -o radio.o
cat > "$out/bluetooth.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>NSBluetoothAlwaysUsageDescription</key>
<string>This Tin program uses Bluetooth Messaging to discover peers and exchange mesh messages.</string>
</dict></plist>
PLIST
fi
ar rcs lib/libtinradio.a radio.o
cp LICENSE core/src/monocypher/LICENCE.md "$out/"
cp include/btm.h "$out/include/"
cp lib/libbtm.a lib/libtinradio.a "$out/lib/"
echo "Bluetooth Messaging 0.2.0 installed in $out"
