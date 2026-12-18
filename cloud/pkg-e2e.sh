#!/usr/bin/env bash
# The registry's definition of done: from a fresh HOME, install tin from tin.ad, tin new, tin add @tin/text, use it, tin run;
# then the same project installs with the network off (from ~/.tin/cache). Prints each step's time and a JSON line last.
#   cloud/pkg-e2e.sh            (TIN_BASE=https://tin.ad, PKG=@tin/text)
set -uo pipefail
START=$(date +%s)
WORK=$(mktemp -d /tmp/tin-pkg-e2e.XXXXXX)
export HOME="$WORK/home"; mkdir -p "$HOME"
BASE=${TIN_BASE:-https://tin.ad}
PKG=${PKG:-@tin/text}
step() { echo "[$(( $(date +%s) - START ))s] $*"; }
fail() { step "FAIL: $*"; echo "{\"ok\":false,\"seconds\":$(( $(date +%s) - START )),\"failed\":\"$*\"}"; exit 1; }

step "install: curl -fsSL $BASE/install.sh | bash"
curl -sS -m 120 -fsSL "$BASE/install.sh" | bash >"$WORK/install.log" 2>&1 || { tail -5 "$WORK/install.log"; fail "install.sh"; }
TIN="$HOME/.tin/bin/tin"
"$TIN" version >/dev/null || fail "tin version"
step "tin $("$TIN" version)"

cd "$WORK" && "$TIN" new app --plain >/dev/null 2>&1 || fail "tin new"
cd "$WORK/app"
step "tin new app"
"$TIN" info "$PKG" || fail "tin info $PKG"
"$TIN" add "$PKG" || fail "tin add $PKG"
step "tin add $PKG"
grep -q "\"$PKG\"" tin.toml || fail "tin.toml has no $PKG"
grep -q 'sha256 = "' tin.lock || fail "tin.lock has no sha256"
cat > main.tin <<'TIN'
import "@tin/text"

fn main() {
  print(text.slug("Hello, Tin packages"))
  print(text.titleCase("one small step"))
}
TIN
OUT=$("$TIN" run main.tin 2>&1) || fail "tin run: $OUT"
step "tin run: $(echo "$OUT" | tr '\n' ' ')"
[ "$OUT" = "$(printf 'hello-tin-packages\nOne Small Step')" ] || fail "unexpected output: $OUT"

rm -rf .tin
"$TIN" install --offline >/dev/null 2>&1 || fail "offline install from ~/.tin/cache"
OUT2=$("$TIN" run main.tin 2>&1) || fail "tin run after offline install"
step "offline install from ~/.tin/cache, then tin run: ok"
SECS=$(( $(date +%s) - START ))
echo "{\"ok\":true,\"seconds\":$SECS,\"package\":\"$PKG\",\"tin\":\"$("$TIN" version)\"}"
