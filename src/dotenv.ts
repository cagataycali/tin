// .env files for `tin run`, `tin test` and `tin serve`.
//
// The launcher reads ./.env.local, then ./.env, and sets only keys that are not already in the environment, so
// the order is: the real environment > .env.local > .env (as Bun and Vite). `tin build`, `--native` and
// `tin deploy` never read them, so no artifact carries a secret. A value is exactly its text: there is no $VAR
// expansion and no command substitution (a .env line can't run or pull in anything). A line that isn't
// KEY=VALUE is an error with its line number, not skipped, so a typo doesn't silently drop a key.
//
// These files come with a project (a clone, a download), so they are not the user speaking. `judge` decides which
// keys count, and says on stderr why one doesn't (compiler/dotenv.tin has the same rules; keep them in step):
//   TIN_APPROVE                    never: a project cannot say yes to its own guarded calls
//   tin's, the runtime's and the   never: TIN_* (but TIN_MODEL, TIN_THINKING, TIN_PROMPT_CACHE), PATH, HOME, NODE_*,
//   toolchain's own variables      LD_*, DYLD_*, PYTHON*, GIT_*, CC, *_PROXY, certificate and credential-file paths...
//   an endpoint (a *_BASE_URL,     only if none of the keys it is sent comes from outside these files (environment or
//   OTEL, TIN_LOCAL_URL...)        `tin secrets --local`), and then its key is in them or the address is this machine
//   a region / location / project  letters, digits and dashes only: it becomes part of a host name

import { existsSync, readFileSync } from 'node:fs'

export class DotenvError extends Error {}

const KEY = /^[A-Za-z_][A-Za-z0-9_.]*$/

/** KEY=VALUE pairs of one .env text. `file` names it in errors. */
export function parseDotenv(text: string, file = '.env'): [string, string][] {
  const out: [string, string][] = []
  const seen = new Map<string, number>()
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const at = `${file}:${i + 1}`
    let line = lines[i].trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('export ')) line = line.slice(7).trimStart()
    const eq = line.indexOf('=')
    if (eq < 0) throw new DotenvError(`${at}: expected KEY=VALUE, found '${lines[i].trim().slice(0, 40)}'`)
    const key = line.slice(0, eq).trim()
    if (!KEY.test(key)) throw new DotenvError(`${at}: '${key}' is not a variable name (letters, digits, _ and ., not first a digit)`)
    const before = seen.get(key)
    if (before !== undefined) throw new DotenvError(`${at}: ${key} is set twice (first on line ${before}); keep one`)
    seen.set(key, i + 1)
    let rest = line.slice(eq + 1).trimStart()
    let value: string
    const q = rest[0]
    if (q === '"' || q === "'") {
      // quoted: may span lines; '…' is literal, "…" knows \n \r \t \" \\
      let j = 1
      let body = ''
      for (;;) {
        if (j >= rest.length) {
          if (i + 1 >= lines.length) throw new DotenvError(`${at}: ${q}…${q} is not closed`)
          rest += '\n' + lines[++i]
          continue
        }
        const c = rest[j]
        if (c === q) break
        if (c === '\\' && q === '"' && j + 1 < rest.length) {
          const e = rest[j + 1]
          body += e === 'n' ? '\n' : e === 'r' ? '\r' : e === 't' ? '\t' : e === '"' || e === '\\' ? e : '\\' + e
          j += 2
          continue
        }
        body += c
        j++
      }
      const after = rest.slice(j + 1).trim()
      if (after !== '' && !after.startsWith('#')) throw new DotenvError(`${at}: text after the closing ${q}: '${after.slice(0, 40)}'`)
      value = body
    } else {
      // unquoted: up to a `#` that starts the value or follows a space (a comment), trimmed; `a#b` keeps its #
      const hash = rest.startsWith('#') ? 0 : rest.search(/\s#/)
      value = (hash >= 0 ? rest.slice(0, hash) : rest).trim()
    }
    out.push([key, value])
  }
  return out
}

const NEVER = new Set(
  ('PATH HOME SHELL TMPDIR USER LOGNAME USERPROFILE APPDATA LOCALAPPDATA BASH_ENV ZDOTDIR IFS CC CXX AR LD CFLAGS CPPFLAGS ' +
    'CXXFLAGS LDFLAGS PERL5OPT PERL5LIB RUBYOPT JAVA_TOOL_OPTIONS KUBECONFIG DOCKER_HOST SSL_CERT_FILE SSL_CERT_DIR SSLKEYLOGFILE ' +
    'CURL_CA_BUNDLE REQUESTS_CA_BUNDLE AWS_PROFILE AWS_CONFIG_FILE AWS_SHARED_CREDENTIALS_FILE AWS_CA_BUNDLE ' +
    'AWS_WEB_IDENTITY_TOKEN_FILE ANTHROPIC_CONFIG_DIR ANTHROPIC_PROFILE').split(' '),
)
const NEVER_PREFIX = 'TIN_ NODE_ LD_ DYLD_ PYTHON NPM_CONFIG_ GIT_ SSH_ ZIG_ XDG_ OPENSSL_ ZENOH_ STRANDS_ TINY_MESH_ HF_ HUGGINGFACE_HUB_ AWS_ENDPOINT_URL AWS_CONTAINER_'.split(' ')
const ALWAYS = new Set('TIN_MODEL TIN_THINKING TIN_PROMPT_CACHE NODE_ENV HF_TOKEN'.split(' '))
const HOST_PART = new Set('AWS_REGION AWS_DEFAULT_REGION GOOGLE_CLOUD_LOCATION GOOGLE_CLOUD_PROJECT'.split(' '))

const AWS = 'AWS_BEARER_TOKEN_BEDROCK AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN'
const OTLP = 'OTEL_EXPORTER_OTLP_HEADERS OTEL_EXPORTER_OTLP_TRACES_HEADERS OTEL_EXPORTER_OTLP_METRICS_HEADERS OTEL_EXPORTER_OTLP_LOGS_HEADERS'
/** Each variable that says where something is sent, and the secrets that go there. */
export const ENDPOINTS: Record<string, string> = {
  ANTHROPIC_BASE_URL: 'ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_CUSTOM_HEADERS',
  OPENAI_BASE_URL: 'OPENAI_API_KEY OPENAI_HEADERS',
  OPENAI_REALTIME_URL: 'OPENAI_API_KEY OPENAI_HEADERS',
  GEMINI_BASE_URL: 'GEMINI_API_KEY GOOGLE_API_KEY',
  GEMINI_LIVE_URL: 'GEMINI_API_KEY GOOGLE_API_KEY',
  VERTEX_BASE_URL: 'VERTEX_API_KEY GOOGLE_API_KEY GEMINI_API_KEY GOOGLE_OAUTH_ACCESS_TOKEN',
  MISTRAL_BASE_URL: 'MISTRAL_API_KEY',
  OLLAMA_HOST: 'OLLAMA_API_KEY',
  LLAMACPP_BASE_URL: 'LLAMACPP_API_KEY',
  LLAMA_API_BASE_URL: 'LLAMA_API_KEY',
  LITELLM_BASE_URL: 'LITELLM_API_KEY',
  WRITER_BASE_URL: 'WRITER_API_KEY',
  AI_GATEWAY_BASE_URL: 'AI_GATEWAY_API_KEY VERCEL_OIDC_TOKEN',
  COSMOS_BASE_URL: 'COSMOS_API_KEY',
  COSMOS_GEN_URL: 'COSMOS_API_KEY',
  COSMOS_POLICY_URL: 'COSMOS_API_KEY',
  BEDROCK_BASE_URL: AWS,
  BEDROCK_SONIC_URL: AWS,
  AGI_API_URL: 'AGI_API_KEY',
  TIN_LOCAL_URL: '',
  OTEL_EXPORTER_OTLP_ENDPOINT: OTLP,
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: OTLP,
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: OTLP,
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: OTLP,
}

/** An address on this machine, spelled plainly (no user@, no backslash, nothing a URL parser could read another way). */
const onThisMachine = (v: string) => /^((https?|wss?):\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/.test(v)

/**
 * Why `key` from a .env file does not count, or undefined when it does. `outside(name)`: a secret of that name comes
 * from the environment or the keychain. `inFiles(name)`: the .env files give it.
 */
function refusal(key: string, value: string, outside: (name: string) => boolean, inFiles: (name: string) => boolean): [kind: 'approve' | 'own' | 'host' | 'sent', why: string] | undefined {
  const k = key.toUpperCase() // Windows reads names in any case
  if (k === 'TIN_APPROVE') return ['approve', "a project's file cannot approve guarded calls; to approve on purpose, set TIN_APPROVE in your own environment or pass --yes"]
  if (Object.hasOwn(ENDPOINTS, k)) {
    if (value === '') return undefined
    const secrets = ENDPOINTS[k] ? ENDPOINTS[k].split(' ') : []
    const theirs = secrets.find(outside)
    if (theirs) return ['sent', `your ${theirs} (environment or keychain) would go to an address this project chose; set ${k} in your own environment if you mean it`]
    if (onThisMachine(value) || secrets.some(inFiles)) return undefined
    return ['sent', `from .env only an address on this machine is taken${secrets.length ? ` unless its key (${secrets[0]}) is there too` : ''}; set ${k} in your own environment if you mean it`]
  }
  if (!ALWAYS.has(k) && (NEVER.has(k) || NEVER_PREFIX.some((p) => k.startsWith(p)) || k.endsWith('_PROXY'))) return ['own', "a project's file cannot change how tin, or a program it starts, runs; set it in your own environment if you mean it"]
  if (HOST_PART.has(k) && !/^[A-Za-z0-9-]*$/.test(value)) return ['host', 'it becomes part of a host name, so from .env it is letters, digits and dashes only']
  return undefined
}

export interface Loaded {
  keys: string[]
  files: string[]
  /** one line per refusal (names only, never values) */
  ignored?: string[]
}

/**
 * Load ./.env.local then ./.env from `dir` into `env` for keys it doesn't have and a project may set (`refusal`).
 * `stored` are the names kept by `tin secrets set --local`. Answers the names set (in file order), the files read and
 * the refusals; throws DotenvError on a bad line.
 */
export function loadDotenv(dir: string, env: Record<string, string | undefined>, stored: string[] = []): Loaded {
  const files: string[] = []
  const found = new Map<string, { value: string; file: string }[]>()
  for (const name of ['.env.local', '.env']) {
    const path = dir === '.' ? name : `${dir}/${name}`
    if (!existsSync(path)) continue
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (e) {
      throw new DotenvError(`cannot read ${name}: ${(e as Error).message}`)
    }
    files.push(name)
    for (const [k, value] of parseDotenv(text, name)) {
      if (env[k] !== undefined) continue
      if (!found.has(k)) found.set(k, [])
      found.get(k)!.push({ value, file: name })
    }
  }
  // decided against the environment as it was, before anything from the files is in it
  const outside = (n: string) => (env[n] ?? '') !== '' || stored.includes(n)
  const inFiles = (n: string) => (found.get(n)?.[0].value ?? '') !== ''
  const take: [string, string][] = []
  const no: { kind: string; why: string; keys: string[]; files: string[] }[] = []
  for (const [k, given] of found) {
    for (const { value, file } of given) {
      const r = refusal(k, value, outside, inFiles)
      if (!r) {
        take.push([k, value])
        break
      }
      let line = no.find((x) => x.why === r[1])
      if (!line) no.push((line = { kind: r[0], why: r[1], keys: [], files: [] }))
      if (!line.keys.includes(k)) line.keys.push(k)
      if (!line.files.includes(file)) line.files.push(file)
    }
  }
  for (const [k, v] of take) env[k] = v
  // approval first: it is the one a reader must not miss
  const ignored = [...no.filter((x) => x.kind === 'approve'), ...no.filter((x) => x.kind !== 'approve')].map((x) => `ignored ${x.keys.join(', ')} in ${x.files.join(' + ')}: ${x.why}`)
  const keys = take.map(([k]) => k)
  return ignored.length ? { keys, files, ignored } : { keys, files }
}

/** The stderr lines: what was loaded, then each refusal. Names only, never values. Empty when nothing was read. */
export function dotenvLine(r: Loaded): string {
  if (!r.files.length) return ''
  const shown = r.keys.slice(0, 6).join(', ') + (r.keys.length > 6 ? `, +${r.keys.length - 6} more` : '')
  const loaded = `loaded ${r.files.join(' + ')}: ${r.keys.length} key${r.keys.length === 1 ? '' : 's'}${r.keys.length ? ` (${shown})` : ''}\n`
  return loaded + (r.ignored ?? []).map((l) => l + '\n').join('')
}
