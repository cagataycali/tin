#!/usr/bin/env bash
# Deploy the tin.ad site (site/ → Cloudflare Pages project tin-site, served at https://tin.ad/ by tin-cloud).
# Like cloud/deploy.sh: refuses unless this checkout is exactly origin/main with a clean tree.
set -euo pipefail
cd "$(dirname "$0")/.."
git fetch -q origin main
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "site:deploy: commit first (the live site is always a commit on main)"; exit 1; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "site:deploy: HEAD is not origin/main; rebase and push first"; exit 1; }
sh bootstrap.sh   # the compiler the page's snippets are checked with (build/tinc.wasm)
node site/build.mjs
"${WRANGLER:-$HOME/.npm-global/bin/wrangler}" pages deploy site/dist --project-name tin-site --branch main --commit-hash "$(git rev-parse HEAD)" --commit-message "main $(git rev-parse --short HEAD)"
