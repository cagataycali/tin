#!/bin/sh
# Every feature benchmark in turn, each started only when the machine is quiet (1-minute load ≤ 4).
#   sh run-all.sh [steps...]      default: build footprint x402 tasks loop doors mesh http lang
# Results: results/<date>/<step>.json and .log here (OUT=<dir> for another folder, say a second run on one day); the
# repo's own benches (mesh, http, lang) also write into the repo.
H=$(cd "$(dirname "$0")" && pwd); R=${OUT:-$H/results/$(date +%F)}; mkdir -p "$R"
REPO=${REPO:-$(cd "$H/../.." && pwd)}
export TIN=${TIN:-$REPO/bin/tin}
quiet() { while [ "$(sysctl -n vm.loadavg | awk '{print int($2)}')" -gt 4 ]; do sleep 10; done; }
steps=${*:-build footprint x402 tasks loop doors mesh http lang}
for s in $steps; do
  quiet
  echo "== $s $(date +%T) load $(sysctl -n vm.loadavg)"
  case $s in
    # the native executables the steps run, built by the tin under test
    build) { "$TIN" build --native "$H/app.tin" -o "$H/app-tin" && "$TIN" build --native "$H/loop/loop.tin" -o "$H/loop/loop-tin" &&
      "$TIN" build --native "$H/tasks/tasks.tin" -o "$H/tasks/tasks-tin"; } > "$R/build.log" 2>&1 ;;
    mesh) (cd "$REPO" && node bench/mesh/server.mjs 1000) > "$R/mesh.json" 2> "$R/mesh.log" ;;
    http) (cd "$REPO" && node bench/http.mjs --rounds=3 --seconds=10 --out="$R/http.json") > "$R/http.log" 2>&1 ;;
    lang) (cd "$REPO" && node bench/run.mjs) > "$R/lang.log" 2>&1 ;;
    *) node "$H/$s.mjs" --out="$R/$s.json" > "$R/$s.log" 2>&1 ;;
  esac
  echo "   exit $? $(date +%T)"
done
