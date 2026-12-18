// tin.ad deployment names: `<adj>-<noun>-<4>` for anonymous deploys, checked custom names for
// logged-in ones. Shared by the CLI (`tin deploy --name`) and the control plane (api.tin.ad), so a
// name the CLI accepts is a name the server accepts.
//
// Rules for a custom name (a DNS label under tin.ad):
//   3–40 chars of [a-z0-9-], starts with a letter, no leading/trailing '-', no '--' (blocks xn-- punycode),
//   not reserved (platform hostnames), not a look-alike of a brand people log in to (phishing), and not
//   the generated shape `<word>-<word>-<4>` (those belong to anonymous deploys, so nobody can pre-claim one).

export const ADJECTIVES = [
  'amber', 'brave', 'brisk', 'calm', 'clever', 'cosy', 'crisp', 'curly', 'dapper', 'eager', 'early', 'fancy',
  'fluffy', 'fond', 'gentle', 'glad', 'golden', 'happy', 'hazel', 'honest', 'humble', 'jolly', 'keen', 'kind',
  'lively', 'lucky', 'mellow', 'merry', 'mighty', 'misty', 'nimble', 'noble', 'olive', 'patient', 'plucky', 'polite',
  'proud', 'quick', 'quiet', 'rapid', 'rosy', 'rusty', 'shiny', 'silver', 'sleepy', 'snappy', 'sober', 'solid',
  'spry', 'steady', 'sunny', 'swift', 'tidy', 'tiny', 'trusty', 'vivid', 'warm', 'wavy', 'witty', 'woolly',
  'young', 'zesty', 'zippy', 'velvet',
] as const

export const NOUNS = [
  'acorn', 'otter', 'badger', 'beacon', 'birch', 'bison', 'canyon', 'cedar', 'comet', 'coral', 'crane', 'dune',
  'ember', 'falcon', 'fern', 'finch', 'fjord', 'gecko', 'glacier', 'harbor', 'heron', 'island', 'kettle', 'koala',
  'lagoon', 'lantern', 'lemur', 'lynx', 'maple', 'meadow', 'meteor', 'moose', 'nebula', 'oak', 'orchid', 'owl',
  'panda', 'pebble', 'pepper', 'pine', 'planet', 'puffin', 'quail', 'quartz', 'raven', 'reef', 'river', 'robin',
  'sparrow', 'spruce', 'squid', 'summit', 'teapot', 'thistle', 'tiger', 'tulip', 'valley', 'walrus', 'willow', 'wombat',
  'yak', 'zebra', 'kiwi', 'marten',
] as const

// Lowercase, no 0/1/l/o so a name read aloud or off a screen is typed back right.
const TAIL = 'abcdefghijkmnpqrstuvwxyz23456789'

/** A random `<adj>-<noun>-<4>` name. `rand` returns uniform bytes (crypto.getRandomValues by default). */
export function randomName(rand: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  const b = rand(6)
  const tail = Array.from(b.subarray(2, 6), (x) => TAIL[x % TAIL.length]).join('')
  return `${ADJECTIVES[b[0] % ADJECTIVES.length]}-${NOUNS[b[1] % NOUNS.length]}-${tail}`
}

/** True for the anonymous shape: two known words and a 4-char tail. */
export function isGeneratedName(name: string): boolean {
  const m = /^([a-z]+)-([a-z]+)-([a-z0-9]{4})$/.exec(name)
  return !!m && (ADJECTIVES as readonly string[]).includes(m[1]) && (NOUNS as readonly string[]).includes(m[2])
}

/** Hostnames the platform keeps for itself. Exact match. */
export const RESERVED = new Set([
  'www', 'api', 'admin', 'administrator', 'root', 'login', 'logout', 'signin', 'signup', 'register', 'auth', 'oauth',
  'sso', 'account', 'accounts', 'app', 'apps', 'dashboard', 'console', 'docs', 'doc', 'help', 'support', 'status',
  'blog', 'news', 'mail', 'email', 'smtp', 'imap', 'pop', 'mx', 'ns', 'ns1', 'ns2', 'dns', 'cdn', 'static', 'assets',
  'img', 'images', 'media', 'files', 'download', 'downloads', 'git', 'ftp', 'ssh', 'vpn', 'proxy', 'gateway',
  'billing', 'pay', 'payment', 'payments', 'checkout', 'wallet', 'security', 'abuse', 'postmaster', 'hostmaster',
  'webmaster', 'noc', 'legal', 'terms', 'privacy', 'tos', 'about', 'pricing', 'dev', 'staging', 'test', 'demo',
  'internal', 'local', 'localhost', 'tin', 'tinad', 'tin-ad', 'official', 'team', 'staff', 'mcp', 'agents', 'agent',
  'registry', 'well-known', 'playground', 'learn', 'play', 'install', 'cli', 'update', 'verify', 'verification',
])

/** Brands people type passwords into. A name *containing* one is refused (paypal-login, secure-apple-id). */
export const BRANDS = [
  'paypal', 'apple', 'icloud', 'google', 'gmail', 'microsoft', 'outlook', 'office365', 'github', 'gitlab', 'amazon',
  'facebook', 'meta', 'instagram', 'whatsapp', 'telegram', 'netflix', 'stripe', 'coinbase', 'binance', 'metamask',
  'ledger', 'trezor', 'opensea', 'chase', 'wellsfargo', 'bankofamerica', 'citibank', 'hsbc', 'revolut', 'wise',
  'venmo', 'cashapp', 'dropbox', 'docusign', 'linkedin', 'twitter', 'openai', 'anthropic', 'cloudflare', 'vercel',
  'discord', 'slack', 'zoom', 'adobe', 'steam', 'roblox', 'epicgames', 'irs', 'gov',
]

/** Words that only show up in phishing or impersonation names, refused anywhere in the name. */
const PHISH_WORDS = ['login', 'signin', 'verify', 'password', 'wallet-connect', 'walletconnect', 'secure', 'support', 'recovery', 'unlock', 'airdrop', 'seed-phrase']

export type NameCheck = { ok: true } | { ok: false; reason: string; fix: string }

/** Check a custom name (`tin deploy --name x`). Generated names never need this. */
export function checkName(raw: string): NameCheck {
  const name = raw.trim().toLowerCase()
  const bad = (reason: string, fix: string): NameCheck => ({ ok: false, reason, fix })
  if (name !== raw) return bad(`'${raw}' has capitals or spaces`, `use '${name.replace(/[^a-z0-9-]/g, '-')}'`)
  if (name.length < 3 || name.length > 40) return bad(`'${name}' is ${name.length} characters`, 'use 3 to 40 characters')
  if (!/^[a-z][a-z0-9-]*[a-z0-9]$/.test(name)) return bad(`'${name}' must be a-z, 0-9 and '-', start with a letter and not end with '-'`, 'for example: my-agent')
  if (name.includes('--')) return bad(`'${name}' has '--'`, "use one '-' (double dashes are kept for punycode)")
  if (RESERVED.has(name)) return bad(`'${name}' is reserved for tin.ad itself`, 'pick another name')
  if (isGeneratedName(name)) return bad(`'${name}' looks like a generated name`, 'generated names are only handed out by `tin deploy` without --name')
  const flat = name.replace(/-/g, '')
  for (const b of BRANDS) {
    if (name.split('-').includes(b) || (b.length >= 5 && flat.includes(b))) return bad(`'${name}' contains the brand '${b}'`, 'names that look like another company are refused (phishing); pick your own name')
  }
  for (const w of PHISH_WORDS) if (name.includes(w)) return bad(`'${name}' contains '${w}'`, 'words used for phishing pages are refused; pick another name')
  return { ok: true }
}
