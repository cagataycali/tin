#!/bin/sh
# Install the tin command line:  curl -fsSL https://tin.ad/install.sh | sh
# Puts tin in ~/.tin (TIN_DIR to change), links ~/.tin/bin/tin, and prints the PATH line. Run it again to update.
#   TIN_VERSION=0.1.0-abc1234   pin a version (default: latest)
# By default `tin` is tinc, the Tin compiler written in Tin, as one native binary (the manifest's
# tinc_<os>-<arch>=<file> <sha256> line): new, build, check, run, test, serve, fmt, fix, caps, tools, doc, mcp, repl, lsp,
# mesh, model, deploy (tin.ad) and the package commands, with no Node. It comes with its native toolchain — wasm2c (wabt)
# and Mbed TLS, by the manifest's native_tools script — which needs a C compiler (cc); TIN_NATIVE=0 skips the toolchain.
# What the tinc installed here can do is read from its help. The rest (--console, --target <cloud>, test --target,
# repl --yes, requests, traces, metrics, robots, register; --mic and --speaker for a tinc too old to take them) goes to
# the Node tin, installed alongside when Node 24 or newer is already here.
# A program the native tin cannot run (code: true, robot camera images, a voice agent on gemini-live: or bedrock-sonic:;
# every voice agent, for a tinc too old to run them) is handed to that Node tin by tinc.
#   TIN_NODE=0   native only, even with Node present
#   TIN_NODE=1   the Node tin as `tin` (tinc comes along as ~/.tin/bin/tinc; TIN_TINC=0 skips it)
# Where no tinc is published for this machine, the Node tin is installed.
set -eu
BASE="${TIN_BASE:-https://tin.ad}"
DEST="${TIN_DIR:-$HOME/.tin}"
VERSION="${TIN_VERSION:-latest}"
die() { printf 'tin install: %s\n' "$*" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || die "needs curl"
command -v tar >/dev/null 2>&1 || die "needs tar"
os=$(uname -s); arch=$(uname -m)
case "$os" in Darwin) os=darwin ;; Linux) os=linux ;; *) die "tin runs on macOS and Linux (on Windows, use WSL); this is $os" ;; esac
case "$arch" in x86_64|amd64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; *) die "no tin for CPU $arch yet" ;; esac
case "$VERSION" in *[!A-Za-z0-9._-]*) die "TIN_VERSION may hold letters, digits, . _ - only" ;; esac

manifest=$(curl -fsSL "$BASE/cli/$VERSION.txt") || die "could not fetch $BASE/cli/$VERSION.txt (no such version?)"
field() { printf '%s\n' "$manifest" | sed -n "s/^$1=//p" | head -n 1; }
version=$(field version); file=$(field file); sum=$(field sha256)
native=$(field "native_$os-$arch")
[ -n "$version" ] && [ -n "$file" ] && [ -n "$sum" ] || die "the manifest at $BASE/cli/$VERSION.txt is incomplete"
case "$version$file" in *[!A-Za-z0-9._-]*) die "the manifest names an unexpected file" ;; esac
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
tinc=$(field "tinc_$os-$arch")

# The native tin (tinc) is the default; the Node tin when asked for (TIN_NODE=1) or when no tinc is published here
node_ok() { command -v node >/dev/null 2>&1 && node -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' >/dev/null 2>&1; }
nonode=
if [ -z "$native" ]; then
  if [ -n "$tinc" ] && [ "${TIN_NODE:-}" != 1 ]; then nonode=1
  else
    if ! command -v node >/dev/null 2>&1 || [ "${TIN_NODE:-}" = 0 ]; then
      die "tin needs Node.js 24 or newer, and node is not on PATH (and no tinc is published for $os-$arch).
  fix: install it from https://nodejs.org (macOS: brew install node), then run this again"
    fi
    node_ok || die "tin needs Node.js 24 or newer; this is $(node --version).
  fix: update from https://nodejs.org (macOS: brew upgrade node), then run this again"
  fi
fi
if [ -n "$nonode" ]; then
  tfile=${tinc%% *}; tsum=${tinc#* }
  case "$tfile" in *[!A-Za-z0-9._-]*|"") die "the manifest names an unexpected tinc file" ;; esac
  curl -fsSL "$BASE/cli/$tfile" -o "$tmp/$tfile" || die "could not download $BASE/cli/$tfile"
  [ "$(sha "$tmp/$tfile")" = "$tsum" ] || die "checksum mismatch for $tfile; nothing was installed"
  mkdir -p "$DEST/versions/$version" "$DEST/bin"
  tar -xzf "$tmp/$tfile" -C "$DEST/versions/$version" && [ -x "$DEST/versions/$version/tinc" ] || die "could not unpack $tfile"
  ln -sfn "$DEST/versions/$version" "$DEST/current"
  ln -sfn "$DEST/current/tinc" "$DEST/bin/tinc"
  "$DEST/bin/tinc" version >/dev/null 2>&1 || die "installed, but $DEST/bin/tinc version failed"
  # with Node 24 here already (and not TIN_NODE=0), the Node tin sits alongside for what the native one lacks
  alongside=
  if [ "${TIN_NODE:-}" != 0 ] && node_ok; then
    if curl -fsSL "$BASE/cli/$file" -o "$tmp/$file" && [ "$(sha "$tmp/$file")" = "$sum" ] \
      && tar -xzf "$tmp/$file" -C "$DEST/versions/$version" --strip-components 1; then alongside=1
    else printf 'tin install: could not add the Node tin; what needs it will say so\n' >&2
    fi
  fi
  # what does this tinc do itself? Read from its help, so an older one keeps working: what it lacks goes to the Node tin
  # (an older one would also pass run --yes / --trace / --record / --replay on to the program)
  help=$("$DEST/bin/tinc" help 2>/dev/null || true)
  does() { printf '%s\n' "$help" | grep -q -- "$1"; }
  # cmds: commands the launcher hands to tinc beside the ones every tinc has; has / lacks: what the messages say
  cmds= has='new, build, check, run' lacks=
  also() { has="$has, $1"; }
  miss() { lacks="${lacks:+$lacks, }$1"; }
  runflags=0
  if does '--replay <tape>'; then runflags=1; fi
  # does it take --mic and --speaker, and run voice agents itself?
  mics=0
  if does '--mic <file.wav'; then mics=1; fi
  hastest=0
  if does ' test \[file | dir\]'; then hastest=1; cmds="$cmds test"; also test; fi
  has="$has, fmt, caps, tools"
  if does ' model ls | pull | serve | stop'; then cmds="$cmds model"; also model; fi
  if does ' serve <file.tin>'; then cmds="$cmds serve"; also serve; fi
  haswatch=0
  if does ' run | test | check --watch'; then haswatch=1; fi
  for c in 'fix <file.tin>' 'doc \[file' 'mcp <file.tin>' 'repl  ' 'lsp  ' 'mesh ca'; do
    if does " $c"; then name=${c%% *}; cmds="$cmds $name"; also "$name"; fi
  done
  if does ' analyze <request.json>'; then cmds="$cmds analyze"; fi
  # does it hand programs it cannot run to the Node tin itself?
  hands=0
  if does 'TIN_NODE_TIN'; then hands=1; fi
  if does ' deploy <file.tin> \[--name'; then cmds="$cmds deploy ls logs rm secrets login logout whoami"; also 'deploy (tin.ad)'; fi
  if does ' undeploy <name>'; then cmds="$cmds undeploy"; fi
  if does ' add <@scope/name'; then cmds="$cmds add install remove why outdated update search info publish yank"; also 'the package commands'; fi
  case " $cmds " in *" test "*) ;; *) miss 'tin test' ;; esac
  case " $cmds " in *" serve "*) ;; *) miss "$([ -n "$lacks" ] || printf 'tin ')serve" ;; esac
  case " $cmds " in *" deploy "*) ;; *) miss "$([ -n "$lacks" ] || printf 'tin ')deploy" ;; esac
  case " $cmds " in *" add "*) ;; *) lacks="${lacks:+$lacks and }the package commands" ;; esac
  # the native tin: tinc under the name tin (a launcher, not a copy)
  rm -f "$DEST/bin/tin"
  # The toolchain lands in $DEST, but tinc looks in ~/.tin: with TIN_DIR set, the launcher points it at $DEST.
  {
    printf '#!/bin/sh\n# the native tin: tinc as tin; what it lacks goes to the Node tin when one is installed beside it\nD="%s"\nRUNFLAGS=%s\nTESTS=%s\nWATCHES=%s\nMICS=%s\nNATIVE="%s "\n' "$DEST" "$runflags" "$hastest" "$haswatch" "$mics" "$cmds"
    cat <<'LAUNCH'
need= flag=
case "${1:-}" in
  ''|new|build|check|run|fmt|caps|tools|version|--version|-v|-V|help|--help|-h) ;;
  *) case "$NATIVE" in *" $1 "*) ;; *) need=1 ;; esac ;;
esac
# flags of a command tinc has that only the Node tin acts on (or that this tinc is too old for)
if [ -z "$need" ]; then
  prev=
  for a in "$@"; do
    [ "$a" = -- ] && break
    case "${1:-} $a" in
      'run --console'|'test --console'|'serve --console') need=1; flag=$a ;;
      'run --mic'|'run --speaker') if [ "$MICS" != 1 ]; then need=1; flag=$a; fi ;;
      'run --watch'|'test --watch'|'check --watch') if [ "$WATCHES" != 1 ]; then need=1; flag=$a; fi ;;
      'run --yes'|'run --trace'|'run --record'|'run --record='*|'run --replay'|'run --replay='*) if [ "$RUNFLAGS" != 1 ]; then need=1; flag=$a; fi ;;
      'test --target'|'test --preview1') if [ "$TESTS" = 1 ]; then need=1; flag=$a; fi ;;
      'repl --yes') need=1; flag=$a ;;
      'deploy --target'|'deploy --target='*) need=1; flag=--target ;;
    esac
    if [ "${1:-}" = build ]; then
      case "$prev $a" in
        '--target cloudflare'|'--target vercel'|'--target cloudrun'|'--target azure'|'--target lambda'|'--target pages'|'--target server') need=1; flag=--target ;;
      esac
    fi
    prev=$a
  done
fi
if [ -n "$need" ]; then
  if [ -f "$D/current/bin/tin" ] && command -v node >/dev/null 2>&1; then exec node "$D/current/bin/tin" "$@"; fi
  # never run a program live that was asked to replay or record
  if [ -n "$flag" ]; then echo "tin $1 $flag needs Node.js 24 for now (https://nodejs.org); then run the install line again" >&2; exit 3; fi
fi
# a program only the Node tin can run (code: true, gemini-live:, ...): tinc hands it over after its compiler
# says so, with the same arguments, when the Node tin and Node are both here
unset TIN_NODE_TIN
if [ -f "$D/current/bin/tin" ] && command -v node >/dev/null 2>&1; then TIN_NODE_TIN="$D/current/bin/tin"; export TIN_NODE_TIN; fi
if [ -z "${TIN_WASM2C:-}" ]; then for w in "$D"/wabt-*/bin/wasm2c; do [ -x "$w" ] && TIN_WASM2C=$w; done; [ -n "${TIN_WASM2C:-}" ] && export TIN_WASM2C; fi
if [ -z "${TIN_MBEDTLS:-}" ]; then
  case "$(uname -s)" in Darwin) o=macos ;; *) o=linux ;; esac; case "$(uname -m)" in arm64|aarch64) a=arm64 ;; *) a=x64 ;; esac
  for m in "$D"/mbedtls-*/"$o-$a"; do [ -f "$m/lib/libmbedtls.a" ] && TIN_MBEDTLS=$m; done; [ -n "${TIN_MBEDTLS:-}" ] && export TIN_MBEDTLS
fi
TINC_AS=tin exec "$D/current/tinc" "$@"
LAUNCH
  } > "$DEST/bin/tin"
  chmod +x "$DEST/bin/tin"
  # what no tinc does yet (checked against compiler/tinc.tin's refusals)
  if [ "$mics" = 1 ]; then
    flags='--console, --target <cloud> (build, deploy), test --target, repl --yes, tin requests, traces, metrics, robots and register'
    code='agents with code: true, robot camera images and voice agents on gemini-live or bedrock-sonic'
  else
    flags='--console, --mic, --speaker, --target <cloud> (build, deploy), test --target, repl --yes, tin requests, traces, metrics, robots and register'
    code='agents with code: true, voice agents and robot camera images'
  fi
  if [ -n "$alongside" ]; then
    printf 'installed tin %s (native: %s) in %s/bin/tin, and tinc\n' "$version" "$has" "$DEST"
    [ -z "$lacks" ] || printf '%s use the Node tin installed beside it\n' "$lacks"
    printf 'the Node tin installed beside it takes %s\n' "$flags"
    if [ "$hands" = 1 ]; then printf 'it also runs %s: tin run, test, serve and mcp hand them to it\n' "$code"
    else printf 'for %s: node %s/current/bin/tin\n' "$code" "$DEST"; fi
  else
    printf 'installed tin %s (native, no Node: %s) in %s/bin/tin, and tinc\n' "$version" "$has" "$DEST"
    [ -z "$lacks" ] || printf 'note: %s need Node 24 for now: install Node, then run this line again\n' "$lacks"
    printf 'Node 24 is needed for %s, and for %s\n' "$code" "$flags"
  fi
  tools=$(field native_tools)
  if [ "${TIN_NATIVE:-1}" != 0 ] && [ -n "$tools" ]; then
    nfile=${tools%% *}; nsum=${tools#* }
    case "$nfile" in *[!A-Za-z0-9._-]*|"") nfile= ;; esac
    if ! command -v cc >/dev/null 2>&1; then
      printf 'tin install: no C compiler (cc), so tin run, test, serve, repl and build --native will not work yet (tin build --target wasi does); install one (macOS: xcode-select --install) and run this again\n' >&2
    elif [ -n "$nfile" ] && curl -fsSL "$BASE/cli/$nfile" -o "$tmp/$nfile" && [ "$(sha "$tmp/$nfile")" = "$nsum" ]; then
      printf 'setting up the native toolchain (wasm2c, Mbed TLS) in %s\n' "$DEST"
      TIN_HOME="$DEST" sh "$tmp/$nfile" >&2 || printf 'tin install: the native toolchain did not install; tinc run and tinc build --native need it (TIN_HOME=%s sh install-native.sh)\n' "$DEST" >&2
    else
      printf 'tin install: could not download the native toolchain script; tinc build --target wasi works, tinc run needs it\n' >&2
    fi
  fi
  case ":$PATH:" in
    *":$DEST/bin:"*) printf 'run: tin run hello.tin\n' ;;
    *) printf 'add tin to your PATH (and to ~/.zshrc or ~/.bashrc to keep it):\n  export PATH="%s/bin:$PATH"\n' "$DEST" ;;
  esac
  [ -n "$alongside" ] || printf 'For those, install Node.js 24 or newer (https://nodejs.org) and run the install command again.\n'
  exit 0
fi
curl -fsSL "$BASE/cli/$file" -o "$tmp/$file" || die "could not download $BASE/cli/$file"
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/$file" | cut -d' ' -f1)
else got=$(shasum -a 256 "$tmp/$file" | cut -d' ' -f1); fi
[ "$got" = "$sum" ] || die "checksum mismatch for $file (expected $sum, got $got); nothing was installed"

mkdir -p "$DEST/versions" "$DEST/bin"
rm -rf "$DEST/versions/$version.new"; mkdir -p "$DEST/versions/$version.new"
tar -xzf "$tmp/$file" -C "$DEST/versions/$version.new" --strip-components 1
rm -rf "$DEST/versions/$version"; mv "$DEST/versions/$version.new" "$DEST/versions/$version"
ln -sfn "$DEST/versions/$version" "$DEST/current"
cat > "$DEST/bin/tin" <<SH
#!/bin/sh
exec node "$DEST/current/bin/tin" "\$@"
SH
chmod 755 "$DEST/bin/tin"
"$DEST/bin/tin" version >/dev/null 2>&1 || die "installed, but $DEST/bin/tin version failed"
printf 'installed tin %s in %s\n' "$version" "$DEST"

# tinc: optional, so a problem with it never undoes the tin install above
if [ -n "$tinc" ] && [ "${TIN_TINC:-1}" != 0 ]; then
  tfile=${tinc%% *}; tsum=${tinc#* }
  case "$tfile" in *[!A-Za-z0-9._-]*|"") tfile= ;; esac
  if [ -n "$tfile" ] && curl -fsSL "$BASE/cli/$tfile" -o "$tmp/$tfile"; then
    if command -v sha256sum >/dev/null 2>&1; then tgot=$(sha256sum "$tmp/$tfile" | cut -d' ' -f1)
    else tgot=$(shasum -a 256 "$tmp/$tfile" | cut -d' ' -f1); fi
    if [ "$tgot" = "$tsum" ] && tar -xzf "$tmp/$tfile" -C "$DEST/versions/$version" && [ -x "$DEST/versions/$version/tinc" ] \
      && "$DEST/versions/$version/tinc" version >/dev/null 2>&1; then
      ln -sfn "$DEST/current/tinc" "$DEST/bin/tinc"
      printf 'installed tinc (the Tin compiler written in Tin, one native binary: no Node) in %s/bin/tinc\n' "$DEST"
    else
      printf 'tin install: skipped tinc (its download did not check out); tin build does the same job\n' >&2
    fi
  else
    printf 'tin install: skipped tinc (could not download it); tin build does the same job\n' >&2
  fi
fi
case ":$PATH:" in
  *":$DEST/bin:"*) printf 'run: tin new hello --template hello-agent\n' ;;
  *) printf 'add tin to your PATH (and to ~/.zshrc or ~/.bashrc to keep it):\n  export PATH="%s/bin:$PATH"\n' "$DEST" ;;
esac
