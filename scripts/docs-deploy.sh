#!/usr/bin/env bash
# The only way to publish the docs (https://tin.ad/docs/ = Cloudflare Pages project tin-docs, proxied by tin-cloud).
# Like cloud/deploy.sh it refuses unless this checkout is exactly origin/main with a clean tree, so what is live is a commit
# everyone has. Builds with the full docs gate (docs:build), then uploads a folder whose docs/ subdir holds dist.
#   npm run docs:deploy            build + deploy
#   DOCS_DEPLOY_SKIP_BUILD=1 ...   deploy the existing docs/dist (only if it was built from this HEAD)
# It first publishes the CLI from the same commit (cloud/publish-cli.mjs) unless https://tin.ad/cli/latest.txt already is it
# (DOCS_DEPLOY_NO_PUBLISH=1 refuses instead), and ends with scripts/release-check.mjs: CLI commit == docs commit.
set -euo pipefail
cd "$(dirname "$0")/.."
git fetch -q origin main
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "docs:deploy: commit or stash first (the docs deploy only committed code)"; exit 1; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "docs:deploy: HEAD is not origin/main; rebase and push first (git rebase origin/main && git push origin HEAD:main)"; exit 1; }
head=$(git rev-parse --short HEAD)
# the docs describe the tin the installer gives: publish the CLI from this commit first unless it already is
cli=$(curl -fsS "https://tin.ad/cli/latest.txt?v=$head-$$" | sed -n 's/^commit=//p')
if [ "$cli" != "$(git rev-parse HEAD)" ]; then
  [ -z "${DOCS_DEPLOY_NO_PUBLISH:-}" ] || { echo "docs:deploy: the published CLI is ${cli:0:7}, not $head (DOCS_DEPLOY_NO_PUBLISH is set); run node cloud/publish-cli.mjs first"; exit 1; }
  echo "docs:deploy: the published CLI is ${cli:0:7}; publishing $head first (node cloud/publish-cli.mjs)"
  # --commit: this HEAD, not whatever origin/main is by the time it fetches (another lane may push mid-deploy)
  node cloud/publish-cli.mjs --commit "$(git rev-parse HEAD)"
fi
if [ -z "${DOCS_DEPLOY_SKIP_BUILD:-}" ]; then
  DOCS_SITE=https://tin.ad DOCS_BASE=/docs/ npm run docs:build
  # the pages stamp "Built from" with HEAD at build time: a commit in this checkout mid-build would ship docs of another commit
  [ "$(git rev-parse --short HEAD)" = "$head" ] || { echo "docs:deploy: HEAD moved from $head to $(git rev-parse --short HEAD) during the build (another lane in this checkout?); nothing was deployed, rerun"; exit 1; }
  echo "$head" > docs/dist/.built-from
fi
[ "$(cat docs/dist/.built-from 2>/dev/null)" = "$head" ] || { echo "docs:deploy: docs/dist was not built from $head; run without DOCS_DEPLOY_SKIP_BUILD"; exit 1; }
out=$(mktemp -d)
mkdir "$out/site" && cp -R docs/dist "$out/site/docs"
rm -f "$out/site/docs/.built-from"
# no-transform: keeps the zone from injecting its analytics beacon into pages that run no code; same as site/build.mjs
printf '/docs/*\n  Cache-Control: public, max-age=0, must-revalidate, no-transform\n' > "$out/site/_headers"
sha=$(git rev-parse HEAD); wr="${WRANGLER:-$HOME/.npm-global/bin/wrangler}"
# run wrangler outside the repo: it writes a .wrangler/ cache into its working directory
(cd "$out" && "$wr" pages deploy site --project-name tin-docs --branch main --commit-hash "$sha" --commit-message "main $head" --commit-dirty=false)
rm -rf "$out"
for i in 1 2 3 4 5 6; do
  live=$(curl -s "https://tin.ad/docs/?v=$head-$i" || true)
  case "$live" in *"$head"*) break ;; esac; sleep 5
done
case "$live" in *"$head"*) ;; *) echo "docs:deploy: https://tin.ad/docs/ does not show $head yet"; exit 1 ;; esac
curl -sI https://tin.ad/docs/ | grep -qi 'cache-control:.*no-transform' || { echo "docs:deploy: https://tin.ad/docs/ lacks Cache-Control no-transform"; exit 1; }
node scripts/release-check.mjs "$(git rev-parse HEAD)"
echo "docs:deploy: main $head → https://tin.ad/docs/ (live, no-transform)"
