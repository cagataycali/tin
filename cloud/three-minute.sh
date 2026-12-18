#!/usr/bin/env bash
# The tin.ad definition of done: from a fresh HOME, install tin, write a hello agent, `tin deploy`, and curl
# a streaming answer, in under 3 minutes. Prints each step's time and a JSON summary on the last line.
#   AWS_BEARER_TOKEN_BEDROCK=... cloud/three-minute.sh            (the agent uses a real model)
#   TIN_REPO=git@github.com:cagataycali/tin.git (default)  TIN_MODEL_HELLO=<model string>  DOH=1 (resolve via 1.1.1.1)
# Install is the public one: curl -fsSL https://tin.ad/install.sh | bash (TIN_INSTALL=clone: the old ssh git clone).
set -uo pipefail
START=$(date +%s)
WORK=$(mktemp -d /tmp/tin-3min.XXXXXX)
export HOME="$WORK/home"; mkdir -p "$HOME"
cp ~/.ssh/known_hosts "$WORK/known_hosts" 2>/dev/null || true
export GIT_SSH_COMMAND="ssh -o UserKnownHostsFile=$WORK/known_hosts -o StrictHostKeyChecking=accept-new -i ${TIN_SSH_KEY:-$(ls ${SSH_HOME:-/Users/$USER}/.ssh/id_ed25519 2>/dev/null || echo /dev/null)}"
REPO=${TIN_REPO:-git@github.com:cagataycali/tin.git}
MODEL=${TIN_MODEL_HELLO:-bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0}
CURL=(curl -sS -m 60); [ "${DOH:-}" = 1 ] && CURL+=(--doh-url https://1.1.1.1/dns-query)
step() { echo "[$(( $(date +%s) - START ))s] $*"; }
fail() { step "FAIL: $*"; echo "{\"ok\":false,\"seconds\":$(( $(date +%s) - START )),\"failed\":\"$*\"}"; exit 1; }

if [ "${TIN_INSTALL:-curl}" = clone ]; then
  step "install: git clone $REPO"
  git clone -q --depth 1 "$REPO" "$WORK/tin" || fail "clone"
  TIN="$WORK/tin/bin/tin"
else
  step "install: curl -fsSL ${TIN_BASE:-https://tin.ad}/install.sh | bash"
  "${CURL[@]}" -fsSL "${TIN_BASE:-https://tin.ad}/install.sh" | bash || fail "install.sh"
  TIN="$HOME/.tin/bin/tin"
fi
"$TIN" version >/dev/null || fail "tin version"
step "tin $("$TIN" version)"

mkdir -p "$WORK/app" && cd "$WORK/app"
cat > hello.tin <<TIN
/// Says hello to whoever just deployed it.
agent Hello {
  model: "$MODEL"
  system: "Answer in one short, friendly sentence."
}

server App grants [net.listen, model] {
  agents: [Hello]
}
TIN
step "wrote hello.tin"

step "tin deploy hello.tin --yes"
OUT=$("$TIN" deploy hello.tin --yes 2>&1) || { echo "$OUT"; fail "tin deploy"; }
echo "$OUT" | sed 's/^/  | /'
URL=$(echo "$OUT" | sed -n 's/^live: \(https:[^ ]*\).*/\1/p' | head -1)
[ -n "$URL" ] || fail "no URL in tin deploy output"

step "curl -N $URL/agents/Hello (SSE)"
T0=$(python3 -c 'import time;print(time.time())')
BODY=$("${CURL[@]}" -N "$URL/agents/Hello" -H 'accept: text/event-stream' -H 'content-type: application/json' -d '{"prompt":"I just deployed you to tin.ad. Say hi."}' -w '\n__STATUS__%{http_code}__FIRST__%{time_starttransfer}__TOTAL__%{time_total}') || fail "curl"
echo "$BODY" | sed 's/^/  | /' | head -40
STATUS=$(echo "$BODY" | sed -n 's/.*__STATUS__\([0-9]*\)__.*/\1/p')
FIRST=$(echo "$BODY" | sed -n 's/.*__FIRST__\([0-9.]*\)__.*/\1/p')
TOTAL=$(echo "$BODY" | sed -n 's/.*__TOTAL__\([0-9.]*\)$/\1/p')
[ "$STATUS" = 200 ] || fail "agent endpoint returned $STATUS"
echo "$BODY" | grep -q '^event: text' || fail "no 'event: text' chunks (not streaming)"
echo "$BODY" | grep -q '^event: done' || fail "no 'event: done'"
SECS=$(( $(date +%s) - START ))
step "streamed: first byte ${FIRST}s, done ${TOTAL}s"
NAME=${URL#https://}; NAME=${NAME%%.*}
"$TIN" rm "$NAME" >/dev/null 2>&1 || true
rm -rf "$WORK"
[ "$SECS" -le 180 ] || fail "took ${SECS}s (> 180s)"
step "PASS in ${SECS}s"
echo "{\"ok\":true,\"seconds\":$SECS,\"url\":\"$URL\",\"firstByte\":$FIRST,\"answer\":$TOTAL}"
