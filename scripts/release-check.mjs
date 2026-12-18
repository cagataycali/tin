#!/usr/bin/env node
// The installed CLI and the docs must come from the same commit (the docs once documented fromJson
// 82 commits before `curl -fsSL https://tin.ad/install.sh | bash` could install it).
//   node scripts/release-check.mjs            compare https://tin.ad/cli/latest.txt with https://tin.ad/docs/'s "built from" footer
//   node scripts/release-check.mjs <commit>   also require both to be that commit
// Exit 0 when they match, 1 (and say which is behind) when they don't. It also fails when latest.txt lacks a line every
// release needs (cloud/release-manifest.mjs: tinc for darwin-arm64, linux-arm64 and linux-x64, each with its sha256).
import { manifestProblems } from '../cloud/release-manifest.mjs'
const site = process.env.TIN_SITE ?? 'https://tin.ad'
const bust = `?v=${Date.now()}`
const text = async (u) => {
  const r = await fetch(u + bust, { headers: { 'cache-control': 'no-cache' } })
  if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`)
  return r.text()
}
const manifest = await text(`${site}/cli/latest.txt`)
const cli = /^commit=([0-9a-f]{7,40})$/m.exec(manifest)?.[1]
const version = /^version=(\S+)$/m.exec(manifest)?.[1]
const page = await text(`${site}/docs/`)
const docs = /built from <code>([0-9a-f]{7,40})<\/code>/.exec(page)?.[1]
if (!cli || !docs) {
  console.error(`release-check: could not read ${!cli ? 'the CLI commit from /cli/latest.txt' : 'the "built from" commit in the footer of /docs/'}`)
  process.exit(1)
}
const problems = manifestProblems(manifest)
if (problems.length) {
  console.error(`release-check: ${site}/cli/latest.txt (${version}) is incomplete: ${problems.join('; ')}; republish (node cloud/publish-cli.mjs)`)
  process.exit(1)
}
const same = (a, b) => a.startsWith(b) || b.startsWith(a)
const want = process.argv[2]
const ok = same(cli, docs) && (!want || (same(cli, want) && same(docs, want)))
console.log(`${ok ? 'release-check: ok' : 'release-check: MISMATCH'}: CLI ${version} (commit ${cli.slice(0, 7)}), docs built from ${docs.slice(0, 7)}${want ? `, wanted ${want.slice(0, 7)}` : ''}`)
if (!ok) {
  console.error(same(cli, docs) ? `both are ${cli.slice(0, 7)}, not ${want.slice(0, 7)}` : 'the docs describe a different tin than the installer gives: publish the CLI from the docs\' commit (node cloud/publish-cli.mjs), or deploy the docs from the CLI\'s (npm run docs:deploy)')
  process.exit(1)
}
