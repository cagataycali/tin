#!/bin/sh
# A static wasm2c for Linux (arm64 and x64), built from wabt's pinned source with zig cc (musl, -static) and wabt's own
# SHA-256 (USE_INTERNAL_SHA256=ON). wabt's Linux release links OpenSSL 3's libcrypto.so.3 (for SHA256 alone) and libstdc++,
# so it does not start where OpenSSL 3 is gone (Ubuntu 26.10 ships OpenSSL 4); this one needs nothing but the kernel.
# cloud/publish-cli.mjs publishes the results as cli/wasm2c-<wabt>-linux-<arch>.tgz (one file, wasm2c); scripts/install-native.sh pins their sha256
# (the build is reproducible: same source, same zig, same bytes; this script checks them against the pins; TIN_W2C_REPIN=1
# prints new ones instead of failing, for a wabt or zig upgrade).
#   sh scripts/build-wasm2c-linux.sh <out-dir>     needs zig (TIN_ZIG, zig on PATH, or pip install ziglang), cmake, ninja
set -eu
out="${1:?usage: build-wasm2c-linux.sh <out-dir>}"
WABT=1.0.42
SRC_SHA=a76cda3c174a43097863a07fc0b0c202f770f53e21806ea2636f167d1ffb1e30
here=$(cd "$(dirname "$0")" && pwd)
pin() { sed -n "s/^ *linux-$1) w2c=\([0-9a-f]*\) ;;$/\1/p" "$here/install-native.sh"; }
zig="${TIN_ZIG:-$(command -v zig || true)}"
[ -n "$zig" ] || { echo "build-wasm2c-linux: needs zig (TIN_ZIG, zig on PATH, or pip install ziglang)" >&2; exit 1; }
cmake="${CMAKE:-cmake}"; ninja="${NINJA:-ninja}"
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
mkdir -p "$out"; out=$(cd "$out" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
curl -fsSL "https://github.com/WebAssembly/wabt/releases/download/$WABT/wabt-$WABT.tar.xz" -o "$tmp/src.tar.xz"
[ "$(sha256 "$tmp/src.tar.xz")" = "$SRC_SHA" ] || { echo "build-wasm2c-linux: wabt source checksum mismatch" >&2; exit 1; }
tar xf "$tmp/src.tar.xz" -C "$tmp"
cp "$tmp/wabt-$WABT/LICENSE" "$out/wabt-LICENSE" # published beside the binary
for arch in arm64 x64; do
  t=$([ "$arch" = arm64 ] && echo aarch64 || echo x86_64)
  for tool in cc c++ ar ranlib; do
    case $tool in cc|c++) printf '#!/bin/sh\nexec "%s" %s -target %s-linux-musl "$@"\n' "$zig" "$tool" "$t" ;; *) printf '#!/bin/sh\nexec "%s" %s "$@"\n' "$zig" "$tool" ;; esac > "$tmp/$tool-$t"
    chmod +x "$tmp/$tool-$t"
  done
  "$cmake" -S "$tmp/wabt-$WABT" -B "$tmp/b-$t" -G Ninja -DCMAKE_MAKE_PROGRAM="$(command -v "$ninja")" -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR="$t" -DCMAKE_C_COMPILER="$tmp/cc-$t" -DCMAKE_CXX_COMPILER="$tmp/c++-$t" \
    -DCMAKE_AR="$tmp/ar-$t" -DCMAKE_RANLIB="$tmp/ranlib-$t" -DUSE_INTERNAL_SHA256=ON -DBUILD_TESTS=OFF -DBUILD_LIBWASM=OFF \
    -DWITH_WASI=OFF -DCMAKE_EXE_LINKER_FLAGS="-static -s" \
    -DCMAKE_C_FLAGS="-ffile-prefix-map=$tmp=." -DCMAKE_CXX_FLAGS="-ffile-prefix-map=$tmp=." >"$tmp/cfg-$t.log" 2>&1 || { tail -20 "$tmp/cfg-$t.log" >&2; exit 1; }
  "$ninja" -C "$tmp/b-$t" wasm2c >"$tmp/build-$t.log" 2>&1 || { tail -20 "$tmp/build-$t.log" >&2; exit 1; }
  cp "$tmp/b-$t/wasm2c" "$out/wasm2c-$WABT-linux-$arch"
  got=$(sha256 "$out/wasm2c-$WABT-linux-$arch"); want=$(pin "$arch")
  [ "$got" = "$want" ] || [ "${TIN_W2C_REPIN:-0}" = 1 ] || { echo "build-wasm2c-linux: wasm2c-$WABT-linux-$arch is $got, install-native.sh pins $want" >&2; exit 1; }
  echo "wasm2c-$WABT-linux-$arch: $(wc -c < "$out/wasm2c-$WABT-linux-$arch" | tr -d ' ') bytes, sha256 $got"
done
