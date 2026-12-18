// `tin deploy --target <platform>`: build, put the program's secrets in the platform's secret store,
// upload with the platform's own CLI. Node only.
//
// Decisions:
// - Secret values never touch disk. They come from the environment (said out loud: "using X from your
//   environment") or a hidden prompt, and go to the platform CLI on stdin (`wrangler secret bulk`,
//   `vercel env add`). Never as a command-line argument (visible in `ps`), never in dist/.
// - The platform CLI does the upload: wrangler, vercel, gcloud, az, sam. Tin does not reimplement
//   their auth. A missing or logged-out CLI is a clear error naming the login command.
// - Targets without a verified live deploy from this repo print exactly what to run instead of
//   pretending (TARGETS[t].live).

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { TARGETS } from './deploy.ts'
import { resourceName } from './deploy-adapters.ts'
import type { Manifest, Target } from './deploy.ts'

export interface DeployIO {
  log: (s: string) => void
  env: (name: string) => string | undefined
  /** Ask yes/no; undefined when there is no terminal to ask on. */
  confirm: (question: string) => Promise<boolean | undefined>
  /** --yes: the person agreed up front (CI). --allow-access-keys: long-lived AWS access keys may be uploaded. */
  yes?: boolean
  allowAccessKeys?: boolean
  /** Ask for a secret without echoing it; undefined when there is no terminal. */
  askSecret: (name: string, why: string) => Promise<string | undefined>
  /** Run a command; stdin is passed as data, never as an argument. */
  run: (cmd: string, args: string[], o: { cwd: string; stdin?: string; quiet?: boolean }) => { status: number; stdout: string; stderr: string }
}

export function findCli(name: string, env: (n: string) => string | undefined = (n) => process.env[n]): string | undefined {
  const override = env(`TIN_${name.toUpperCase()}`)
  if (override) return override
  for (const dir of [...(env('PATH') ?? '').split(':'), join(homedir(), '.npm-global/bin'), join(homedir(), '.local/bin')]) {
    if (dir && existsSync(join(dir, name))) return join(dir, name)
  }
  return undefined
}

/** Long-lived cloud credentials: usually a developer's own (often admin) keys, never a deploy secret by accident. */
export const ACCESS_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']

/** Values for every required secret: environment first, then a hidden prompt. Missing ones are listed.
 *  Long-lived access keys from the environment are skipped unless allowAccessKeys. */
export async function collectSecrets(m: Manifest, io: DeployIO): Promise<{ values: Record<string, string>; missing: string[]; skipped: string[] }> {
  const values: Record<string, string> = {}
  const missing: string[] = []
  const skipped: string[] = []
  for (const s of m.secrets) {
    const alternatives = [[s.name], ...(s.or ?? [])]
    const usable = (set: string[]) => io.allowAccessKeys || !set.some((n) => ACCESS_KEYS.includes(n))
    for (const set of alternatives) if (!usable(set) && set.every((n) => io.env(n))) skipped.push(...set)
    const found = alternatives.find((set) => usable(set) && set.every((n) => io.env(n)))
    if (found) {
      for (const n of found) values[n] = io.env(n)!
      io.log(`  secret ${found.join(' + ')}: found in your environment`)
      continue
    }
    if (!s.required) continue
    const v = await io.askSecret(s.name, `${s.for} key`)
    if (v) values[s.name] = v
    else missing.push(s.name)
  }
  return { values, missing, skipped }
}

export interface DeployResult {
  ok: boolean
  url?: string
  message?: string
}

export async function deploy(dir: string, m: Manifest, target: Target, io: DeployIO): Promise<DeployResult> {
  if (target === 'pages') return deployPages(dir)
  const { values, missing, skipped } = await collectSecrets(m, io)
  const why = skipped.length ? ` (${skipped.join(' + ')} ${skipped.length === 1 ? 'is' : 'are'} in your environment but not used: long-lived access keys are usually your own account's keys. Use a scoped key such as a Bedrock API key, or pass --allow-access-keys if these keys were made for this deployment)` : ''
  if (missing.length) return { ok: false, message: `missing secret${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}${why}. Set ${missing.length === 1 ? 'it' : 'them'} in your environment (export ${missing[0]}=...) or run tin deploy in a terminal to be asked.` }
  const names = Object.keys(values)
  if (names.length && !io.yes) {
    const ok = await io.confirm(`upload ${names.join(', ')} to ${TARGETS[target].label} (${TARGETS[target].secrets.replace(/ \(.*$/, '')})?`)
    if (ok === undefined) return { ok: false, message: `about to upload ${names.join(', ')} to ${TARGETS[target].label}, and there is no terminal to ask: pass --yes to agree` }
    if (!ok) return { ok: false, message: 'stopped: nothing was uploaded' }
  }
  if (target === 'cloudflare') return deployCloudflare(dir, values, io)
  if (target === 'vercel') return deployVercel(dir, m, values, io)
  return { ok: false, message: `tin deploy --target ${target} is not wired to ${TARGETS[target].label} yet: the build in ${dir} is ready; follow ${join(dir, 'DEPLOY.md')}` }
}

function deployCloudflare(dir: string, secrets: Record<string, string>, io: DeployIO): DeployResult {
  const wrangler = findCli('wrangler', io.env)
  const cmd = wrangler ?? 'npx'
  const pre = wrangler ? [] : ['--yes', 'wrangler']
  const who = io.run(cmd, [...pre, 'whoami'], { cwd: dir, quiet: true })
  if (who.status !== 0 || /not authenticated/i.test(who.stdout + who.stderr)) return { ok: false, message: 'wrangler is not logged in: run `npx wrangler login` once, then tin deploy again' }
  io.log(`  uploading with ${wrangler ? 'wrangler' : 'npx wrangler'}`)
  const up = io.run(cmd, [...pre, 'deploy'], { cwd: dir })
  if (up.status !== 0) return { ok: false, message: `wrangler deploy failed:\n${(up.stderr || up.stdout).trim()}` }
  const url = (up.stdout.match(/https:\/\/\S+\.workers\.dev/) ?? [])[0]
  if (Object.keys(secrets).length) {
    // JSON on stdin: values are never in argv or on disk
    const s = io.run(cmd, [...pre, 'secret', 'bulk'], { cwd: dir, stdin: JSON.stringify(secrets), quiet: true })
    if (s.status !== 0) return { ok: false, url, message: `uploaded, but setting secrets failed:\n${(s.stderr || s.stdout).trim()}` }
    io.log(`  secrets set in Cloudflare: ${Object.keys(secrets).join(', ')}`)
  }
  return { ok: true, url }
}

function deployVercel(dir: string, m: Manifest, secrets: Record<string, string>, io: DeployIO): DeployResult {
  const vercel = findCli('vercel', io.env)
  if (!vercel) return { ok: false, message: 'the vercel CLI is not installed: npm i -g vercel, then vercel login' }
  const who = io.run(vercel, ['whoami'], { cwd: dir, quiet: true })
  if (who.status !== 0) return { ok: false, message: 'vercel is not logged in: run `vercel login` once, then tin deploy again' }
  // a person with several Vercel teams picks one: VERCEL_SCOPE=<team slug> (the CLI never guesses without a terminal)
  const scope = io.env('VERCEL_SCOPE')
  const sc = scope ? ['--scope', scope] : []
  const link = io.run(vercel, ['link', '--yes', '--project', resourceName(m.name), ...sc], { cwd: dir, quiet: true })
  if (link.status !== 0) {
    const out = link.stderr + link.stdout
    if (/Multiple teams/i.test(out)) return { ok: false, message: 'your Vercel login has several teams: pick one with VERCEL_SCOPE=<team slug> tin deploy … (vercel teams ls lists them)' }
    return { ok: false, message: `vercel link failed:\n${out.trim()}` }
  }
  for (const [name, value] of Object.entries(secrets)) {
    io.run(vercel, ['env', 'rm', name, 'production', '--yes', ...sc], { cwd: dir, quiet: true })
    const r = io.run(vercel, ['env', 'add', name, 'production', '--sensitive', ...sc], { cwd: dir, stdin: value, quiet: true })
    if (r.status !== 0) return { ok: false, message: `setting ${name} in Vercel failed:\n${(r.stderr || r.stdout).trim()}` }
  }
  if (Object.keys(secrets).length) io.log(`  secrets set in Vercel (production, sensitive): ${Object.keys(secrets).join(', ')}`)
  const up = io.run(vercel, ['deploy', '--prod', '--yes', ...sc], { cwd: dir })
  if (up.status !== 0) return { ok: false, message: `vercel deploy failed:\n${(up.stderr || up.stdout).trim()}` }
  // the production alias (public) over the per-deployment URL (behind Vercel Authentication by default)
  const urls = (up.stdout + '\n' + up.stderr).match(/https:\/\/[a-z0-9.-]+\.vercel\.app/g) ?? []
  const alias = urls.find((u) => u === `https://${resourceName(m.name)}.vercel.app`) ?? urls.find((u) => !/-[a-z0-9]{9}-/.test(u))
  return { ok: true, url: alias ?? urls[urls.length - 1] }
}

/** The real process runner for the CLI. */
export const runCommand: DeployIO['run'] = (cmd, args, o) => {
  const r = spawnSync(cmd, args, { cwd: o.cwd, input: o.stdin ?? '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CI: process.env.CI ?? '' } })
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error) : '') }
}

// a page never takes the developer's keys: visitors type their own
const deployPages = (dir: string): DeployResult => ({ ok: false, message: `built ${dir}/; tin does not upload pages: push that folder to a gh-pages branch or any static host. It asks visitors for their own model key, so none of yours is used.` })
