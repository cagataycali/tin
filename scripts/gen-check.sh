#!/bin/sh
# Does scripts/gen.tin (Tin, no TypeScript generator) write the committed compiler/*.tin files byte for byte?
#
#   sh scripts/gen-check.sh [tin]        default build/tin (sh bootstrap.sh); needs Node while sources live in src/
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
PWD=$root; export PWD
TIN=${1:-build/tin}
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/out"
node scripts/extract-sources.mjs "$tmp/src"
"$TIN" run scripts/gen.tin -- "$tmp/src" "$tmp/out" >/dev/null
n=0; bad=0
for f in "$tmp"/out/*.tin; do
  n=$((n + 1))
  cmp -s "$f" "compiler/$(basename "$f")" || { echo "gen-check: compiler/$(basename "$f") differs from what scripts/gen.tin writes"; bad=$((bad + 1)); }
done
# not written by scripts/gen.tin yet: compiler/stdnotes.tin, compared with its TypeScript generator
n=$((n + 1))
node --input-type=module -e 'import { readFileSync } from "node:fs"; import { stdNotesSource } from "./scripts/gen-std-notes.ts"; process.exit(readFileSync("compiler/stdnotes.tin", "utf8") === stdNotesSource() ? 0 : 1)' || { echo "gen-check: compiler/stdnotes.tin differs from what scripts/gen-std-notes.ts writes"; bad=$((bad + 1)); }
echo "gen-check: $n files, $bad differ"
[ "$n" = 7 ] && [ "$bad" = 0 ]
