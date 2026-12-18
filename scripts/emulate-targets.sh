#!/usr/bin/env bash
# Run the Cloud Run, Lambda and Azure builds of a Tin file under the platforms' own local runtimes (no cloud account):
#   Cloud Run  the container command, node node.js on $PORT (no container runtime needed; the Dockerfile CMD is that line)
#   Lambda     the real AWS Node runtime client (npm aws-lambda-ric) against tests/fixtures/lambda-runtime-api.mjs
#   Azure      Azure Functions Core Tools (npm azure-functions-core-tools@4) `func start`, the real Functions host
# Each POSTs {"prompt": ...} to /agents/<Agent> with accept: text/event-stream and prints the stream.
#   scripts/emulate-targets.sh app.tin Agent         (a real model needs its key in the environment)
# The file's server must list the agent in `agents: [...]`: a build gives no other agent an endpoint.
# Installs the two npm packages into ${TIN_EMU:-/tmp/tin-emulate} once (network); writes nothing in the repo.
set -euo pipefail
FILE=$(cd "$(dirname "$1")" && pwd)/$(basename "$1"); AGENT=$2
ROOT=$(cd "$(dirname "$0")/.." && pwd); EMU=${TIN_EMU:-/tmp/tin-emulate}; TIN="$ROOT/bin/tin"
mkdir -p "$EMU"; cd "$EMU"
[ -f package.json ] || npm init -y >/dev/null
[ -d node_modules/aws-lambda-ric ] || npm i -s aws-lambda-ric azure-functions-core-tools@4 @azure/functions
# aws-lambda-ric's native client does not build on macOS; the alternative (pure-JS) client is used instead
touch node_modules/aws-lambda-ric/rapid-client.node
printf '%s\n' "const M=require('node:module'),o=M._extensions['.node'];M._extensions['.node']=(m,f)=>f.endsWith('rapid-client.node')?(m.exports={}):o(m,f)" > stub-native.cjs
FUNC=node_modules/azure-functions-core-tools/bin/func
[ -x "$FUNC" ] || { node node_modules/azure-functions-core-tools/lib/install.js; (cd "$(dirname "$FUNC")" && unzip -oq ./*.zip && chmod +x func); }
BODY='{"prompt":"Say hi in one short sentence."}'
for t in cloudrun lambda azure; do rm -rf "out-$t"; "$TIN" build "$FILE" --target $t -o "out-$t" >/dev/null; done

echo "== Cloud Run (node node.js, PORT=29400)"
(cd out-cloudrun; PORT=29400 node node.js > ../cloudrun.log 2>&1 & echo $! > ../cloudrun.pid) </dev/null >/dev/null 2>&1; sleep 3
curl -sS -N localhost:29400/agents/$AGENT -H 'content-type: application/json' -H 'accept: text/event-stream' -d "$BODY" -w '\n[status %{http_code}, first byte %{time_starttransfer}s]\n'
kill "$(cat cloudrun.pid)" 2>/dev/null || true

echo "== Lambda (aws-lambda-ric $(node -p "require('./node_modules/aws-lambda-ric/package.json').version") via the local Runtime API)"
EV="[{\"rawPath\":\"/agents/$AGENT\",\"headers\":{\"host\":\"x.lambda-url.us-east-1.on.aws\",\"content-type\":\"application/json\",\"accept\":\"text/event-stream\"},\"body\":$(node -p "JSON.stringify(process.argv[1])" "$BODY"),\"requestContext\":{\"http\":{\"method\":\"POST\"}}}]"
RIE_PORT=29114 node "$ROOT/tests/fixtures/lambda-runtime-api.mjs" "$EV" > lambda.json 2>/dev/null </dev/null & RIE=$!; sleep 1
(cd out-lambda && AWS_LAMBDA_RUNTIME_API=127.0.0.1:29114 AWS_LAMBDA_NODEJS_USE_ALTERNATIVE_CLIENT_1=true LAMBDA_TASK_ROOT=$PWD _HANDLER=index.handler \
  AWS_LAMBDA_FUNCTION_NAME=tin AWS_LAMBDA_FUNCTION_VERSION='$LATEST' AWS_LAMBDA_FUNCTION_MEMORY_SIZE=512 AWS_LAMBDA_LOG_GROUP_NAME=/aws/lambda/tin AWS_LAMBDA_LOG_STREAM_NAME=local \
  node --require "$EMU/stub-native.cjs" "$EMU/node_modules/aws-lambda-ric/index.mjs" index.handler > ../lambda.log 2>&1 &) </dev/null >/dev/null 2>&1
wait $RIE || true; pkill -f "aws-lambda-ric/index.mjs index.handler" || true
node -e 'const [r]=JSON.parse(require("fs").readFileSync("lambda.json","utf8"));console.log(`[mode ${r.mode}, ${r.chunks} chunks, status ${r.prelude.statusCode}, ${r.prelude.headers["content-type"]}]`);console.log(r.body)'

echo "== Azure Functions (func start, Core Tools $("$FUNC" --version))"
cp -R node_modules out-azure/node_modules
echo '{"IsEncrypted":false,"Values":{"FUNCTIONS_WORKER_RUNTIME":"node","AzureWebJobsStorage":""}}' > out-azure/local.settings.json
(cd out-azure && "$EMU/$FUNC" start --port 29301 > ../azure.log 2>&1 &) </dev/null >/dev/null 2>&1
for _ in $(seq 1 45); do sleep 2; grep -q "Functions:" azure.log && break; done
curl -sS -N localhost:29301/agents/$AGENT -H 'content-type: application/json' -H 'accept: text/event-stream' -d "$BODY" -w '\n[status %{http_code}, first byte %{time_starttransfer}s]\n'
# the host and its Node worker both run from the Core Tools folder
pkill -f "$EMU/node_modules/azure-functions-core-tools" || true
