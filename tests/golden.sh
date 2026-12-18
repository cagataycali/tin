#!/bin/sh
# Compare a native `tin` with recorded outputs. The runner is shell only. The full suite
# exercises JS and Python interop (node and python3), HTTPS replays (Mbed TLS) and mesh
# programs (zenoh-c). See CONTRIBUTING.md for setup.
#
#   sh tests/golden.sh [options]          every case in tests/golden/cases.tsv
#     --tin <path>       the tin to test (default build/tin, from sh bootstrap.sh)
#     --filter <text>    only cases whose line contains this
#     --jobs <n>         cases at once (default 4)
#     --cases <file>     another list of cases (default tests/golden/cases.tsv)
#     (CASES_ORACLE=1 when the tin under test is the TypeScript one: it has no gaps)
#     --update           write what this tin prints into the expected files under tests/golden/ (read the diff before
#                        committing it); expected files elsewhere (tests/expected, examples/learn) are only compared
#
# A case is one line of tests/golden/cases.tsv, tab separated:
#   mode      out: stdout must equal the file and the exit status be 0
#             all: stdout, then stderr, then "[exit N]" must equal the file
#             wasm: `tin build` must write a module with the sha256 the file holds
#   expected  path from the repo root
#   command   run | check | caps | tools | test | build
#   file      the program, from the repo root
#   stdin     a file, or - for none
#   flags     the rest of the command line, space separated, or - ; a --replay path is from the repo root
# Each case runs in a new folder holding a copy of the program's folder, so a program that writes files
# leaves the repo alone and paths in messages do not depend on where the repo is.
set -efu
# the strands fabric's endpoints of this shell too (the rest of the mesh isolation is further down)
unset TIN_MESH_STRANDS_CONNECT TIN_MESH_STRANDS_LISTEN

root=$(cd "$(dirname "$0")/.." && pwd)
cases="${CASES:-$root/tests/golden/cases.tsv}"

if command -v sha256sum >/dev/null 2>&1; then sha() { sha256sum "$1" | cut -d' ' -f1; }
else sha() { shasum -a 256 "$1" | cut -d' ' -f1; }; fi

# --one <line number>: run that case; print nothing when it passes
one() {
  IFS='	' read -r mode expected cmd file stdin flags <<EOF
$(sed -n "${1}p" "$cases")
EOF
  [ -f "$root/$file" ] || { printf 'FAIL %s %s: the program is missing\n' "$cmd" "$file"; return; }
  d=$(mktemp -d "$WORK/case.XXXXXX")
  mkdir "$d/w"
  case "$file" in
    *.src) cp "$root/$file" "$d/w/" ;;
    *) cp -R "$root/$(dirname "$file")/." "$d/w/" ;;
  esac
  base=$(basename "$file")
  # test programs kept as .src (so tools that walk every .tin file leave them alone) are run under their .tin name
  case "$base" in *.src) cp "$d/w/$base" "$d/w/${base%.src}.tin"; base="${base%.src}.tin" ;; esac
  [ "$stdin" = - ] && in=/dev/null || in="$root/$stdin"
  set --
  if [ "$flags" != - ]; then
    prev=
    for a in $flags; do
      if [ "$prev" = --replay ]; then a="$root/$a"; fi
      set -- "$@" "$a"; prev=$a
    done
  fi
  if [ "$mode" = wasm ]; then set -- "$@" -o "$d/out.wasm"; fi
  status=0
  (cd "$d/w" && PWD="$d/w" && export PWD && "$TIN" "$cmd" "$base" "$@" <"$in" >"$d/stdout" 2>"$d/stderr") || status=$?
  case "$mode" in
    out) cp "$d/stdout" "$d/got"; [ "$status" = 0 ] || printf '[exit %s]\n' "$status" >>"$d/got" ;;
    wasm) if [ "$status" = 0 ]; then sha "$d/out.wasm" >"$d/got"; else cat "$d/stderr" >"$d/got"; fi ;;
    *) { cat "$d/stdout" "$d/stderr"; printf '[exit %s]\n' "$status"; } | sed -E -e "s|$d/w|\$DIR|g" -e 's/\([0-9]+(\.[0-9]+)? ms\)/(T ms)/g' >"$d/got" ;;
  esac
  gap=$(awk -F'\t' -v e="$expected" '$1 == e { print $2 }' "$root/tests/golden/native-gaps.tsv" 2>/dev/null)
  if cmp -s "$d/got" "$root/$expected"; then
    [ -z "$gap" ] || [ -n "${CASES_ORACLE:-}" ] || printf 'FAIL %s %s passes now: take its line out of tests/golden/native-gaps.tsv\n' "$cmd" "$file"
  elif [ -n "$gap" ] && [ -z "${CASES_ORACLE:-}" ] && [ "$UPDATE" != 1 ] && [ -f "$root/$expected" ]; then printf 'gap %s %s: %s\n' "$cmd" "$file" "$gap"
  elif [ "$UPDATE" = 1 ] && [ "${expected#tests/golden/}" != "$expected" ]; then
    mkdir -p "$(dirname "$root/$expected")"; cp "$d/got" "$root/$expected"; printf 'updated %s\n' "$expected"
  else
    printf 'FAIL %s %s %s (expected %s)\n' "$cmd" "$file" "$flags" "$expected"
    { diff "$root/$expected" "$d/got" 2>&1 || :; [ "$status" = 0 ] || cat "$d/stderr"; } | head -12 | sed 's/^/    /'
  fi
  rm -rf "$d"
}

if [ "${1:-}" = --one ]; then one "$2"; exit 0; fi

TIN="$root/build/tin"; filter=; jobs=4; UPDATE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --tin) TIN=$2; shift 2 ;;
    --filter) filter=$2; shift 2 ;;
    --jobs) jobs=$2; shift 2 ;;
    --cases) case "$2" in /*) cases=$2 ;; *) cases="$PWD/$2" ;; esac; shift 2 ;;
    --update) UPDATE=1; shift ;;
    *) echo "usage: sh tests/golden.sh [--tin path] [--filter text] [--jobs n] [--update]" >&2; exit 2 ;;
  esac
done
case "$jobs" in ''|*[!0-9]*|0*) echo 'golden: --jobs needs a positive integer' >&2; exit 2 ;; esac
case "$TIN" in /*) ;; *) TIN="$PWD/$TIN" ;; esac
[ -x "$TIN" ] || { echo "golden: no tin at $TIN (sh bootstrap.sh builds build/tin)" >&2; exit 2; }
[ -f "$cases" ] || { echo "golden: $cases is missing" >&2; exit 2; }
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT INT TERM
CASES=$cases; export TIN WORK UPDATE CASES
# nothing from this machine's environment answers for the program: no keys, no approval policy
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY MISTRAL_API_KEY TIN_MODEL TIN_APPROVE OTEL_EXPORTER_OTLP_ENDPOINT
# a mesh program in the corpus must never meet a real mesh: no multicast, no gossip, no named peers
unset TIN_MESH_CONNECT ZENOH_CONNECT TIN_MESH_LISTEN ZENOH_LISTEN
TIN_MESH_SCOUTING=off; export TIN_MESH_SCOUTING

# the lines to run: not blank, not a comment, matching the filter
list=$(awk -v f="$filter" '$0 !~ /^(#|$)/ && (f == "" || index($0, f)) { print NR }' "$cases")
[ -n "$list" ] || { echo "golden: no case matches '$filter'" >&2; exit 2; }
total=$(printf '%s\n' "$list" | wc -l | tr -d ' ')
if ! printf '%s\n' "$list" | xargs -P "$jobs" -I{} sh "$root/tests/golden.sh" --one {} >"$WORK/report"; then
  cat "$WORK/report" >&2
  echo 'golden: could not run all cases' >&2
  exit 1
fi
sed '/^gap /d' "$WORK/report"
failed=$(awk '/^FAIL/ { n++ } END { print n+0 }' "$WORK/report")
gaps=$(awk '/^gap / { n++ } END { print n+0 }' "$WORK/report")
printf 'golden: %s cases, %s failed, %s known native gaps not checked (tests/golden/native-gaps.tsv)\n' "$total" "$failed" "$gaps"
[ "$failed" = 0 ]
