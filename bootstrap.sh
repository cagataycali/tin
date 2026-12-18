#!/bin/sh
# Build tin from a fresh clone with a C compiler and nothing else: no Node, no wabt, no downloads.
#
#   sh bootstrap.sh                 build build/tin from the seed and compiler/*.tin, and check the result
#   sh bootstrap.sh seed            the same, then rewrite the seed from these sources (commit bootstrap/seed.*)
#   sh bootstrap.sh verify-seed     the same, then fail unless the committed seed is exactly what these sources build
#
# CC picks the C compiler (default cc). TIN_BUILD picks the output directory (default build).
#
# How (bootstrap/w2c.c turns WebAssembly into C; bootstrap/seed.wasm.gz is the compiler as a module):
#   w2c        cc bootstrap/w2c.c                                  a small translator, read it
#   stage0     w2c seed.wasm  -> C -> cc                           the seed compiler (its sha256 is in bootstrap/seed.txt)
#   stage1     stage0 builds compiler/tinc.tin                     the compiler of these sources
#   check      stage1 builds compiler/tinc.tin: the module must be byte for byte the one stage1 was made from.
#              If the sources changed how code is generated since the seed, one more stage reaches it, or this fails.
set -eu

die() { printf 'bootstrap: %s\n' "$*" >&2; exit 1; }
say() { printf 'bootstrap: %s\n' "$*"; }

mode=${1:-build}
case "$mode" in build|seed|verify-seed) ;; *) die "usage: sh bootstrap.sh [seed | verify-seed]" ;; esac

root=$(cd "$(dirname "$0")" && pwd)
cd "$root"
PWD=$root; export PWD
out=${TIN_BUILD:-build}
case "$out" in /*) ;; *) out="$root/$out" ;; esac
CC=${CC:-cc}; export CC

for t in "${CC%% *}" gzip uname mktemp cmp sed; do command -v "$t" >/dev/null 2>&1 || die "needs $t (a C compiler: macOS xcode-select --install; Debian/Ubuntu apt-get install build-essential)"; done
if command -v sha256sum >/dev/null 2>&1; then sha() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
else die "needs sha256sum or shasum"; fi
os=$(uname -s)
case "$os" in Darwin) gc="-Wl,-dead_strip" ;; Linux) gc="" ;; *) die "tin builds on macOS and Linux; this is $os" ;; esac

# TIN_BUILD can name a directory with other work in it. Only clean up our own
# scratch space, and leave a working compiler in place until the new one passes.
mkdir -p "$out"
for d in bin w2c w2c/bin w2c/wasm2c; do
  [ ! -L "$out/$d" ] || die "refusing to build through a link: $out/$d"
done
if [ -e "$out/tin" ] || [ -e "$out/tinc.wasm" ] || [ -e "$out/bin/tinc" ] || [ -e "$out/w2c" ]; then
  [ -f "$out/tin" ] && [ ! -L "$out/tin" ] && grep -qx '# the native tin built by bootstrap.sh' "$out/tin" ||
    die "unrecognized build output in $out; set TIN_BUILD to an empty directory"
fi
B=$(mktemp -d "$out/.bootstrap.XXXXXX")
trap 'rm -rf "$B"' EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$B/w2c/bin" "$B/w2c/wasm2c" "$B/stage0" "$B/stage1"

say "w2c: compiling bootstrap/w2c.c"
$CC -std=gnu11 -O2 -o "$B/w2c/bin/wasm2c" bootstrap/w2c.c || die "could not compile bootstrap/w2c.c"
cp bootstrap/wasm-rt/* "$B/w2c/wasm2c/"
W2C="$B/w2c/bin/wasm2c"

want=$(sed -n 's/^sha256=//p' bootstrap/seed.txt)
gzip -dc bootstrap/seed.wasm.gz > "$B/stage0/tinc.wasm" || die "could not unpack bootstrap/seed.wasm.gz"
got=$(sha "$B/stage0/tinc.wasm")
[ -n "$want" ] && [ "$got" = "$want" ] || die "bootstrap/seed.wasm.gz is not the seed bootstrap/seed.txt names (sha256 $got, expected $want)"

say "stage0: the seed compiler ($(sed -n 's/^commit=//p' bootstrap/seed.txt | cut -c1-12))"
"$W2C" "$B/stage0/tinc.wasm" -o "$B/stage0/tin.c" -n tin
h=src/native
# shellcheck disable=SC2086
$CC -O1 -w -o "$B/stage0/tinc" -I"$B/w2c/wasm2c" -I"$B/stage0" -I$h "$B/stage0/tin.c" $h/abi.c \
  "$B/w2c/wasm2c/wasm-rt-impl.c" "$B/w2c/wasm2c/wasm-rt-mem-impl.c" "$B/w2c/wasm2c/wasm-rt-exceptions-impl.c" \
  $h/tinhost.c $h/robot.c $h/sqlite.c $h/mesh.c $gc -lm -lpthread || die "could not compile the seed"
"$B/stage0/tinc" version >/dev/null || die "the seed compiler does not run"

# tinc itself can fetch (package downloads). HTTPS needs Mbed TLS (sh scripts/install-native.sh tls); without it
# the compiler is built without TLS, and says so when an https URL is asked for. The module is the same either way.
case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; *) arch=x64 ;; esac
[ "$os" = Darwin ] && tos=macos || tos=linux
mbed=${TIN_MBEDTLS:-$HOME/.tin/mbedtls-3.6.7/$tos-$arch}
if [ -z "${TIN_TLS:-}" ] && [ ! -f "$mbed/lib/libmbedtls.a" ]; then
  TIN_TLS=0; export TIN_TLS
  say "no Mbed TLS here: building tin without HTTPS (sh scripts/install-native.sh tls, then run this again, to have it)"
fi

# build <compiler> <executable> <module>: the compiler builds compiler/tinc.tin; the linked module is kept
build() {
  TIN_WASM2C="$W2C" TIN_W2C_KEEP="$3" "$1" build compiler/tinc.tin --native -o "$2" >/dev/null
  [ -s "$3" ] || die "$1 did not hand its module to w2c"
}
say "stage1: the seed builds compiler/tinc.tin"
build "$B/stage0/tinc" "$B/stage1/tinc" "$B/stage1/tinc.wasm"
say "check: stage1 builds compiler/tinc.tin again"
n=1
build "$B/stage1/tinc" "$B/next" "$B/next.wasm"
while ! cmp -s "$B/stage$n/tinc.wasm" "$B/next.wasm"; do
  [ "$n" -lt 3 ] || die "no fixpoint after $n stages: the compiler's output differs from the module it was built from"
  n=$((n + 1)); mkdir -p "$B/stage$n"
  mv "$B/next" "$B/stage$n/tinc"; mv "$B/next.wasm" "$B/stage$n/tinc.wasm"
  say "stage$n differs from stage$((n - 1)) (the sources changed what is generated): building once more"
  build "$B/stage$n/tinc" "$B/next" "$B/next.wasm"
done
rm -f "$B/next" "$B/next.wasm"
final="$B/stage$n"
sum=$(sha "$final/tinc.wasm")
say "fixpoint: stage$n reproduces itself byte for byte (module sha256 $sum)"

# a smoke test of the thing just built: a program is built and run, and an unsafe one is refused
t="$B/smoke"; mkdir -p "$t"
printf 'fn main() { print("hello {6 * 7}") }\n' > "$t/hello.tin"
greeting=$(TIN_WASM2C="$W2C" "$final/tinc" build "$t/hello.tin" --native -o "$t/hello" >/dev/null && "$t/hello")
[ "$greeting" = "hello 42" ] || die "smoke test: hello printed '$greeting'"
printf '/// Delete everything.\nguarded tool fn wipe() => print("gone")\nfn main() { wipe() }\n' > "$t/unsafe.tin"
if "$final/tinc" check "$t/unsafe.tin" >"$t/unsafe.out" 2>&1; then die "smoke test: a guarded call without approve was accepted"; fi
grep -q 'approve' "$t/unsafe.out" || die "smoke test: the unsafe program failed for another reason: $(cat "$t/unsafe.out")"

mkdir -p "$B/bin"
cp "$final/tinc" "$B/bin/tinc"
# the compiler as WebAssembly, for the JavaScript hosts (web/tinc.js: the sites, the playground): built from a copy of
# compiler/ without the data only native and WASI builds use, with the two entries a warm instance is driven by
mkdir -p "$B/web/compiler"
cp compiler/*.tin "$B/web/compiler/"
sh bootstrap/web-stubs.sh "$B/web/compiler"
(cd "$B/web" && PWD="$B/web" && export PWD && "$final/tinc" build compiler/tinc.tin -o "$B/tinc.wasm" --export tinWarm --export tinWarmRun >/dev/null) || die "could not write $B/tinc.wasm"
# Keep the absolute path so the launcher also works through a symlink. Quote it as shell data.
quoted=$(printf '%s' "$out" | sed "s/'/'\\\\''/g")
cat > "$B/tin" <<LAUNCH
#!/bin/sh
# the native tin built by bootstrap.sh
dir='$quoted'
TIN_WASM2C=\${TIN_WASM2C:-"\$dir/w2c/bin/wasm2c"} TINC_AS=tin exec "\$dir/bin/tinc" "\$@"
LAUNCH
chmod 755 "$B/tin"

seedsum=$(sed -n 's/^sha256=//p' bootstrap/seed.txt)
case "$mode" in
  seed)
    gzip -9 -n -c "$final/tinc.wasm" > bootstrap/seed.wasm.gz
    commit=$(git rev-parse HEAD 2>/dev/null || echo unknown)
    [ -z "$(git status --porcelain -- compiler src/native 2>/dev/null)" ] || commit="$commit+local-changes"
    { sed -n '/^#/p' bootstrap/seed.txt; printf 'sha256=%s\ncommit=%s\n' "$sum" "$commit"; } > "$B/seed.txt"
    cp "$B/seed.txt" bootstrap/seed.txt
    say "seed rewritten: bootstrap/seed.wasm.gz ($(wc -c < bootstrap/seed.wasm.gz | tr -d ' ') bytes), bootstrap/seed.txt; commit both" ;;
  verify-seed)
    [ "$sum" = "$seedsum" ] || die "the committed seed ($seedsum) is not what these sources build ($sum): sh bootstrap.sh seed"
    say "the committed seed is exactly what these sources build" ;;
  *)
    [ "$sum" = "$seedsum" ] || say "note: the seed is older than these sources (it still builds them)" ;;
esac
mkdir -p "$out/bin" "$out/w2c/bin" "$out/w2c/wasm2c"
for file in "$B"/w2c/wasm2c/* "$B/w2c/bin/wasm2c" "$B/bin/tinc" "$B/tinc.wasm" "$B/tin"; do
  dest="$out/${file#"$B"/}"
  [ ! -d "$dest" ] || die "cannot replace a directory: $dest"
  mv -f "$file" "$dest"
done
say "done: $out/tin"
