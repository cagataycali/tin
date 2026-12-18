#!/usr/bin/env bash
# The only way to deploy tin-cloud. Refuses unless this
# checkout is exactly origin/main with a clean tree, so whatever is live is always a commit everyone has.
#   cloud/deploy.sh           build the platform runtime from this tree, then wrangler deploy
set -euo pipefail
cd "$(dirname "$0")/.."
git fetch -q origin main
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "cloud/deploy.sh: commit or stash first (tin-cloud deploys only committed code)"; exit 1; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "cloud/deploy.sh: HEAD is not origin/main; rebase and push first (git rebase origin/main && git push origin HEAD:main)"; exit 1; }
node cloud/build.mjs
cd cloud && "${WRANGLER:-$HOME/.npm-global/bin/wrangler}" deploy --message "main $(git rev-parse --short HEAD)"
