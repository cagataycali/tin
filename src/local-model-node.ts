// Node only: start the local Tin model server on demand, and the `tin model` command.
//
// The server is mlx_lm.server (Apple silicon). It is started once, detached, and left running so the
// next `tin run` answers without loading the model again; `tin model stop` ends it. Its pid and log
// live in ~/.tin/models/. A server someone else started at TIN_LOCAL_URL is used as is.
// No request carries an output limit. mlx_lm.server stops at 512 tokens unless told otherwise, so the server tin
// starts gets --max-tokens: the model's own context window (config.json). One tin started without it is named, with
// the way to restart it.
// The builds are public on Hugging Face (cagataydev/tin-*); a token in HF_TOKEN (or the hub's token file) is only
// used by the server itself, for rate limits; tin never prints it or puts it on a command line.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ModelError } from './model-error.ts'
import { TIN_BUILDS, TIN_DEFAULT_SIZE, TIN_LOCAL_URL, tinBuild, tinLocalUrl } from './local-model.ts'

type Env = (name: string) => string | undefined

const dir = (): string => join(homedir(), '.tin', 'models')
const pidFile = (): string => join(dir(), 'server.pid')
export const serverLog = (): string => join(dir(), 'server.log')

/** True if an OpenAI-compatible server answers at `base`. */
export async function serverUp(base: string, f: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await f(`${base}/models`, { signal: AbortSignal.timeout(1500) })
    return r.ok
  } catch {
    return false
  }
}

/** What uv is asked for (compiler/model.tin): an mlx-lm that has the Tin builds' model type, on a Python new enough
 *  to get it. With only the system's Python 3.9, uv resolved mlx-lm 0.29.1, which cannot load them. */
const MLX_PIN = 'mlx-lm>=0.32.2'
const MLX_PYTHON = '3.12'

/** How to run mlx_lm.server here: its own command if installed, else through uv; undefined if neither. */
export function mlxCommand(env: Env): string[] | undefined {
  const has = (cmd: string) => spawnSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0
  if (has('mlx_lm.server')) return ['mlx_lm.server']
  const uv = has('uv') ? 'uv' : [join(homedir(), '.local', 'bin', 'uv'), join(homedir(), '.cargo', 'bin', 'uv')].find(existsSync)
  // --no-project: a pyproject.toml where the program runs has no say; UV_PYTHON, when the person set it, does
  return uv ? [uv, 'run', '--quiet', '--no-project', ...(env('UV_PYTHON') ? [] : ['--python', MLX_PYTHON]), '--with', env('TIN_MLX_LM') || MLX_PIN, 'mlx_lm.server'] : undefined
}

/** Why this machine cannot start the server itself, with the fix; undefined if it can. */
export function cannotServe(env: Env, platform = process.platform, arch = process.arch): string | undefined {
  if (platform !== 'darwin' || arch !== 'arm64') {
    return `model call failed: the Tin model runs on this machine with MLX, which needs a Mac with Apple silicon (this is ${platform}-${arch}).\n` +
      `  fix: run any OpenAI-compatible server with a Tin build and set TIN_LOCAL_URL=http://<host>:<port>/v1, or name a cloud model (model: "claude-opus-5-5", "openai:gpt-5.1")`
  }
  if (!mlxCommand(env)) return 'model call failed: the Tin model needs uv (or mlx_lm.server on PATH).\n  fix: curl -LsSf https://astral.sh/uv/install.sh | sh   (then run again; tin fetches mlx-lm through uv)'
  return undefined
}

/** How often a starting server is looked for. */
const START_POLL_MS = 50

let starting: Promise<void> | undefined

/** Make sure the server at TIN_LOCAL_URL answers, starting mlx_lm.server when it is the default local address. */
export function ensureServer(env: Env, model: string, o: { log?: (s: string) => void; fetch?: typeof fetch; waitMs?: number } = {}): Promise<void> {
  return (starting ??= start(env, model, o).catch((e) => {
    starting = undefined
    throw e
  }))
}

async function start(env: Env, model: string, o: { log?: (s: string) => void; fetch?: typeof fetch; waitMs?: number }): Promise<void> {
  const base = tinLocalUrl(env)
  const f = o.fetch ?? fetch
  // a test run (node --test sets NODE_TEST_CONTEXT for what it starts) never reaches the Tin model on this machine by
  // accident (an example without model:); tests name a server with TIN_LOCAL_URL, the opt-in live test sets TIN_LIVE_LOCAL=1
  if (process.env.NODE_TEST_CONTEXT && !env('TIN_LOCAL_URL') && env('TIN_LIVE_LOCAL') !== '1') {
    throw new ModelError('model call failed: no model server answers here: tests never use the Tin model on this machine (set TIN_LOCAL_URL, or TIN_LIVE_LOCAL=1)')
  }
  if (await serverUp(base, f)) {
    // said once: this runs before every call
    const stale = base === TIN_LOCAL_URL && !staleSaid ? staleServer(model) : undefined
    if (stale) {
      staleSaid = true
      ;(o.log ?? ((s: string) => process.stderr.write(s)))(stale)
    }
    return
  }
  if (base !== TIN_LOCAL_URL) throw new ModelError(`model call failed: no model server answers at TIN_LOCAL_URL=${base}.\n  fix: start it, or unset TIN_LOCAL_URL and tin starts the Tin model itself`)
  const why = cannotServe(env)
  if (why) throw new ModelError(why)
  const cmd = mlxCommand(env)!
  mkdirSync(dir(), { recursive: true })
  const out = openSync(serverLog(), 'a')
  const port = new URL(base).port
  const log = o.log ?? ((s: string) => process.stderr.write(s))
  // the model's own limit is read from its files, so they are fetched first if they are not here (the server would)
  if (!cached(model) && !existsSync(join(model, 'config.json'))) download(cmd, model, false)
  const most = contextWindow(model)
  if (!most) log(`note: ${model} does not say its context window (no max_position_embeddings in config.json): the server keeps mlx_lm's own limit of 512 output tokens\n`)
  const child = spawn(cmd[0], [...cmd.slice(1), '--model', model, '--host', '127.0.0.1', '--port', port, '--chat-template-args', '{"enable_thinking":false}', ...(most ? ['--max-tokens', String(most)] : [])], {
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  })
  child.unref()
  writeFileSync(pidFile(), String(child.pid))
  log(`\x1b[2mstarting the Tin model (${model}) — the first start loads it, later runs reuse it; log: ${serverLog()}\x1b[0m\n`)
  const until = Date.now() + (o.waitMs ?? 180_000)
  while (Date.now() < until) {
    if (child.exitCode !== null) break
    if (await serverUp(base, f)) return
    // often: a look at a server that is not there yet costs a refused connection, and one that is ready is used at once
    await new Promise((r) => setTimeout(r, START_POLL_MS))
  }
  const tail = readTail(serverLog())
  throw new ModelError(`model call failed: the Tin model server did not start (see ${serverLog()})${tail ? `\n  last log line: ${tail}` : ''}\n  fix: ${startFix(env, tail, model, cmd[0])}`)
}

/** What to do about a server that did not start, from the last line it logged (compiler/model.tin modelFix). */
function startFix(env: Env, tail: string, model: string, runner: string): string {
  if (tail.includes('Model type') && tail.includes('not supported')) {
    const old = 'the mlx-lm that ran is too old for this model: '
    if (runner === 'mlx_lm.server') return `${old}it is the mlx_lm.server on PATH. Upgrade it (pip install -U '${MLX_PIN}'), or take it off PATH and tin gets its own through uv`
    if (env('UV_PYTHON') || env('TIN_MLX_LM')) return `${old}unset UV_PYTHON and TIN_MLX_LM, so tin asks uv for Python ${MLX_PYTHON} and ${MLX_PIN}`
    return `${old}uv cache clean mlx-lm   (then run again; tin asks uv for Python ${MLX_PYTHON} and ${MLX_PIN})`
  }
  if (tail.includes('No interpreter found')) return `uv python install ${MLX_PYTHON}   (the Python tin runs the model with)`
  if (!cached(model)) {
    const size = Object.entries(TIN_BUILDS).find(([, repo]) => repo === model)?.[0]
    return `tin model pull${size ? ` tin:${size}` : ''}   (downloads ${model} from Hugging Face)`
  }
  return `read ${serverLog()} for what went wrong, then run  tin model serve  to try again`
}

function readTail(file: string): string {
  try {
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    return lines[lines.length - 1].replace(/hf_[A-Za-z0-9]{20,}/g, 'hf_…').slice(0, 300)
  } catch {
    return ''
  }
}

const hubDir = (): string => join(process.env.HF_HUB_CACHE || join(process.env.HF_HOME || join(homedir(), '.cache', 'huggingface'), 'hub'))
const cached = (repo: string): boolean => {
  const d = join(hubDir(), `models--${repo.replace('/', '--')}`, 'snapshots')
  return existsSync(d) && readdirSync(d).some((s) => existsSync(join(d, s, 'config.json')))
}

/** The model's own context window, the most it can write: max_position_embeddings in a model folder's config.json, or the downloaded build's; 0 when neither says. */
export function contextWindow(model: string): number {
  const snapshots = join(hubDir(), `models--${model.replace('/', '--')}`, 'snapshots')
  const dirs = existsSync(join(model, 'config.json')) ? [model] : existsSync(snapshots) ? readdirSync(snapshots).map((s) => join(snapshots, s)) : []
  for (const d of dirs) {
    try {
      const c = JSON.parse(readFileSync(join(d, 'config.json'), 'utf8'))
      const n = c.max_position_embeddings ?? c.text_config?.max_position_embeddings
      if (Number.isInteger(n) && n > 0) return n
    } catch {}
  }
  return 0
}

/** Download a build from Hugging Face (huggingface_hub, in the Python that runs mlx_lm); the exit status. say: print where it is (tin model pull; a run's stdout is the program's). */
function download(cmd: string[], repo: string, say: boolean): number {
  const py = cmd[0] === 'mlx_lm.server' ? ['python3'] : [...cmd.slice(0, -1), 'python']
  return spawnSync(py[0], [...py.slice(1), '-c', `import sys; from huggingface_hub import snapshot_download as d; ${say ? 'print(d(sys.argv[1]))' : 'd(sys.argv[1])'}`, repo], { stdio: ['ignore', 'inherit', 'inherit'], env: process.env }).status ?? 1
}

let staleSaid = false

/** What to say about a running server tin started without the model's output limit (an older tin did). */
function staleServer(model: string): string | undefined {
  const p = pid()
  if (!p) return undefined
  const cmd = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(p)], { encoding: 'utf8' }).stdout ?? ''
  if (!cmd.includes('mlx_lm') || cmd.includes('--max-tokens') || !contextWindow(model)) return undefined
  return `note: the Tin model server already running (pid ${p}) was started without the model's output limit and stops replies at 512 tokens. Restart it: tin model stop (the next run starts it again)\n`
}

function pid(): number | undefined {
  try {
    const n = Number(readFileSync(pidFile(), 'utf8'))
    process.kill(n, 0)
    return n
  } catch {
    return undefined
  }
}

export const MODEL_HELP = `tin model — the Tin model on this machine (the default for agents without a model:)
  tin model ls       sizes, which builds are downloaded, whether the server runs
  tin model pull [tin:2b|tin:0.8b|tin:4b]   download a build from Hugging Face
  tin model serve [size]                    start the server now (agents start it on demand anyway)
  tin model stop                            stop the server tin started`

/** `tin model …`. Returns the exit code. */
export async function modelCommand(args: string[], env: Env = (n) => process.env[n], platform: string = process.platform, arch: string = process.arch): Promise<number> {
  const [sub = 'ls', arg = ''] = args
  const size = arg.replace(/^tin:?/, '') || TIN_DEFAULT_SIZE
  const base = tinLocalUrl(env)
  if (sub === 'ls') {
    const up = await serverUp(base)
    for (const [s, repo] of Object.entries(TIN_BUILDS)) {
      const name = s === TIN_DEFAULT_SIZE ? `tin (tin:${s})` : `tin:${s}`
      console.log(`${name.padEnd(14)} ${repo.padEnd(30)} ${cached(repo) ? 'downloaded' : 'not downloaded'}`)
    }
    if (env('TIN_LOCAL_MODEL')) console.log(`TIN_LOCAL_MODEL=${env('TIN_LOCAL_MODEL')} overrides the build`)
    console.log(`server: ${up ? `running at ${base}` : 'not running (starts on the first agent call)'}${pid() ? ` (pid ${pid()})` : ''}`)
    return 0
  }
  if (sub === 'stop') {
    const p = pid()
    if (!p) { console.log('no server started by tin is running'); return 0 }
    process.kill(-p, 'SIGTERM')
    rmSync(pidFile(), { force: true })
    console.log(`stopped the Tin model server (pid ${p})`)
    return 0
  }
  let repo: string
  try {
    repo = tinBuild(size, env)
  } catch (e) {
    console.error((e as Error).message)
    return 1
  }
  if (sub === 'pull') {
    if (platform !== 'darwin' || arch !== 'arm64') {
      console.error(`tin model pull: the Tin model's builds are for MLX, which needs a Mac with Apple silicon (this is ${platform}-${arch}): there is nothing to download for this machine.\n  instead: set TIN_LOCAL_URL=http://<host>:<port>/v1 (any OpenAI-compatible server with a Tin build), or name another model: "ollama:<name>", or "claude-opus-5-5" or "openai:gpt-5.1" with its key`)
      return 1
    }
    const cmd = mlxCommand(env)
    if (!cmd) { console.error(cannotServe(env, 'darwin', 'arm64')); return 1 }
    const status = download(cmd, repo, true)
    if (status !== 0) console.error(`could not download ${repo} (see the error above; is huggingface.co reachable?)`)
    return status
  }
  if (sub === 'serve') {
    try {
      await ensureServer(env, repo, { log: (s) => process.stdout.write(s) })
    } catch (e) {
      console.error((e as Error).message)
      return 1
    }
    console.log(`the Tin model is ready at ${base}`)
    return 0
  }
  console.error(MODEL_HELP)
  return 2
}
