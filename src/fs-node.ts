// The real file system for Tin programs under Node (tin run, tin serve, the REPL). Node only.

import * as fs from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { constants } from 'node:os'
import { fsErrorText } from './fs-host.ts'
import type { ExecOptions, FsHost, ProcHandle } from './fs-host.ts'
import { nodeSqlite } from './sqlite-node.ts'

/** cwd for a program: the same words as tinhost.c (a missing directory is the program's error, not "no such program") */
function checkCwd(cmd: string, cwd: string) {
  if (!cwd) return
  let st: fs.Stats | undefined
  try {
    st = fs.statSync(cwd)
  } catch {}
  if (!st) throw new Error(`${cmd}: cannot run in ${cwd}: no such directory`)
  if (!st.isDirectory()) throw new Error(`${cmd}: cannot run in ${cwd}: not a directory`)
}

const startError = (cmd: string, code: string | undefined, message: string) =>
  new Error(code === 'ENOENT' ? `${cmd}: no such program` : code === 'EACCES' ? `${cmd}: permission denied` : `${cmd}: could not start (${code ?? message})`)

/**
 * The Seatbelt profile of main's grants, as src/native/abi.c tin_ceiling writes it for a native build: files read only in
 * the system's folders and the paths granted, written only in /dev and the paths granted, no program started without
 * proc (js, py, mcp), no network without a grant that reaches it. With outside code, the mesh, robots or audio granted,
 * the file rules are left to Tin's own check. cwd: where relative paths are.
 */
/**
 * Where each program proc names is installed, which it reads to start (a Python's library, a toolchain): found on PATH,
 * links followed, the folder above its bin folder (else its own folder). Never the home folder or one above it: a
 * program kept right there gets its own file only. (src/native/abi.c ceil_installs does the same.)
 */
export function installRoots(ceiling: string[][], cwd: string, path = process.env.PATH ?? '', home = process.env.HOME ?? ''): string[] {
  const out: string[] = []
  const h = home.replace(/\/+$/, '')
  for (const name of (ceiling.find((x) => x[0] === 'proc') ?? []).slice(1)) {
    const tries = name.includes('/') ? [name.startsWith('/') ? name : `${cwd}/${name}`] : path.split(':').filter(Boolean).map((d) => `${d}/${name}`)
    for (const f of tries) {
      let real: string
      try {
        real = fs.realpathSync.native(f)
        if (!fs.statSync(real).isFile()) continue
        fs.accessSync(real, fs.constants.X_OK)
      } catch {
        continue
      }
      let dir = real.slice(0, real.lastIndexOf('/')) || '/'
      if (/\/s?bin$/.test(dir)) dir = dir.slice(0, dir.lastIndexOf('/')) || '/'
      out.push(dir === '/' || (h !== '' && (h + '/').startsWith(dir + '/')) ? real : dir)
      break
    }
  }
  return out
}

/** xcrun's cache files, which Apple's shims in /usr/bin write in the user's temporary folder (nothing else there) */
const XCRUN_CACHE = '(allow RULE (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db"))\n'

export function ceilingProfile(ceiling: string[][], cwd: string): string {
  const has = (k: string) => { const g = ceiling.find((x) => x[0] === k); return g ? (g.length > 1 ? 2 : 1) : 0 }
  const paths = (k: string, rule: string) => (ceiling.find((x) => x[0] === k) ?? []).slice(1).map((p) => {
    let abs = p.startsWith('/') ? p : `${cwd}/${p}`
    while (abs.length > 1 && abs.endsWith('/')) abs = abs.slice(0, -1)
    try { abs = fs.realpathSync.native(abs) } catch {}
    return `(allow ${rule} (subpath "${abs.replace(/[\\"]/g, (c) => '\\' + c)}"))\n`
  }).join('')
  let s = '(version 1)\n(allow default)\n'
  const outside = ['js', 'py', 'mcp', 'mesh', 'robot', 'mic', 'speaker'].some((k) => has(k))
  if (!outside && has('fs.read') !== 1) {
    s += '(deny file-read-data)\n(allow file-read-data (literal "/") (literal "/private") (literal "/private/var") (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/bin") (subpath "/sbin") (subpath "/private/etc") (subpath "/private/var/db") (subpath "/dev") (subpath "/opt/homebrew") (subpath "/Applications"))\n' + paths('fs.read', 'file-read-data') + paths('fs.write', 'file-read-data')
    // what each program it may start needs to read to start: its own install, and the cache Apple's command-line shims
    // (/usr/bin/git, python3) keep in the user's temporary folder
    for (const dir of installRoots(ceiling, cwd)) s += `(allow file-read-data (subpath "${dir.replace(/[\\"]/g, (c) => '\\' + c)}"))\n`
    s += XCRUN_CACHE.replace('RULE', 'file-read-data')
    // the folders above the working one, listed only (a program finds where it is: getcwd)
    let real = cwd
    try { real = fs.realpathSync.native(cwd) } catch {}
    const parts = real.split('/').filter(Boolean)
    for (let i = 1; i < parts.length; i++) s += `(allow file-read-data (literal "/${parts.slice(0, i).join('/').replace(/[\\"]/g, (c) => '\\' + c)}"))\n`
  }
  if (!outside && has('fs.write') !== 1) s += '(deny file-write*)\n(allow file-write* (subpath "/dev"))\n' + XCRUN_CACHE.replace('RULE', 'file-write*') + paths('fs.write', 'file-write*')
  if (!['proc', 'js', 'py', 'mcp'].some((k) => has(k))) s += '(deny process-exec*)\n'
  if (!['net.fetch', 'net.connect', 'model', 'mesh', 'js', 'py', 'mcp'].some((k) => has(k))) s += '(deny network-outbound)\n'
  if (!['net.listen', 'mesh'].some((k) => has(k))) s += '(deny network-bind)\n(deny network-inbound)\n'
  return s
}

/** A program a granted main starts, held by the OS where it can be (macOS: sandbox-exec with ceilingProfile). */
function heldIn(cmd: string, args: string[], ceiling: string[][] | undefined, cwd: string): [string, string[]] {
  if (!ceiling?.length || process.platform !== 'darwin') return [cmd, args]
  return ['/usr/bin/sandbox-exec', ['-p', ceilingProfile(ceiling, cwd || process.cwd()), cmd, ...args]]
}

/** Command.spawn under Node: pipes read as they arrive (so a full stderr never stalls a program read for stdout) */
function spawnProc(cmd: string, args: string[], o: ExecOptions, ceiling?: string[][]): Promise<ProcHandle> {
  checkCwd(cmd, o.cwd)
  const env = { ...(o.clear ? {} : process.env), ...Object.fromEntries(o.env) }
  const [file, argv] = heldIn(cmd, args, ceiling, o.cwd)
  const child = spawn(file, argv, { cwd: o.cwd || undefined, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const bufs: [Buffer[], Buffer[]] = [[], []]
  const ended = [false, false]
  let wake: (() => void)[] = []
  const notify = () => {
    const w = wake
    wake = []
    for (const f of w) f()
  }
  const streams = [child.stdout!, child.stderr!]
  streams.forEach((s, i) => {
    s.on('data', (b: Buffer) => (bufs[i].push(b), notify()))
    s.on('end', () => ((ended[i] = true), notify()))
  })
  child.stdin!.on('error', () => {})
  let status: number | undefined
  const exited = new Promise<number>((resolve) => child.on('close', (code, signal) => resolve((status = code ?? 128 + ((constants.signals as Record<string, number>)[signal ?? ''] ?? 0)))))
  const next = () => new Promise<void>((r) => wake.push(r))
  const handle: ProcHandle = {
    async read(what) {
      const i = what === 2 ? 1 : 0
      for (;;) {
        if (what === 3) {
          const all = Buffer.concat(bufs[0])
          const nl = all.indexOf(10)
          if (nl >= 0) {
            bufs[0] = nl + 1 < all.length ? [all.subarray(nl + 1)] : []
            return new Uint8Array(all.subarray(0, nl))
          }
          if (ended[0]) {
            bufs[0] = []
            return all.length ? new Uint8Array(all) : null
          }
        } else if (bufs[i].length) return new Uint8Array(bufs[i].shift()!)
        else if (ended[i]) return null
        await next()
      }
    },
    write: (data) =>
      new Promise((resolve) => {
        if (child.stdin!.destroyed || !child.stdin!.writable) return resolve('its stdin is closed')
        child.stdin!.write(data, (e) => resolve(e ? 'its stdin is closed' : undefined))
      }),
    closeStdin: () => void child.stdin!.end(),
    wait: () => exited,
    kill: () => void (status === undefined && child.kill('SIGKILL')),
  }
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve(handle))
    child.once('error', (e: NodeJS.ErrnoException) => reject(startError(cmd, e.code, e.message)))
  })
}

const wrap = <T>(path: string, f: () => T): T => {
  try {
    return f()
  } catch (e: any) {
    throw new Error(fsErrorText(e?.code ?? '', path))
  }
}

/**
 * A path made absolute with its links resolved, for a grants check (src/grants.ts): realpath of the longest part that
 * exists, so a link and a ".." after it are followed as the OS will follow them; the rest is added as written
 * (tinhost.c th_fs_real does the same).
 */
export function realPath(p: string): string {
  const abs = p.startsWith('/') ? p : process.cwd() + '/' + p
  let cut = abs.length
  let base = '/'
  for (;;) {
    try {
      base = fs.realpathSync.native(abs.slice(0, cut) || '/')
      break
    } catch {
      if (cut === 0) break
      cut = abs.lastIndexOf('/', cut - 1)
      if (cut < 0) cut = 0
    }
  }
  const out: string[] = []
  for (const part of (base + '/' + abs.slice(cut)).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return '/' + out.join('/')
}

export const nodeFs: FsHost = {
  real: realPath,
  sqlite: nodeSqlite,
  read: (p) => wrap(p, () => new Uint8Array(fs.readFileSync(p))),
  write: (p, d) => wrap(p, () => fs.writeFileSync(p, d)),
  list: (p) => wrap(p, () => fs.readdirSync(p)),
  stat: (p) => {
    try {
      return fs.statSync(p).isDirectory() ? 2 : 1
    } catch {
      return 0
    }
  },
  info: (p) =>
    wrap(p, () => {
      const st = fs.statSync(p)
      return { kind: st.isDirectory() ? 'd' : st.isFile() ? 'f' : 'o', size: st.size, mtimeMs: Math.floor(st.mtimeMs), link: fs.lstatSync(p).isSymbolicLink() }
    }),
  change: (op, a, b) =>
    wrap(a, () => {
      if (op === 1) fs.mkdirSync(a)
      else if (op === 2) (fs.lstatSync(a).isDirectory() ? fs.rmdirSync(a) : fs.unlinkSync(a))
      else if (op === 3) fs.renameSync(a, b as string)
      else if (op === 4) {
        if (fs.existsSync(a) && fs.statSync(a).isDirectory()) throw Object.assign(new Error(), { code: 'EISDIR' })
        fs.appendFileSync(a, b as Uint8Array)
      } else throw Object.assign(new Error(), { code: 'EINVAL' })
    }),
  spawn: spawnProc,
  exec: (cmd, args, inherit, o, ceiling) => {
    if (o) checkCwd(cmd, o.cwd)
    const env = o ? { ...(o.clear ? {} : process.env), ...Object.fromEntries(o.env) } : undefined
    const stdin = o?.stdin ? 'pipe' : inherit || !o ? 'inherit' : 'ignore'
    const [file, argv] = heldIn(cmd, args, ceiling, o?.cwd ?? '')
    const r = spawnSync(file, argv, { stdio: inherit ? [stdin, 'inherit', 'inherit'] : [stdin, 'pipe', 'pipe'], input: o?.stdin, cwd: o?.cwd || undefined, env, timeout: o?.timeoutMs || undefined, killSignal: 'SIGKILL', maxBuffer: 1 << 30 })
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new Error(`${cmd}: timed out after ${o!.timeoutMs} ms (killed)`)
    // the same words as src/native/tinhost.c th_proc_run
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code
    // EPIPE: it stopped reading stdin before the end (head -c 3): the rest was not wanted, as tinhost.c treats it
    if (r.error && !(code === 'EPIPE' && (r.status !== null || r.signal))) throw new Error(code === 'ENOENT' ? `${cmd}: no such program` : code === 'EACCES' ? `${cmd}: permission denied` : `${cmd}: could not start (${code ?? r.error.message})`)
    // killed by a signal: the status a shell shows (128 + its number)
    const status = r.status ?? 128 + ((constants.signals as Record<string, number>)[r.signal ?? ''] ?? 0)
    return { status, stdout: inherit ? new Uint8Array() : new Uint8Array(r.stdout), stderr: inherit ? new Uint8Array() : new Uint8Array(r.stderr) }
  },
}
