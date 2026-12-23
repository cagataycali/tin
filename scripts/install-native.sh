#!/bin/sh
# Install what `tin build --native` needs, pinned and checksum-verified, into ~/.tin:
#   wabt 1.0.42 (wasm2c + its C runtime)      ~/.tin/wabt-1.0.42/
#   Mbed TLS 3.6.7 LTS, static, for HTTPS      ~/.tin/mbedtls-3.6.7/<os>-<arch>/{include,lib}
#   SQLite 3.54.1, static, for std/sqlite (only with `sqlite`: the amalgamation compiled with cc, about 30 seconds)
#                                              ~/.tin/sqlite-3.54.1/<os>-<arch>/{include,lib}
#   zenoh-c 1.10.1, static, for std/mesh, which also needs Mbed TLS (only with `zenoh`: the eclipse-zenoh release build,
#   about 15 MB to download)
#                                              ~/.tin/zenoh-c-1.10.1/<target>/{include,lib}
#   MuJoCo 4.0.1, static, for robots in a MuJoCo world (only with `mujoco`: needs git, cmake, ninja, a C++ compiler; a few minutes)
#                                              ~/.tin/mujoco-4.0.1/<os>-<arch>/{include,lib}
# Re-running is safe: finished steps are skipped. Needs curl, tar and a C compiler (cc); Mbed TLS (tls, all) also needs
# bzip2 and make. Missing tools are named before anything is downloaded.
#   sh scripts/install-native.sh sqlite     # SQLite for `import "std/sqlite"` (not part of `all`)
#   sh scripts/install-native.sh bluetooth  # Bluetooth Messaging on macOS and Linux (in a Tin checkout, after zenoh and tls)
#   sh scripts/install-native.sh zenoh      # zenoh-c for `import "std/mesh"` (not part of `all`; `tls` too)
#   TIN_ZENOH_TARGET=linux-x64-musl sh scripts/install-native.sh zenoh   # for `tin build --native --cross linux-x64`
#   sh scripts/install-native.sh mujoco     # MuJoCo for `robot R = id { world: mujoco }` (not part of `all`)
#   sh scripts/install-native.sh            # this machine
#   CC="zig cc -target x86_64-linux-musl" TIN_TLS_TARGET=linux-x64 sh scripts/install-native.sh tls
#                                            # Mbed TLS for another target (cross-compiling)
set -eu

TIN_HOME="${TIN_HOME:-$HOME/.tin}"
WABT=1.0.42
MBEDTLS=3.6.7
MBEDTLS_SHA=a7e8bcbec0e6f761b4af24f25677626b35f762f68eef79c08677a363212d11f6
CC="${CC:-cc}"
what="${1:-all}"
if [ "$what" = bluetooth ]; then exec sh "$(dirname "$0")/install-bluetooth.sh"; fi

os=$(uname -s | tr 'A-Z' 'a-z'); arch=$(uname -m)
case "$os" in darwin) wos=macos ;; linux) wos=linux ;; *) echo "unsupported OS $os" >&2; exit 1 ;; esac
case "$arch" in arm64|aarch64) warch=arm64 ;; x86_64|amd64) warch=x64 ;; *) echo "unsupported CPU $arch" >&2; exit 1 ;; esac
target="${TIN_TLS_TARGET:-$wos-$warch}"

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
fetch() { # url sha out
  curl -fsSL "$1" -o "$3.part"
  got=$(sha256 "$3.part")
  if [ "$got" != "$2" ]; then echo "checksum mismatch for $1: got $got, want $2" >&2; rm -f "$3.part"; exit 1; fi
  mv "$3.part" "$3"
}

# say what is missing up front, not halfway through a build (bzip2 and make were found missing only at tar xjf / make)
need="curl tar"
case "$what" in all|tls) need="$need bzip2 make" ;; sqlite|zenoh) need="$need unzip" ;; esac
missing=""
for t in $need; do command -v "$t" >/dev/null 2>&1 || missing="$missing $t"; done
cc_bin=${CC%% *}
case "$what" in all|tls|mujoco|sqlite) command -v "$cc_bin" >/dev/null 2>&1 || missing="$missing $cc_bin(C compiler)" ;; esac
if [ -n "$missing" ]; then
  echo "install-native: missing:$missing" >&2
  echo "  install them first (Debian/Ubuntu: sudo apt-get install -y curl tar bzip2 make build-essential; Fedora: sudo dnf install -y curl tar bzip2 make gcc; macOS: xcode-select --install)" >&2
  exit 1
fi

mkdir -p "$TIN_HOME"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

if [ "$what" = all ] || [ "$what" = wabt ]; then
  if [ -x "$TIN_HOME/wabt-$WABT/bin/wasm2c" ]; then echo "wabt $WABT: already in $TIN_HOME/wabt-$WABT"
  else
    case "$wos-$warch" in
      macos-arm64) sha=3f654779b436c628db3ca4323c51538815f5fbc887a6d5f3bb1c18d36281e240 ;;
      linux-arm64) sha=a7632c1cc66f70886441842ecf5a2ffa91a98c79e026059458451234ad013ea8 ;;
      linux-x64)   sha=84895407a6bbb80e918f33b16b2fb2206021c150b6bc9ff6f761263a745ab131 ;;
      *) echo "no wabt $WABT release for $wos-$warch; build it from source (https://github.com/WebAssembly/wabt)" >&2; exit 1 ;;
    esac
    fetch "https://github.com/WebAssembly/wabt/releases/download/$WABT/wabt-$WABT-$wos-$warch.tar.gz" "$sha" "$tmp/wabt.tgz"
    tar xzf "$tmp/wabt.tgz" -C "$TIN_HOME"
    if [ "$wos" = macos ]; then
      # the macOS release links Homebrew's libcrypto only for SHA256(): answer it with CommonCrypto
      w="$TIN_HOME/wabt-$WABT"
      printf '%s\n' '#include <CommonCrypto/CommonDigest.h>' '#include <stddef.h>' \
        'unsigned char *SHA256(const unsigned char *d, size_t n, unsigned char *md) { CC_SHA256(d, (CC_LONG)n, md); return md; }' > "$w/lib/sha256-stub.c"
      cc -dynamiclib -O2 -o "$w/lib/libcrypto.3.dylib" -install_name @executable_path/../lib/libcrypto.3.dylib "$w/lib/sha256-stub.c"
      for b in "$w"/bin/*; do
        old=$(otool -L "$b" | awk '/libcrypto/ {print $1}')
        [ -n "$old" ] && install_name_tool -change "$old" @executable_path/../lib/libcrypto.3.dylib "$b" 2>/dev/null && codesign -f -s - "$b" 2>/dev/null || true
      done
    fi
    if [ "$wos" = linux ]; then
      # the Linux release's wasm2c links OpenSSL 3's libcrypto.so.3 (for SHA256 alone) and libstdc++, so it does not start
      # where OpenSSL 3 is gone (Ubuntu 26.10: OpenSSL 4). Use a static one, built from the same wabt source with its own
      # SHA-256 by scripts/build-wasm2c-linux.sh and published on tin.ad (the release still gives the runtime C files).
      case "$wos-$warch" in
        linux-arm64) w2c=34fad24e7eb5a6816cc6345e6c36a5b16c760947e9d8f3d02490b66774a8d5bd ;;
        linux-x64) w2c=171de312fccc782df0d38989f23d2adea20283b5e4fcdb6f5157459fea1d4c75 ;;
      esac
      curl -fsSL "${TIN_BASE:-https://tin.ad}/cli/wasm2c-$WABT-linux-$warch.tgz" -o "$tmp/w2c.tgz"
      tar xzf "$tmp/w2c.tgz" -C "$tmp"
      got=$(sha256 "$tmp/wasm2c")
      if [ "$got" != "$w2c" ]; then echo "checksum mismatch for wasm2c-$WABT-linux-$warch: got $got, want $w2c" >&2; exit 1; fi
      chmod +x "$tmp/wasm2c"
      mv -f "$tmp/wasm2c" "$TIN_HOME/wabt-$WABT/bin/wasm2c"
    fi
    "$TIN_HOME/wabt-$WABT/bin/wasm2c" --version >/dev/null
    echo "wabt $WABT: installed in $TIN_HOME/wabt-$WABT"
  fi
fi

if [ "$what" = all ] || [ "$what" = tls ]; then
  out="$TIN_HOME/mbedtls-$MBEDTLS/$target"
  if [ -f "$out/lib/libmbedtls.a" ]; then echo "Mbed TLS $MBEDTLS ($target): already in $out"
  else
    fetch "https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-$MBEDTLS/mbedtls-$MBEDTLS.tar.bz2" "$MBEDTLS_SHA" "$tmp/mbedtls.tar.bz2"
    tar xjf "$tmp/mbedtls.tar.bz2" -C "$tmp"
    jobs=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
    make -s -C "$tmp/mbedtls-$MBEDTLS/library" -j"$jobs" CC="$CC" AR="${AR:-ar}" CFLAGS="-O2 -fPIC" libmbedtls.a libmbedx509.a libmbedcrypto.a >/dev/null
    mkdir -p "$out/lib"
    cp "$tmp/mbedtls-$MBEDTLS/library/"libmbed*.a "$out/lib/"
    cp -R "$tmp/mbedtls-$MBEDTLS/include" "$out/include"
    echo "Mbed TLS $MBEDTLS ($target): built with $CC into $out"
  fi
fi

if [ "$what" = sqlite ]; then
  SQLITE=3.54.1
  SQLITE_ZIP=sqlite-amalgamation-3540100
  # sha256 of the zip; sqlite.org publishes its SHA3-256: 92281c86e2957f9b9305890f9ac04204caa7b677cc868dc326d942689df28e30
  SQLITE_SHA=0a9c8e34352dad46006aa82836d5383bff9dc6bc9ce5a60553c05aa30e6ad1f9
  out="$TIN_HOME/sqlite-$SQLITE/$target"
  if [ -f "$out/lib/libsqlite3.a" ]; then echo "SQLite $SQLITE: already in $out"
  else
    fetch "https://sqlite.org/2026/$SQLITE_ZIP.zip" "$SQLITE_SHA" "$tmp/sqlite.zip"
    unzip -q "$tmp/sqlite.zip" -d "$tmp"
    mkdir -p "$out/lib" "$out/include"
    # one thread per program (Tin tasks take turns), no extensions loaded from disk, double-quoted strings are names
    $CC -O2 -c "$tmp/$SQLITE_ZIP/sqlite3.c" -o "$tmp/sqlite3.o" -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DQS=0 -DSQLITE_DEFAULT_MEMSTATUS=0
    ${AR:-ar} rcs "$out/lib/libsqlite3.a" "$tmp/sqlite3.o"
    cp "$tmp/$SQLITE_ZIP/sqlite3.h" "$out/include/"
    # the source too: npm run build:wasi-shim compiles it to wasm for the WASI shims (wasi-shim/build.rs)
    mkdir -p "$TIN_HOME/sqlite-$SQLITE/src" && cp "$tmp/$SQLITE_ZIP/sqlite3.c" "$tmp/$SQLITE_ZIP/sqlite3.h" "$TIN_HOME/sqlite-$SQLITE/src/"
    echo "SQLite $SQLITE ($target): built with $CC into $out"
  fi
fi
if [ "$what" = zenoh ]; then
  ZENOH=1.10.1
  ztarget="${TIN_ZENOH_TARGET:-$wos-$warch}"
  # this machine on a musl system (Alpine) takes the musl build under its own name
  libc=gnu
  if [ -z "${TIN_ZENOH_TARGET:-}" ] && [ "$wos" = linux ] && ldd --version 2>&1 | grep -qi musl; then libc=musl; fi
  case "$ztarget" in
    macos-arm64) triple=aarch64-apple-darwin; sha=82da6e95eb895413369f55d1a53eb5b621b22ab8afc446b041b7760eec240ff4 ;;
    macos-x64)   triple=x86_64-apple-darwin; sha=6578ef42b0460a0522e7af4b1baa965ec75ce39f4c652cdd938252fdf6695219 ;;
    linux-arm64) triple=aarch64-unknown-linux-$libc
      if [ $libc = musl ]; then sha=de99cc82c7ae93eaa2aa5a0c8bcfcefed7624b0e0f85c679f7dba9c54ccdff9c; else sha=65970bbed6dc10fec4fa39d05f3876e85fcb9b0f87d5be0a54bd7517240db501; fi ;;
    linux-x64)   triple=x86_64-unknown-linux-$libc
      if [ $libc = musl ]; then sha=293866bb632fd579fb0603bbfdb8d383e7c2d4eadc8ec3ae199fafa1dbc99c55; else sha=9ee0f2d732b0f3042a7e1cd3076042a2bc3ac0415587c40bc3ed7b8b62fbde11; fi ;;
    linux-arm64-musl) triple=aarch64-unknown-linux-musl; sha=de99cc82c7ae93eaa2aa5a0c8bcfcefed7624b0e0f85c679f7dba9c54ccdff9c ;;
    linux-x64-musl)   triple=x86_64-unknown-linux-musl; sha=293866bb632fd579fb0603bbfdb8d383e7c2d4eadc8ec3ae199fafa1dbc99c55 ;;
    *) echo "no zenoh-c $ZENOH build for $ztarget" >&2; exit 1 ;;
  esac
  out="$TIN_HOME/zenoh-c-$ZENOH/$ztarget"
  if [ -f "$out/lib/libzenohc.a" ]; then echo "zenoh-c $ZENOH ($ztarget): already in $out"
  else
    fetch "https://github.com/eclipse-zenoh/zenoh-c/releases/download/$ZENOH/zenoh-c-$ZENOH-$triple-standalone.zip" "$sha" "$tmp/zenoh.zip"
    mkdir "$tmp/zenoh"
    unzip -q "$tmp/zenoh.zip" -d "$tmp/zenoh"
    mkdir -p "$out/lib"
    cp -R "$tmp/zenoh/include" "$out/include"
    # the library last: its presence is what says the install finished
    cp "$tmp/zenoh/lib/libzenohc.a" "$out/lib/"
    echo "zenoh-c $ZENOH ($ztarget): installed in $out"
  fi
fi
if [ "$what" = mujoco ]; then
  MUJOCO=4.0.1
  MUJOCO_COMMIT=4ed093a9f06b170bd1564942fa37e1bb907d93e3   # tag 4.0.1 of github.com/google-deepmind/mujoco
  out="$TIN_HOME/mujoco-$MUJOCO/$wos-$warch"
  if [ -f "$out/lib/libmujoco.a" ]; then echo "MuJoCo $MUJOCO: already in $out"
  else
    command -v cmake >/dev/null || { echo "MuJoCo needs cmake and ninja (pip install cmake ninja)" >&2; exit 1; }
    git clone -q --depth 1 --branch "$MUJOCO" https://github.com/google-deepmind/mujoco "$tmp/mujoco"
    got=$(git -C "$tmp/mujoco" rev-parse HEAD)
    [ "$got" = "$MUJOCO_COMMIT" ] || { echo "MuJoCo tag $MUJOCO is $got, want $MUJOCO_COMMIT" >&2; exit 1; }
    # one static library (upstream builds it shared outside Emscripten) and no install/export step
    sed -i.bak 's/add_library(mujoco SHARED/add_library(mujoco STATIC/; s/^if(NOT EMSCRIPTEN AND NOT (APPLE AND MUJOCO_BUILD_MACOS_FRAMEWORKS))/if(FALSE)/' "$tmp/mujoco/CMakeLists.txt"
    cmake -S "$tmp/mujoco" -B "$tmp/mujoco-build" -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DMUJOCO_BUILD_EXAMPLES=OFF -DMUJOCO_BUILD_SIMULATE=OFF -DMUJOCO_BUILD_TESTS=OFF -DMUJOCO_TEST_PYTHON_UTIL=OFF \
      -DMUJOCO_WITH_USD=OFF -DMUJOCO_ENABLE_LTO=OFF -DCMAKE_C_FLAGS=-DMJ_STATIC -DCMAKE_CXX_FLAGS=-DMJ_STATIC >/dev/null
    cmake --build "$tmp/mujoco-build" --target mujoco >/dev/null
    mkdir -p "$out/lib" "$out/include"
    cp "$tmp/mujoco-build/lib/"*.a "$out/lib/"
    cp -R "$tmp/mujoco/include/mujoco" "$out/include/"
    echo "MuJoCo $MUJOCO: built static into $out"
  fi
fi
