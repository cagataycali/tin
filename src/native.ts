// `tin build --native`: a native executable, by way of C.
//
//   Tin → wasm (src/codegen.ts) → WASI module (src/wasi.ts) → C (wasm2c, from wabt) → cc
//
// The generated C keeps every check the .wasm has (bounds, overflow panics, memory
// limits); src/native/abi.c + tinhost.c answer the Host ABI v1 (tinhost.*) and turn traps into the same
// messages `tin run` prints. Needs wasm2c (wabt 1.0.34 or newer) and a C compiler.

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseModule } from './wasi.ts'
import { MESH } from './wasi-imports.ts'

export class NativeBuildError extends Error {}

const HOST_DIRS = ['./native/', '../../src/native/'].map((p) => fileURLToPath(new URL(p, import.meta.url)))
const MBEDTLS = '3.6.7'

/** Mbed TLS (static, for HTTPS): $TIN_MBEDTLS, else ~/.tin/mbedtls-<version>/<os>-<arch> from scripts/install-native.sh. */
export function findMbedtls(target?: string): string | undefined {
  const ok = (d: string) => existsSync(join(d, 'lib', 'libmbedtls.a')) && existsSync(join(d, 'include', 'mbedtls', 'ssl.h'))
  if (process.env.TIN_MBEDTLS) return ok(process.env.TIN_MBEDTLS) ? process.env.TIN_MBEDTLS : undefined
  const os = process.platform === 'darwin' ? 'macos' : process.platform
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch
  const d = join(homedir(), '.tin', `mbedtls-${MBEDTLS}`, target ?? `${os}-${arch}`)
  return ok(d) ? d : undefined
}

const MUJOCO = '4.0.1'
const MUJOCO_LIBS = ['ccd', 'qhullstatic_r', 'tinyobjloader', 'tinyxml2', 'miniz']
const SQLITE = '3.54.1'
/** SQLite (static, for std/sqlite): $TIN_SQLITE, else ~/.tin/sqlite-<version>/<os>-<arch> from scripts/install-native.sh sqlite. */
function findSqlite(target?: string): string | undefined {
  const ok = (d: string) => existsSync(join(d, 'lib', 'libsqlite3.a')) && existsSync(join(d, 'include', 'sqlite3.h'))
  if (process.env.TIN_SQLITE) return ok(process.env.TIN_SQLITE) ? process.env.TIN_SQLITE : undefined
  const os = process.platform === 'darwin' ? 'macos' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const d = join(homedir(), '.tin', `sqlite-${SQLITE}`, target ?? `${os}-${arch}`)
  return ok(d) ? d : undefined
}

const ZENOH = '1.10.1'
/** zenoh-c (static, for std/mesh): $TIN_ZENOH, else ~/.tin/zenoh-c-<version>/<os>-<arch> (a --cross target's musl build is
 *  <target>-musl) from scripts/install-native.sh zenoh. */
export function findZenoh(cross?: string): string | undefined {
  const ok = (d: string) => existsSync(join(d, 'lib', 'libzenohc.a')) && existsSync(join(d, 'include', 'zenoh.h'))
  if (process.env.TIN_ZENOH) return ok(process.env.TIN_ZENOH) ? process.env.TIN_ZENOH : undefined
  const os = process.platform === 'darwin' ? 'macos' : process.platform
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch
  const d = join(homedir(), '.tin', `zenoh-c-${ZENOH}`, cross ? `${cross}-musl` : `${os}-${arch}`)
  return ok(d) ? d : undefined
}

/** The optional Bluetooth Messaging library. The opt-in is a build setting so ordinary mesh
 * programs carry no radio driver, macOS Bluetooth usage description or Linux libsystemd (BlueZ is reached over D-Bus). */
export function findBluetooth(): string {
  return process.env.TIN_BTM || (process.env.TIN_MESH_BLUETOOTH === '1'
    ? join(homedir(), '.tin', 'btm-0.2.0', `${process.platform === 'darwin' ? 'macos' : process.platform}-${process.arch}`) : '')
}

/** MuJoCo (static, for `world: mujoco` robots): $TIN_MUJOCO, else ~/.tin/mujoco-<version>/<os>-<arch> from scripts/install-native.sh mujoco. */
export function findMujoco(): string | undefined {
  const ok = (d: string) => existsSync(join(d, 'lib', 'libmujoco.a')) && existsSync(join(d, 'include', 'mujoco', 'mujoco.h'))
  if (process.env.TIN_MUJOCO) return ok(process.env.TIN_MUJOCO) ? process.env.TIN_MUJOCO : undefined
  const os = process.platform === 'darwin' ? 'macos' : process.platform
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch
  const d = join(homedir(), '.tin', `mujoco-${MUJOCO}`, `${os}-${arch}`)
  return ok(d) ? d : undefined
}

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const p = join(dir, name)
    if (dir && existsSync(p)) return p
  }
  return undefined
}

/** wasm2c: $TIN_WASM2C, then PATH, then ~/.tin/wabt-<version>/bin. */
export function findWasm2c(): string | undefined {
  if (process.env.TIN_WASM2C) return process.env.TIN_WASM2C
  const found = onPath('wasm2c')
  if (found) return found
  const home = join(homedir(), '.tin')
  if (!existsSync(home)) return undefined
  for (const d of readdirSync(home).filter((d) => /^wabt-\d/.test(d)).sort().reverse()) {
    const p = join(home, d, 'bin', 'wasm2c')
    if (existsSync(p)) return p
  }
  return undefined
}

/** wasm-rt.h and wasm-rt-impl.c: installed next to wasm2c by wabt (include/ and share/wabt/wasm2c/). */
function runtimeDirs(wasm2c: string): { include: string; impl: string } | undefined {
  const prefix = resolve(dirname(wasm2c), '..')
  const tries = [
    { include: join(prefix, 'include'), impl: join(prefix, 'share/wabt/wasm2c') },
    { include: join(prefix, 'wasm2c'), impl: join(prefix, 'wasm2c') }, // a wabt source checkout
  ]
  return tries.find((t) => existsSync(join(t.include, 'wasm-rt.h')) && existsSync(join(t.impl, 'wasm-rt-impl.c')))
}

const INSTALL = `install wabt (it has wasm2c) with: curl -fsSL https://tin.ad/cli/install-native.sh | sh -s wabt
  (in a Tin checkout: sh scripts/install-native.sh wabt; it puts wabt 1.0.42 in ~/.tin), or brew install wabt,
or point TIN_WASM2C at a wasm2c binary`

/** \`--cross\` targets: a static Linux executable (musl), built with zig cc. */
export const CROSS: Record<string, string> = { 'linux-arm64': 'aarch64-linux-musl', 'linux-x64': 'x86_64-linux-musl' }

/** zig as a C cross-compiler: $TIN_ZIG, zig on PATH, or the \`ziglang\` Python package. */
function zigCc(triple: string): string[] | undefined {
  const zig = process.env.TIN_ZIG ?? onPath('zig')
  if (zig) return [zig, 'cc', '-target', triple]
  for (const py of ['python3', 'python']) {
    const p = onPath(py)
    if (p && spawnSync(p, ['-m', 'ziglang', 'version'], { stdio: 'ignore' }).status === 0) return [p, '-m', 'ziglang', 'cc', '-target', triple]
  }
  return undefined
}

/** Whether a Tin module (before linking) calls std/mesh: only then is zenoh linked. */
export const usesMesh = (tinWasm: Uint8Array) => parseModule(tinWasm).imports.some((i) => i.module === 'tin' && MESH.includes(i.name))

/** Compile a WASI module (from linkWasi) into a native executable at `out`. */
/** main's grants as abi.c reads them (TIN_CEILING): one grant per line, "kind\targ...", escaped for a C string. */
export function ceilingDefine(ceiling: string[][] | undefined): string[] {
  if (!ceiling?.length) return []
  const text = ceiling.map((g) => g.join('\t')).join('\n')
  return [`-DTIN_CEILING="${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\t/g, '\\t').replace(/\n/g, '\\n')}"`]
}

/**
 * A module past this many bytes (one with agents, a server, a robot) is compiled in parts, all at once: wasm2c splits
 * its C into one file per 64 KiB of module (at most 32), and each file, and each host file, is a cc process of its own.
 * The agent app of bench/features took 48 s as one cc call and takes the time of its largest function's file this way.
 * A smaller program is one cc call, as it was: splitting would stop cc inlining across the parts (bench/programs/json
 * ran 4% slower split), and it takes a few seconds whole.
 */
const SPLIT_ABOVE = 256 * 1024
/**
 * Defines for every C file of a native build (compiler/native.tin passes the same):
 * - NDEBUG: the wasm2c runtime's asserts off. One of them (wasm_rt_is_initialized, in every instantiate) asks the
 *   kernel for the signal stack: a system call per request of a server.
 * - WASM_RT_NONCONFORMING_ALLOW_OOB_READ_ELIMINATION: wasm2c keeps every load it is given, even one whose value is
 *   never used, so that a load past the end of memory traps where the wasm said; the C compiler may then not merge,
 *   move or vectorize loads. Tin's code reads no memory it does not use (bounds are checked in the code, with a
 *   panic), so the guard pages still catch a stray access when its value is used. Measured on bench/std
 *   (2026-12-14): json.parse −13%, float.toString −28%, most others −2 to −8%, none slower.
 */
const NATIVE_DEFINES = ['-DNDEBUG', '-DWASM_RT_NONCONFORMING_ALLOW_OOB_READ_ELIMINATION=1']

export async function buildNative(wasiWasm: Uint8Array, out: string, opts: { cc?: string; keepC?: string; http?: boolean; port?: number; cross?: string; robots?: boolean; sqlite?: boolean; hub?: boolean; mesh?: boolean; guarded?: string[]; ceiling?: string[][] } = {}): Promise<void> {
  const wasm2c = findWasm2c()
  if (!wasm2c) throw new NativeBuildError(`--native needs wasm2c, which was not found.\n${INSTALL}`)
  const rt = runtimeDirs(wasm2c)
  if (!rt) throw new NativeBuildError(`found ${wasm2c}, but not the wasm2c runtime (wasm-rt.h, wasm-rt-impl.c) next to it.\n${INSTALL}`)
  let ccArgs: string[] = []
  let cc: string | undefined
  if (opts.cross) {
    const triple = CROSS[opts.cross]
    if (!triple) throw new NativeBuildError(`--cross takes ${Object.keys(CROSS).join(' or ')}, not '${opts.cross}'`)
    const z = zigCc(triple)
    if (!z) throw new NativeBuildError(`--cross ${opts.cross} builds with zig cc, which was not found: install zig (https://ziglang.org), or pip install ziglang, or set TIN_ZIG`)
    ;[cc, ...ccArgs] = z
  } else cc = opts.cc ?? process.env.CC ?? onPath('cc') ?? onPath('clang') ?? onPath('gcc')
  if (!cc) throw new NativeBuildError('--native needs a C compiler (cc, clang or gcc); none was found on PATH')
  const darwin = !opts.cross && process.platform === 'darwin'
  const hostDir = HOST_DIRS.find((p) => existsSync(join(p, 'abi.c')))
  if (!hostDir) throw new NativeBuildError('internal: src/native/abi.c is missing')
  // programs that use the network get the HTTP client (src/native/tinhost.c) and Mbed TLS, linked statically
  // abi.c answers the Tin Host ABI v1 and nothing else: the module must be linked with shimBytes('abi')
  const mods = [...new Set(parseModule(wasiWasm).imports.map((i) => i.module))].sort()
  if (mods.join() !== 'tinhost') throw new NativeBuildError(`internal: --native expects a module linked with the Host ABI shim (imports only tinhost), got ${mods.join(', ')}`)
  // TIN_TLS=0: build without HTTPS (no Mbed TLS needed); https then fails at run time, saying so
  const http = (opts.http ?? true) && process.env.TIN_TLS !== '0'
  // std/mesh checks signatures with it
  const tls = http || opts.mesh ? findMbedtls(opts.cross) : undefined
  if ((http || opts.mesh) && !tls)
    throw new NativeBuildError(`this program uses ${http ? 'fetch()' : 'std/mesh'}, so --native links Mbed TLS ${MBEDTLS} for ${http ? 'HTTPS' : 'mesh signatures'}, which was not found${opts.cross ? ` for ${opts.cross}` : ''}.
install it with: curl -fsSL https://tin.ad/cli/install-native.sh | ${opts.cross ? `CC="zig cc -target ${CROSS[opts.cross]}" AR="zig ar" TIN_TLS_TARGET=${opts.cross} ` : ''}sh -s tls   (in a Tin checkout: sh scripts/install-native.sh tls; about 10 seconds, into ~/.tin)
or point TIN_MBEDTLS at a directory with include/mbedtls/ and lib/libmbedtls.a`)
  // a robot in a MuJoCo world: MuJoCo is linked statically (C++, so libc++ too); its files were written by the CLI
  // (the linked module always imports tinhost.robot_*: the shim has them; whether Tin used them is the caller's to say)
  const robots = !!opts.robots
  const mujoco = robots ? findMujoco() : undefined
  if (robots && opts.cross) throw new NativeBuildError('--cross does not build MuJoCo robots yet (only this machine\'s target)')
  if (robots && !mujoco)
    throw new NativeBuildError(`this program has a robot in a MuJoCo world, so --native links MuJoCo ${MUJOCO} statically, which was not found.
install it with: curl -fsSL https://tin.ad/cli/install-native.sh | sh -s mujoco   (in a Tin checkout: sh scripts/install-native.sh mujoco; builds it from source with cmake, a few minutes, into ~/.tin)
or point TIN_MUJOCO at a directory with include/mujoco/ and lib/libmujoco.a`)
  // std/sqlite: the SQLite amalgamation, linked statically (src/native/tinsql.c answers tinhost.sqlite_*)
  const sqlite = opts.sqlite ? findSqlite(opts.cross) : undefined
  if (opts.sqlite && !sqlite)
    throw new NativeBuildError(`this program uses std/sqlite, so --native links SQLite ${SQLITE} statically, which was not found${opts.cross ? ` for ${opts.cross}` : ''}.
install it with: curl -fsSL https://tin.ad/cli/install-native.sh | sh -s sqlite   (in a Tin checkout: sh scripts/install-native.sh sqlite; about 30 seconds, into ~/.tin)
or point TIN_SQLITE at a directory with include/sqlite3.h and lib/libsqlite3.a`)
  // std/mesh: zenoh-c, linked statically (src/native/mesh.c answers tinhost.mesh_*)
  const bt = opts.mesh ? findBluetooth() : ''
  if (bt && (opts.cross || !['include/btm.h', 'lib/libbtm.a', 'lib/libtinradio.a', ...(darwin ? ['bluetooth.plist'] : [])].every((f) => existsSync(join(bt, f)))))
    throw new NativeBuildError('Bluetooth Messaging needs macOS or Linux (not --cross) and the native library: sh scripts/install-native.sh bluetooth')
  const zenoh = opts.mesh ? findZenoh(opts.cross) : undefined
  if (opts.mesh && !zenoh)
    throw new NativeBuildError(`this program uses std/mesh, so --native links zenoh-c ${ZENOH} statically, which was not found${opts.cross ? ` for ${opts.cross}` : ''}.
install it with: curl -fsSL https://tin.ad/cli/install-native.sh | ${opts.cross ? `TIN_ZENOH_TARGET=${opts.cross}-musl ` : ''}sh -s zenoh   (in a Tin checkout: sh scripts/install-native.sh zenoh; a download of about 15 MB, into ~/.tin)
or point TIN_ZENOH at a directory with include/zenoh.h and lib/libzenohc.a`)
  const dir = mkdtempSync(join(tmpdir(), 'tin-native-'))
  try {
    writeFileSync(join(dir, 'tin.wasm'), wasiWasm)
    const parts = wasiWasm.length > SPLIT_ABOVE && !opts.keepC ? Math.min(32, Math.ceil(wasiWasm.length / 65536)) : 1
    const conv = spawnSync(wasm2c, [join(dir, 'tin.wasm'), '-o', join(dir, 'tin.c'), '-n', 'tin', ...(parts > 1 ? [`--num-outputs=${parts}`] : [])], { encoding: 'utf8' })
    if (conv.status !== 0) throw new NativeBuildError(`wasm2c failed:\n${(conv.stderr || conv.stdout || conv.error?.message || '').trim()}`)
    // wasm-rt-mem-impl.c through src/native/wasm-rt-mem.c, which includes it: a server worker recycles its memory
    const impl = ['wasm-rt-impl.c', 'wasm-rt-mem-impl.c', 'wasm-rt-exceptions-impl.c'].map((f) => join(rt.impl, f)).filter((f) => existsSync(f)).map((f) => (f.endsWith('wasm-rt-mem-impl.c') ? join(hostDir, 'wasm-rt-mem.c') : f))
    const args = [
      // -O3 like rustc -C opt-level=3: measured on bench/ (2026-11-20): spectral −18%, trees/json −4%, regex −3%, none slower; cc time +5%
      '-O3', ...NATIVE_DEFINES, '-o', resolve(out),
      `-I${rt.include}`, `-I${rt.impl}`, `-I${dir}`,
      // stack overflow is caught by a guard page (counting call depth instead costs 2x on fib);
      // the host runs main on a 512 MiB stack
      '-w', join(dir, 'tin.c'), join(hostDir, 'abi.c'),
      // main's grants, held by the OS too (abi.c tin_ceiling, macOS)
      ...ceilingDefine(opts.ceiling),
      // a trap's backtrace, from the shadow stack (the shim's trap_backtrace export; a module linked before it has none)
      ...(parseModule(wasiWasm).exports.some((e) => e.name === 'trap_backtrace') ? ['-DTIN_TRAP_BT'] : []),
      // a server: main() listens ($PORT, else the net.listen grant's port) and runs tin_serve per request (a fresh instance each) in a pool of workers
      // and its guarded tools, for what it says about TIN_APPROVE when it starts (tinhost.c say_approvals)
      ...(parseModule(wasiWasm).exports.some((e) => e.name === 'tin_serve') ? [`-DTIN_SERVE=${opts.port ?? 8080}`, ...(opts.hub ? ['-DTIN_WS_HUB'] : []), ...(opts.guarded ? [`-DTIN_GUARDED="${opts.guarded.filter((n) => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(n)).join(',')}"`] : [])] : []), ...impl,
      `-I${hostDir}`, join(hostDir, 'tinhost.c'), join(hostDir, 'robot.c'), join(hostDir, 'sqlite.c'), join(hostDir, 'mesh.c'),
      // the library is Rust: on macOS it needs two frameworks, on Linux an unwinder (zig's own when crossing) and glibc's parts
      ...(zenoh ? ['-DTIN_MESH', `-I${join(zenoh, 'include')}`, ...['mesh_json.c', 'mesh_gate.c', 'mesh_identity.c', 'mesh_nd.c'].map((f) => join(hostDir, f)), join(zenoh, 'lib', 'libzenohc.a'), ...(darwin ? ['-framework', 'Foundation', '-framework', 'Security'] : opts.cross ? ['-lunwind'] : ['-lgcc_s', '-lutil', '-lrt', '-ldl'])] : []),
      ...(bt ? ['-DTIN_BTM', `-I${join(bt, 'include')}`, join(bt, 'lib/libtinradio.a'), join(bt, 'lib/libbtm.a'), ...(darwin ? ['-framework', 'CoreBluetooth', '-Wl,-L/usr/lib/swift', `-Wl,-sectcreate,__TEXT,__info_plist,${join(bt, 'bluetooth.plist')}`] : ['-lsystemd'])] : []),
      ...(sqlite ? ['-DTIN_SQLITE', `-I${join(sqlite, 'include')}`, join(hostDir, 'tinsql.c'), join(sqlite, 'lib', 'libsqlite3.a')] : []),
      // the mesh decoders register themselves from static constructors, so the whole archive goes in
      ...(mujoco ? ['-DTIN_MUJOCO', '-DMJ_STATIC', `-I${join(mujoco, 'include')}`, darwin ? `-Wl,-force_load,${join(mujoco, 'lib', 'libmujoco.a')}` : `-Wl,--whole-archive,${join(mujoco, 'lib', 'libmujoco.a')},--no-whole-archive`, ...MUJOCO_LIBS.map((l) => join(mujoco, 'lib', `lib${l}.a`)), darwin ? '-lc++' : '-lstdc++'] : []),
      // after mesh_identity.c, which needs them too
      ...(tls ? [...(http ? ['-DTIN_TLS'] : []), `-I${join(tls, 'include')}`, ...['tls', 'x509', 'crypto'].map((l) => join(tls, 'lib', `libmbed${l}.a`))] : []),
      ...(darwin ? ['-Wl,-dead_strip'] : ['-ffunction-sections', '-fdata-sections', '-Wl,--gc-sections']),
      // cross: one static executable (musl), no shared libraries at all
      ...(opts.cross ? ['-static', '-s'] : []),
      '-lm', '-lpthread',
    ]
    const failed = (why: string) => new NativeBuildError(`${cc} failed:\n${why.trim().split('\n').slice(0, 20).join('\n')}`)
    // (a wasm2c that does not split, as the bootstrap's own w2c, writes one file: then it is one call)
    if (parts === 1 || !existsSync(join(dir, 'tin_0.c'))) {
      const c = spawnSync(cc, [...ccArgs, ...args], { encoding: 'utf8' })
      if (c.status !== 0) throw failed(c.stderr || c.error?.message || '')
    } else {
      // the same command taken apart: each C file compiled alone with every flag (-D and -I apply to all of them), then
      // the objects linked with the libraries and link flags
      const own = readdirSync(dir).filter((f) => /^tin_\d+\.c$/.test(f)).map((f) => join(dir, f))
      const sources = args.flatMap((a) => (a === join(dir, 'tin.c') ? own : a.endsWith('.c') ? [a] : []))
      const linking = (a: string, i: number) => a.endsWith('.a') || /^-(l|Wl,|static$|s$|framework$)/.test(a) || args[i - 1] === '-framework' || args[i - 1] === '-o' || a === '-o'
      const flags = args.filter((a, i) => !a.endsWith('.c') && !linking(a, i))
      const objects = sources.map((src, i) => join(dir, `o${i}.o`))
      const why = await compileAll(cc, sources.map((src, i) => ({ args: [...ccArgs, ...flags, '-c', src, '-o', objects[i]], size: statSync(src).size })))
      if (why !== undefined) throw failed(why)
      const link = spawnSync(cc, [...ccArgs, ...objects, ...args.filter((a, i) => linking(a, i))], { encoding: 'utf8' })
      if (link.status !== 0) throw failed(link.stderr || link.error?.message || '')
    }
    if (opts.keepC) copyFileSync(join(dir, 'tin.c'), opts.keepC)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Run the compiles at once, as many at a time as there are cores, the largest file first: the first failure's words. */
async function compileAll(cc: string, jobs: { args: string[]; size: number }[]): Promise<string | undefined> {
  const queue = [...jobs].sort((a, b) => b.size - a.size)
  let why: string | undefined
  const worker = async () => {
    while (queue.length && why === undefined) {
      const job = queue.shift()!
      const r = await new Promise<{ code: number | null; err: string }>((done) => {
        const p = spawn(cc, job.args, { stdio: ['ignore', 'ignore', 'pipe'] })
        let err = ''
        p.stderr.on('data', (d) => (err += d))
        p.on('error', (e) => done({ code: -1, err: e.message }))
        p.on('close', (code) => done({ code, err }))
      })
      if (r.code !== 0) why ??= r.err || `exit ${r.code}`
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(availableParallelism(), jobs.length)) }, worker))
  return why
}

/** Whether `tin build --native` can work on this machine (for tests and `tin doctor`-like hints). */
export function nativeAvailable(): boolean {
  const w = findWasm2c()
  if (!w || !runtimeDirs(w)) return false
  try {
    execFileSync(w, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
