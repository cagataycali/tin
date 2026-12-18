#!/usr/bin/env node
// Operator script: keep a pool of ready tin.ad names while the zone has no proxied *.tin.ad DNS record.
// Each name gets a Workers Custom Domain on tin-cloud (Cloudflare creates its DNS record and certificate),
// then goes into D1 name_pool, where `POST /v1/deployments` takes it. Runs on the operator's machine with the
// wrangler login; the deployed Worker holds no Cloudflare credential.
//   node cloud/pool.mjs --add 20      attach 20 new names
//   node cloud/pool.mjs --reserve shop  attach shop.tin.ad, kept for `tin deploy --name shop` (signed-in owners only)
//   node cloud/pool.mjs --status      free / taken counts
// --add and --reserve need CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_ZONE_ID (the tin.ad zone) in the environment.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomName, checkName } from '../src/cloud-names.ts'

const here = dirname(fileURLToPath(import.meta.url))
const wrangler = process.env.WRANGLER ?? join(homedir(), '.npm-global/bin/wrangler')

function token() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN
  // wrangler's OAuth login: macOS, then the XDG path Linux (and WRANGLER_HOME) use
  const homes = [process.env.WRANGLER_HOME, join(homedir(), 'Library/Preferences/.wrangler'), join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), '.wrangler'), join(homedir(), '.wrangler')].filter(Boolean)
  for (const h of homes) {
    try {
      const t = /oauth_token = "([^"]+)"/.exec(readFileSync(join(h, 'config/default.toml'), 'utf8'))?.[1]
      if (t) return t
    } catch {}
  }
  throw new Error('no Cloudflare token: set CLOUDFLARE_API_TOKEN, or run `wrangler login`')
}
function d1(sql) {
  const out = execFileSync(wrangler, ['d1', 'execute', 'tin-cloud', '--remote', '--json', '--command', sql], { cwd: here, encoding: 'utf8' })
  return JSON.parse(out)[0].results
}

const args = process.argv.slice(2)
if (args[0] === '--status') {
  console.log(d1('SELECT COUNT(*) AS total, SUM(taken_at IS NULL) AS free FROM name_pool')[0])
} else if (args[0] === '--add' || args[0] === '--reserve') {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_ZONE_ID: zone } = process.env
  if (!account || !zone) { console.error('set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_ZONE_ID (the tin.ad zone)'); process.exit(2) }
  execFileSync(wrangler, ['whoami'], { stdio: 'ignore' }) // refreshes the OAuth token if it expired
  const reserve = args[0] === '--reserve'
  if (reserve) {
    const c = checkName(args[1] ?? '')
    if (!c.ok) { console.error(`${args[1]}: ${c.reason}`); process.exit(2) }
  }
  const n = reserve ? 1 : Math.min(Number(args[1] ?? 10), 50)
  const added = []
  for (let i = 0; i < n; i++) {
    const name = reserve ? args[1] : randomName()
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/domains`, {
      method: 'PUT', headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ hostname: `${name}.tin.ad`, service: 'tin-cloud', zone_id: zone, environment: 'production' }),
    }).then((x) => x.json())
    if (!r.success) { console.error(name, JSON.stringify(r.errors)); continue }
    added.push(name)
  }
  // Hand out a name only once it answers over HTTPS (DNS record + certificate are live), checked via DoH so a
  // negative answer cached by this machine's resolver does not matter.
  const ready = (name) => {
    try {
      const out = execFileSync('curl', ['-s', '-m', '10', '--doh-url', 'https://1.1.1.1/dns-query', `https://${name}.tin.ad/`], { encoding: 'utf8' })
      return out.includes('nothing is deployed')
    } catch { return false }
  }
  const t0 = Date.now()
  let waiting = [...added]
  while (waiting.length && Date.now() - t0 < 180_000) {
    waiting = waiting.filter((n) => !ready(n))
    if (waiting.length) await new Promise((r) => setTimeout(r, 5000))
  }
  if (waiting.length) console.error(`not ready after 180 s, left out: ${waiting.join(' ')}`)
  added.splice(0, added.length, ...added.filter((n) => !waiting.includes(n)))
  // Names are checked by checkName/randomName ([a-z0-9-] only), so they are safe inside the SQL string.
  if (added.length) d1(`INSERT OR IGNORE INTO name_pool (name, added_at, reserved) VALUES ${added.map((x) => `('${x}', ${Date.now()}, ${reserve ? 1 : 0})`).join(', ')}`)
  console.log(`added ${added.length}: ${added.join(' ')}`)
} else {
  console.log('usage: node cloud/pool.mjs --add N | --reserve NAME | --status')
}
