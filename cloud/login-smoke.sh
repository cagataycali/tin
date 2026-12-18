#!/usr/bin/env bash
# Live check of tin.ad sign-in, after a person has run `tin login` once (the GitHub approval is the only human step).
#   TIN_HOME=<home with session.json> NAME=<a name reserved with cloud/pool.mjs --reserve> cloud/login-smoke.sh
# Checks: whoami; an owned deploy is kept (no expiry) under --name and answers; a second machine with only the session
# sees and manages it; an anonymous deployment does not open with the session; no auth / a forged session / another
# deployment's key get 401; rm; logout revokes the session on the server. Spends no model budget (one server route, no agent).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
TIN="$here/bin/tin"
: "${TIN_HOME:?set TIN_HOME to a directory holding session.json from tin login}"
NAME="${NAME:-hello-owner}"
API=https://api.tin.ad
CURL=(curl -s --doh-url https://1.1.1.1/dns-query)
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; exit 1; }
SESSION="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).session)" "$TIN_HOME/session.json")"
code() { "${CURL[@]}" -o /dev/null -w '%{http_code}' "$@"; }

"$TIN" whoami | tee "$work/who" ; grep -q '^@' "$work/who" || bad whoami; ok "whoami"
printf 'server Hello grants [net.listen] {\n  get "/" => "owned by a tin.ad account"\n}\n' > "$work/hello.tin"
TIN_HOME="$TIN_HOME" "$TIN" deploy "$work/hello.tin" --name "$NAME" | tee "$work/deploy"
grep -q "live: https://$NAME.tin.ad   kept, owned by @" "$work/deploy" || bad "deploy --name owned"; ok "deploy --name $NAME: kept, owned"
view="$("${CURL[@]}" -H "authorization: Bearer $SESSION" "$API/v1/deployments/$NAME")"
echo "$view" | grep -q '"expiresAt": null' || bad "expiresAt not null"; echo "$view" | grep -q '"owner": "gh:' || bad "owner"; ok "no expiry, owner gh:<id>"
for i in 1 2 3 4 5 6; do body="$("${CURL[@]}" "https://$NAME.tin.ad/" || true)"; echo "$body" | grep -q 'owned by a tin.ad account' && break; sleep 2; done
echo "$body" | grep -q 'owned by a tin.ad account' || bad "runtime answer: $body"; ok "https://$NAME.tin.ad/ answers"
# A second machine: only the session file, no deploy key.
desk="$work/desk"; mkdir -p "$desk"; cp "$TIN_HOME/session.json" "$desk/"
TIN_HOME="$desk" "$TIN" ls | tee "$work/ls"; grep -q "^$NAME  https://$NAME.tin.ad" "$work/ls" || bad "ls from desk"; ok "ls from a second machine (session only)"
TIN_HOME="$desk" "$TIN" logs "$NAME" >/dev/null || bad "logs from desk"; ok "logs from a second machine"
TIN_HOME="$desk" "$TIN" secrets ls --app "$NAME" >/dev/null || bad "secrets from desk"; ok "secrets ls from a second machine"
# Denials.
anon="$work/anon"; mkdir -p "$anon"
TIN_HOME="$anon" "$TIN" deploy "$work/hello.tin" >/dev/null
A="$(node -e "const s=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const [n,d]=Object.entries(s.deployments)[0];console.log(n+' '+d.key)" "$anon/cloud.json")"
ANAME="${A% *}"; AKEY="${A#* }"
[ "$(code -H "authorization: Bearer $SESSION" "$API/v1/deployments/$ANAME")" = 404 ] || bad "session opened an anonymous deployment"; ok "session does not open someone's anonymous deployment (404)"
[ "$(code "$API/v1/deployments/$NAME")" = 401 ] || bad "no auth"; ok "no auth → 401"
[ "$(code -H "authorization: Bearer $AKEY" "$API/v1/deployments/$NAME")" = 404 ] || bad "other key"; ok "another deployment's key → 404"
[ "$(code -X DELETE -H "authorization: Bearer tin_st_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" "$API/v1/deployments/$NAME")" = 401 ] || bad "forged session"; ok "forged session → 401"
TIN_HOME="$anon" "$TIN" rm "$ANAME" >/dev/null
# rm from the second machine, then logout revokes the session for every copy.
TIN_HOME="$desk" "$TIN" undeploy "$NAME" --yes | grep -q "removed $NAME" || bad "rm"; ok "rm from a second machine"
[ "$(code "https://$NAME.tin.ad/")" = 404 ] || bad "still served after rm"; ok "gone after rm"
TIN_HOME="$desk" "$TIN" logout >/dev/null
[ "$(code -H "authorization: Bearer $SESSION" "$API/v1/me")" = 401 ] || bad "session alive after logout"; ok "logout revoked the session server-side"
echo "PASS"
