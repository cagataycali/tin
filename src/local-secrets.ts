// `tin secrets set|unset|ls --local`: keys in this machine's keychain instead of a .env file.
//
// macOS: the login Keychain through /usr/bin/security (service "tin", account = the name). The value goes in on
// security's stdin (`security -i`), never in argv, so it is not in ps or shell history. Linux: libsecret through
// secret-tool, which reads the value from stdin. Names (never values) are kept in $TIN_HOME/local-secrets.json,
// so `ls` and lookups need no keychain scan and a name that was never stored costs no process spawn.
//
// Lookups are for model provider keys only (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...), after the environment and
// .env: a program's own env("X") still sees only the environment, so tin caps' env names stay the whole story.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const SERVICE = 'tin'
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface Keychain {
  /** which store, for messages: "the macOS Keychain" */
  where: string
  set(name: string, value: string): string | undefined
  get(name: string): string | undefined
  remove(name: string): string | undefined
}

const run = (cmd: string, args: string[], input?: string) => spawnSync(cmd, args, { input: input ?? '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 })
const failed = (r: ReturnType<typeof run>, what: string) => (r.error ? `${what}: ${(r.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not installed' : r.error.message}` : r.status !== 0 ? `${what}: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}` : undefined)

/** security -i reads commands from stdin; a value is one double-quoted word there */
const quote = (s: string) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

const macos: Keychain = {
  where: 'the macOS Keychain',
  set: (name, value) => {
    if (/[\r\n]/.test(value)) return 'a keychain value is one line'
    return failed(run('security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${name} -l ${quote(`tin: ${name}`)} -w ${quote(value)}\n`), 'security')
  },
  get: (name) => {
    const r = run('security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w'])
    return r.status === 0 ? r.stdout.replace(/\n$/, '') : undefined
  },
  remove: (name) => {
    const r = run('security', ['delete-generic-password', '-s', SERVICE, '-a', name])
    return r.status === 44 ? undefined : failed(r, 'security') // 44: not there, which is what unset wants
  },
}

const libsecret: Keychain = {
  where: 'the Secret Service (libsecret)',
  set: (name, value) => failed(run('secret-tool', ['store', '--label', `tin: ${name}`, 'service', SERVICE, 'account', name], value), 'secret-tool'),
  get: (name) => {
    const r = run('secret-tool', ['lookup', 'service', SERVICE, 'account', name])
    return r.status === 0 && r.stdout !== '' ? r.stdout.replace(/\n$/, '') : undefined
  },
  remove: (name) => {
    const r = run('secret-tool', ['clear', 'service', SERVICE, 'account', name])
    return r.status === 0 || r.status === 1 ? undefined : failed(r, 'secret-tool')
  },
}

export function keychain(platform = process.platform): Keychain | undefined {
  return platform === 'darwin' ? macos : platform === 'linux' ? libsecret : undefined
}

const indexPath = (home: string) => join(home, 'local-secrets.json')

export function localNames(home: string): string[] {
  try {
    const j = JSON.parse(readFileSync(indexPath(home), 'utf8'))
    return Array.isArray(j.names) ? j.names.filter((n: unknown) => typeof n === 'string') : []
  } catch {
    return []
  }
}

function saveNames(home: string, names: string[]) {
  mkdirSync(dirname(indexPath(home)), { recursive: true })
  writeFileSync(indexPath(home), JSON.stringify({ note: 'names of tin secrets in this machine\u2019s keychain (values are only in the keychain)', names: [...new Set(names)].sort() }, null, 2) + '\n', { mode: 0o600 })
}

export interface LocalIO {
  log: (s: string) => void
  err: (s: string) => void
  askSecret: (name: string, why: string) => Promise<string | undefined>
  home: string
}

/** tin secrets ls|set NAME|unset NAME --local */
export async function localSecrets(args: string[], io: LocalIO, readStdin?: () => Promise<string>, kc = keychain()): Promise<number> {
  const words = args.filter((a) => !a.startsWith('--'))
  const [sub, name] = words
  if (args.includes('--app')) { io.err('tin secrets: --local is this machine\u2019s keychain, --app a tin.ad deployment; pick one'); return 2 }
  if (!kc) { io.err(`tin secrets --local: no keychain on ${process.platform} (macOS Keychain and Linux libsecret are supported); use a .env file`); return 1 }
  if (!sub || sub === 'ls') {
    const names = localNames(io.home)
    io.log(names.length ? names.join('\n') : `(no local secrets; tin secrets set NAME --local stores one in ${kc.where})`)
    return 0
  }
  if (sub !== 'set' && sub !== 'unset') { io.err(`tin secrets: unknown '${sub}' (ls, set, unset)`); return 2 }
  if (!name) { io.err(`tin secrets ${sub}: which name? tin secrets ${sub} NAME --local`); return 2 }
  if (!NAME.test(name)) { io.err(`tin secrets ${sub}: '${name}' is not a variable name`); return 2 }
  if (sub === 'set' && words[2]) { io.err('tin secrets set: the value is asked for (or read from stdin), never given as an argument: it would land in shell history and ps'); return 2 }
  if (sub === 'unset') {
    const e = kc.remove(name)
    if (e) { io.err(`tin secrets unset: ${e}`); return 1 }
    saveNames(io.home, localNames(io.home).filter((n) => n !== name))
    io.log(`removed ${name} from ${kc.where}`)
    return 0
  }
  const v = (await io.askSecret(name, `for ${kc.where}`)) ?? (readStdin ? (await readStdin()).replace(/\r?\n$/, '') : undefined)
  if (!v) { io.err('tin secrets set: no value (type it at the prompt, or pipe it: printf %s "$KEY" | tin secrets set NAME --local)'); return 2 }
  const e = kc.set(name, v)
  if (e) { io.err(`tin secrets set: ${e}`); return 1 }
  saveNames(io.home, [...localNames(io.home), name])
  io.log(`stored ${name} in ${kc.where}; tin run, test and serve use it when the environment and .env don't set it`)
  return 0
}

/**
 * An env lookup for model providers: the environment (with .env already in it), then a key stored with
 * `tin secrets set NAME --local`. Only names in the index reach the keychain, each at most once per process.
 */
export function withLocalSecrets(env: (name: string) => string | undefined, home: string, kc = keychain()): (name: string) => string | undefined {
  if (!kc || !existsSync(indexPath(home))) return env
  const names = new Set(localNames(home))
  const cache = new Map<string, string | undefined>()
  return (name) => {
    const v = env(name)
    if (v !== undefined && v !== '') return v
    if (!names.has(name)) return v
    if (!cache.has(name)) cache.set(name, kc.get(name))
    return cache.get(name) ?? v
  }
}
