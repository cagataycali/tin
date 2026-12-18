// curl -fsSL https://tin.ad/install.sh | bash — cloud/install.sh against the platform's /install.sh and /cli/* routes,
// served from cloud/platform.ts on a local port (TIN_BASE), with a small fake tarball.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handle, memoryStore, type Deps } from '../cloud/platform.ts'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const SH = readFileSync(new URL('../cloud/install.sh', import.meta.url), 'utf8')

function fakeTgz(version: string): Buffer {
  const d = mkdtempSync(join(tmpdir(), 'tin-tgz-'))
  mkdirSync(join(d, 'tin/bin'), { recursive: true })
  writeFileSync(join(d, 'tin/bin/tin'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)})\n`, { mode: 0o755 })
  writeFileSync(join(d, 'tin/package.json'), '{"type":"module"}\n')
  return execFileSync('tar', ['-czf', '-', '-C', d, 'tin'])
}

async function serve(store: ReturnType<typeof memoryStore>) {
  const deps: Deps = { store, sealKey: 'k'.repeat(40), runtime: { id: 'r', modules: {} }, installSh: SH, loader: () => ({ fetch: async () => new Response('') }) }
  const srv = createServer(async (req, res) => {
    const r = await handle(new Request(`https://tin.ad${req.url}`), deps)
    res.writeHead(r.status, Object.fromEntries(r.headers))
    res.end(Buffer.from(await r.arrayBuffer()))
  })
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok))
  return { base: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => { srv.closeAllConnections(); srv.close() } }
}

function publish(store: ReturnType<typeof memoryStore>, version: string, latest = true, corrupt = false) {
  const tgz = fakeTgz(version)
  const file = `tin-${version}.tgz`
  const sha = createHash('sha256').update(tgz).digest('hex')
  store.cli.set(file, corrupt ? new Uint8Array(Buffer.concat([tgz, Buffer.from('x')])) : new Uint8Array(tgz))
  const m = new TextEncoder().encode(`version=${version}\nfile=${file}\nsha256=${sha}\ncommit=abc\nnode=>=24\n`)
  store.cli.set(`${version}.txt`, m)
  if (latest) store.cli.set('latest.txt', m)
}

// Async: the server answering curl runs in this same process, so a sync spawn would deadlock.
function run(base: string, dir: string, env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const p = spawn('bash', ['-c', `curl -fsSL ${base}/install.sh | bash`], { env: { ...process.env, TIN_BASE: base, TIN_DIR: dir, ...env } })
    let stdout = '', stderr = ''
    p.stdout.on('data', (b) => (stdout += b))
    p.stderr.on('data', (b) => (stderr += b))
    p.on('close', (status) => done({ status, stdout, stderr }))
  })
}

test('install.sh: installs, links ~/.tin/bin/tin, prints PATH; rerun updates; TIN_VERSION pins', async () => {
  const store = memoryStore()
  publish(store, '0.1.0-aaaaaaa')
  const s = await serve(store)
  try {
    const dir = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
    const r = await run(s.base, dir)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /installed tin 0\.1\.0-aaaaaaa/)
    assert.match(r.stdout, /export PATH=".*\.tin\/bin:\$PATH"/)
    assert.equal(execFileSync(join(dir, 'bin/tin'), { encoding: 'utf8' }).trim(), '0.1.0-aaaaaaa')
    publish(store, '0.1.0-bbbbbbb')
    assert.equal((await run(s.base, dir)).status, 0)
    assert.equal(execFileSync(join(dir, 'bin/tin'), { encoding: 'utf8' }).trim(), '0.1.0-bbbbbbb')
    assert.match(readlinkSync(join(dir, 'current')), /0\.1\.0-bbbbbbb$/)
    const pinned = await run(s.base, dir, { TIN_VERSION: '0.1.0-aaaaaaa' })
    assert.equal(pinned.status, 0, pinned.stderr)
    assert.equal(execFileSync(join(dir, 'bin/tin'), { encoding: 'utf8' }).trim(), '0.1.0-aaaaaaa')
  } finally { s.close() }
})

test('install.sh refuses a checksum mismatch, an unknown version and a hostile TIN_VERSION, installing nothing', async () => {
  const store = memoryStore()
  publish(store, '0.1.0-ccccccc', true, true)
  const s = await serve(store)
  try {
    const dir = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
    const bad = await run(s.base, dir)
    assert.notEqual(bad.status, 0)
    assert.match(bad.stderr, /checksum mismatch/)
    assert.ok(!existsSync(join(dir, 'bin/tin')))
    assert.match((await run(s.base, dir, { TIN_VERSION: '9.9.9' })).stderr, /no such version/)
    assert.match((await run(s.base, dir, { TIN_VERSION: '../x' })).stderr, /letters, digits/)
  } finally { s.close() }
})

test('tin.ad serves install.sh and cli files with the right types; nothing else under /cli', async () => {
  const store = memoryStore()
  publish(store, '0.1.0-ddddddd')
  const s = await serve(store)
  try {
    const sh = await fetch(`${s.base}/install.sh`)
    assert.match(sh.headers.get('content-type')!, /shellscript/)
    assert.equal(await sh.text(), SH)
    assert.equal((await fetch(`${s.base}/cli/tin-0.1.0-ddddddd.tgz`)).headers.get('content-type'), 'application/gzip')
    assert.equal((await fetch(`${s.base}/cli/nope.tgz`)).status, 404)
    assert.equal((await fetch(`${s.base}/cli/x.js`, { redirect: 'manual' })).status, 301)
  } finally { s.close() }
})

test('install.sh puts the native tinc in ~/.tin/bin/tinc when the manifest has one for this machine; a bad one is skipped, tin stays', async () => {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux'
  const arch = process.arch === 'x64' ? 'x64' : 'arm64'
  const tincTgz = (body: string) => {
    const d = mkdtempSync(join(tmpdir(), 'tinc-tgz-'))
    writeFileSync(join(d, 'tinc'), `#!/bin/sh\necho "${body}"\n`, { mode: 0o755 })
    return execFileSync('tar', ['-czf', '-', '-C', d, 'tinc'])
  }
  for (const corrupt of [false, true]) {
    const store = memoryStore()
    const version = corrupt ? '0.1.0-fffffff' : '0.1.0-eeeeeee'
    publish(store, version)
    const t = tincTgz('tinc 0.1.0')
    const tfile = `tinc-${version}-${os}-${arch}.tgz`
    store.cli.set(tfile, new Uint8Array(t))
    const sha = createHash('sha256').update(corrupt ? Buffer.from('other') : t).digest('hex')
    const m = new TextDecoder().decode(store.cli.get('latest.txt')!) + `tinc_${os}-${arch}=${tfile} ${sha}\n`
    store.cli.set('latest.txt', new TextEncoder().encode(m))
    const s = await serve(store)
    try {
      const dir = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
      const r = await run(s.base, dir, { TIN_NODE: '1' })
      assert.equal(r.status, 0, r.stderr)
      assert.equal(execFileSync(join(dir, 'bin/tin'), { encoding: 'utf8' }).trim(), version)
      if (corrupt) {
        assert.match(r.stderr, /skipped tinc/)
        assert.ok(!existsSync(join(dir, 'bin/tinc')))
      } else {
        assert.match(r.stdout, /installed tinc/)
        assert.equal(execFileSync(join(dir, 'bin/tinc'), { encoding: 'utf8' }).trim(), 'tinc 0.1.0')
        const skip = await run(s.base, join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin'), { TIN_NODE: '1', TIN_TINC: '0' })
        assert.doesNotMatch(skip.stdout, /tinc/)
      }
    } finally { s.close() }
  }
})

test('install.sh without Node: tinc (checksum-checked) as the native tin (~/.tin/bin/tin runs it with TINC_AS=tin) and the native_tools script it runs; no tinc published = the Node message', async () => {
  const store = memoryStore()
  const version = '0.1.0-eeeeeee'
  const d = mkdtempSync(join(tmpdir(), 'tin-tinc-'))
  writeFileSync(join(d, 'tinc'), '#!/bin/sh\nif [ "$TINC_AS" = tin ]; then echo "0.1.0 $*${TIN_WASM2C:+ w2c=$TIN_WASM2C}"; else echo "tinc 0.1.0"; fi\n', { mode: 0o755 })
  const tgz = execFileSync('tar', ['-czf', '-', '-C', d, 'tinc'])
  const tools = Buffer.from('#!/bin/sh\necho "toolchain into $TIN_HOME" >&2\nmkdir -p "$TIN_HOME/wabt-1.0.42/bin"\nprintf "#!/bin/sh\\n" > "$TIN_HOME/wabt-1.0.42/bin/wasm2c"; chmod +x "$TIN_HOME/wabt-1.0.42/bin/wasm2c"\n')
  const os = process.platform === 'darwin' ? 'darwin' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
  store.cli.set(`tinc-${version}-${os}-${arch}.tgz`, new Uint8Array(tgz))
  store.cli.set(`install-native-${version}.sh`, new Uint8Array(tools))
  const manifest = `version=${version}\nfile=tin-${version}.tgz\nsha256=00\ncommit=abc\nnode=>=24\ntinc_${os}-${arch}=tinc-${version}-${os}-${arch}.tgz ${sha(tgz)}\nnative_tools=install-native-${version}.sh ${sha(tools)}\n`
  store.cli.set('latest.txt', new TextEncoder().encode(manifest))
  const s = await serve(store)
  try {
    assert.equal((await fetch(`${s.base}/cli/install-native-${version}.sh`)).headers.get('content-type'), 'text/x-shellscript; charset=utf-8')
    const dir = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
    const r = await run(s.base, dir, { TIN_NODE: '0' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /installed tin 0\.1\.0-eeeeeee \(native, no Node: new, build, check, run, fmt, caps, tools\)[^]*note: tin test, serve, deploy and the package commands need Node 24/)
    assert.ok(existsSync(join(dir, 'bin/tinc')))
    const env0 = { ...process.env }; delete env0.TIN_WASM2C; delete env0.TIN_MBEDTLS
    const cc = existsSync('/usr/bin/cc') || !!process.env.CC
    // the toolchain went into TIN_DIR, not ~/.tin: the launcher points tinc at it (found on the fleet run, Thor, 2026-11-20)
    const w2c = cc ? ` w2c=${dir}/wabt-1.0.42/bin/wasm2c` : ''
    assert.equal(execFileSync(join(dir, 'bin/tin'), ['--version', 'a b'], { env: env0 }).toString(), `0.1.0 --version a b${w2c}\n`, 'bin/tin is tinc as tin, arguments passed through')
    if (cc) {
      assert.match(r.stderr, /toolchain into /)
      assert.ok(existsSync(join(dir, 'wabt-1.0.42/bin')))
    }
    // TIN_NATIVE=0: tinc only
    const dir2 = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
    const r2 = await run(s.base, dir2, { TIN_NODE: '0', TIN_NATIVE: '0' })
    assert.equal(r2.status, 0)
    assert.ok(!existsSync(join(dir2, 'wabt-1.0.42')))
    // no tinc for this machine: the Node message, nothing installed
    store.cli.set('latest.txt', new TextEncoder().encode(`version=${version}\nfile=tin-${version}.tgz\nsha256=00\ncommit=abc\nnode=>=24\n`))
    const r3 = await run(s.base, join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin'), { TIN_NODE: '0' })
    assert.equal(r3.status, 1)
    assert.match(r3.stderr, /tin needs Node\.js 24 or newer/)
  } finally {
    s.close()
  }
})

test('install.sh by default: tin is the native tinc, even with Node here; what it lacks (an older tinc: tin test and the run flags too) goes to the Node tin beside it, and a replay never runs live', async () => {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const store = memoryStore()
  const version = '0.1.0-ddddddd'
  publish(store, version)
  const d = mkdtempSync(join(tmpdir(), 'tin-default-'))
  writeFileSync(join(d, 'tinc'), '#!/bin/sh\nif [ "$TINC_AS" = tin ]; then echo "native $*"; else echo "tinc 0.1.0"; fi\n', { mode: 0o755 })
  const tgz = execFileSync('tar', ['-czf', '-', '-C', d, 'tinc'])
  const file = `tinc-${version}-${os}-${arch}.tgz`
  store.cli.set(file, new Uint8Array(tgz))
  const m = new TextDecoder().decode(store.cli.get('latest.txt')!) + `tinc_${os}-${arch}=${file} ${createHash('sha256').update(tgz).digest('hex')}\n`
  store.cli.set('latest.txt', new TextEncoder().encode(m))
  const s = await serve(store)
  try {
    const dir = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
    const r = await run(s.base, dir, { TIN_NATIVE: '0' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /installed tin 0\.1\.0-ddddddd \(native: new, build, check, run, fmt, caps, tools\)[^]*use the Node tin installed beside it/)
    const tin = (...a: string[]) => execFileSync(join(dir, 'bin/tin'), a, { encoding: 'utf8' }).trim()
    assert.equal(tin('run', 'a.tin'), 'native run a.tin')
    assert.equal(tin('check', 'a.tin'), 'native check a.tin')
    assert.equal(tin('run', 'a.tin', '--', '--replay'), 'native run a.tin -- --replay', 'after -- the flag is the program’s')
    // the fake Node tin prints its version for anything
    // this tinc's help names no run flags (an older one): they are never passed to the program, or run live
    for (const a of [['test', 'a.tin'], ['serve', 'a.tin'], ['deploy', 'a.tin'], ['run', 'a.tin', '--replay', 't.json'], ['run', 'a.tin', '--record', 't.json'], ['run', 'a.tin', '--yes'], ['run', 'a.tin', '--trace'], ['run', 'a.tin', '--watch'], ['build', 'a.tin', '--target', 'cloudflare']]) assert.equal(tin(...a), version, a.join(' '))
    // native only: what needs Node is never run live
    const alone = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
    assert.equal((await run(s.base, alone, { TIN_NODE: '0', TIN_NATIVE: '0' })).status, 0)
    assert.throws(() => execFileSync(join(alone, 'bin/tin'), ['run', 'a.tin', '--replay', 't.json'], { stdio: 'pipe' }), /needs Node\.js 24/)
    assert.equal(execFileSync(join(alone, 'bin/tin'), ['test', 'a.tin'], { encoding: 'utf8' }).trim(), 'native test a.tin', 'tinc says itself that it needs Node')
  } finally { s.close() }
})

test('install.sh: a tinc that does tin test, serve, model, --watch and the run flags (not the newer commands) gets them; --console, audio and test --target still go to Node, and without Node are never run', async () => {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const store = memoryStore()
  const version = '0.1.0-9999999'
  publish(store, version)
  const d = mkdtempSync(join(tmpdir(), 'tin-flags-'))
  writeFileSync(join(d, 'tinc'), '#!/bin/sh\nif [ "$1" = help ]; then echo "  run: --yes  --trace  --record <tape>  --replay <tape>"; echo "  tinc test [file | dir]"; echo "  tinc model ls | pull | serve | stop [tin:2b]"; echo "  tinc serve <file.tin>"; echo "  tinc run | test | check --watch"; elif [ "$TINC_AS" = tin ]; then echo "native $*"; else echo "tinc 0.1.0"; fi\n', { mode: 0o755 })
  const tgz = execFileSync('tar', ['-czf', '-', '-C', d, 'tinc'])
  const file = `tinc-${version}-${os}-${arch}.tgz`
  store.cli.set(file, new Uint8Array(tgz))
  store.cli.set('latest.txt', new TextEncoder().encode(new TextDecoder().decode(store.cli.get('latest.txt')!) + `tinc_${os}-${arch}=${file} ${createHash('sha256').update(tgz).digest('hex')}\n`))
  const s = await serve(store)
  try {
    for (const node of [{}, { TIN_NODE: '0' }]) {
      const dir = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
      assert.equal((await run(s.base, dir, { TIN_NATIVE: '0', ...node })).status, 0)
      const tin = (...a: string[]) => execFileSync(join(dir, 'bin/tin'), a, { encoding: 'utf8', stdio: 'pipe' }).trim()
      for (const a of [['run', 'a.tin', '--yes'], ['run', 'a.tin', '--trace'], ['run', 'a.tin', '--record', 't.json'], ['run', 'a.tin', '--replay', 't.json'], ['run', 'a.tin', '--', '--console']]) assert.equal(tin(...a), `native ${a.join(' ')}`)
      for (const a of [['test'], ['test', 'a.tin', '--yes'], ['test', '--filter', 'x'], ['test', 'a.tin', '--replay', 't.json']]) assert.equal(tin(...a), `native ${a.join(' ')}`)
      assert.equal(tin('model', 'serve'), 'native model serve')
      assert.equal(tin('serve', 'a.tin', '--port', '0'), 'native serve a.tin --port 0')
      for (const a of [['run', 'a.tin', '--watch'], ['test', '--watch'], ['check', 'a.tin', '--watch']]) assert.equal(tin(...a), `native ${a.join(' ')}`)
      for (const flag of ['--target']) {
        if ('TIN_NODE' in node) assert.throws(() => tin('test', 'a.tin', flag), /tin test --(watch|target) needs Node\.js 24/, flag)
        else assert.equal(tin('test', 'a.tin', flag), version, flag)
      }
      for (const flag of ['--console', '--mic', '--speaker']) {
        if ('TIN_NODE' in node) assert.throws(() => tin('run', 'a.tin', flag), /needs Node\.js 24/, flag)
        else assert.equal(tin('run', 'a.tin', flag), version, flag)
      }
    }
  } finally { s.close() }
})

test('install.sh with the tinc built from compiler/tinc.tin (its help, as written there): every command it has runs natively, and the messages name only what still needs Node', async () => {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const store = memoryStore()
  const version = '0.1.0-8888888'
  publish(store, version)
  // the usage text as tinc prints it when run as tinc: the installer reads abilities from it
  const source = readFileSync(new URL('../compiler/tinc.tin', import.meta.url), 'utf8')
  const usage = source.slice(source.indexOf('fn usage(): string => join(['), source.indexOf('], "\\n")', source.indexOf('fn usage(): string')))
  const help = [...usage.matchAll(/^  "(  .*)",$/gm)].map((m) => m[1].replaceAll('{me()}', 'tinc').replaceAll('\\"', '"'))
  assert.ok(help.length > 20, 'the usage lines were read from compiler/tinc.tin')
  const d = mkdtempSync(join(tmpdir(), 'tin-now-'))
  writeFileSync(join(d, 'help.txt'), help.join('\n') + '\n')
  writeFileSync(join(d, 'tinc'), '#!/bin/sh\nif [ "$1" = help ] && [ "$#" = 1 ]; then cat "' + join(d, 'help.txt') + '"; elif [ "$TINC_AS" = tin ]; then echo "native $*"; else echo "tinc 0.1.0"; fi\n', { mode: 0o755 })
  const tgz = execFileSync('tar', ['-czf', '-', '-C', d, 'tinc'])
  const file = `tinc-${version}-${os}-${arch}.tgz`
  store.cli.set(file, new Uint8Array(tgz))
  store.cli.set('latest.txt', new TextEncoder().encode(new TextDecoder().decode(store.cli.get('latest.txt')!) + `tinc_${os}-${arch}=${file} ${createHash('sha256').update(tgz).digest('hex')}\n`))
  const s = await serve(store)
  const native = ['new', 'build', 'check', 'run', 'test', 'serve', 'fmt', 'fix', 'caps', 'tools', 'doc', 'mcp', 'repl', 'lsp', 'analyze', 'mesh', 'model', 'deploy', 'ls', 'logs', 'undeploy', 'rm', 'secrets', 'login', 'logout', 'whoami', 'add', 'install', 'remove', 'why', 'outdated', 'update', 'search', 'info', 'publish', 'yank', 'version', 'help']
  const flagged = [['run', 'a.tin', '--console'], ['test', 'a.tin', '--console'], ['serve', 'a.tin', '--console'], ['test', 'a.tin', '--target', 'wasi'], ['repl', '--yes'], ['deploy', 'a.tin', '--target', 'vercel'], ['deploy', 'a.tin', '--target=vercel'], ['build', 'a.tin', '--target', 'cloudflare']]
  const nodeOnly = ['requests', 'traces', 'metrics', 'robots', 'register']
  try {
    for (const node of [{}, { TIN_NODE: '0' }]) {
      const dir = join(mkdtempSync(join(tmpdir(), 'tin-home-')), '.tin')
      const r = await run(s.base, dir, { TIN_NATIVE: '0', ...node })
      assert.equal(r.status, 0, r.stderr)
      const alone = 'TIN_NODE' in node
      assert.ok(r.stdout.includes(`installed tin ${version} (${alone ? 'native, no Node' : 'native'}: new, build, check, run, test, fmt, caps, tools, model, serve, fix, doc, mcp, repl, lsp, mesh, deploy (tin.ad), the package commands)`), r.stdout)
      assert.doesNotMatch(r.stdout, /note: |use the Node tin installed beside it/, 'nothing this tinc has is listed as missing')
      assert.match(r.stdout, alone ? /Node 24 is needed for agents with code: true, robot camera images and voice agents on gemini-live or bedrock-sonic, and for --console, --target.*register/ : /the Node tin installed beside it takes --console, --target.*register\nit also runs agents with code: true.*hand them to it/)
      const tin = (...a: string[]) => execFileSync(join(dir, 'bin/tin'), a, { encoding: 'utf8', stdio: 'pipe' }).trim()
      for (const c of native) assert.equal(tin(c, 'a'), `native ${c} a`, c)
      // --mic and --speaker: this tinc takes them (its help says so), so voice programs run natively
      for (const a of [['build', 'a.tin', '--target', 'wasi'], ['build', 'a.tin', '--native'], ['test', '--watch'], ['run', 'a.tin', '--replay', 't.json'], ['run', 'a.tin', '--', '--console'], ['mcp', 'a.tin', '--yes'], ['run', 'a.tin', '--mic', 'x.wav'], ['run', 'a.tin', '--speaker', 'x.wav']]) assert.equal(tin(...a), `native ${a.join(' ')}`)
      for (const a of flagged) {
        if (alone) assert.throws(() => tin(...a), /needs Node\.js 24/, a.join(' '))
        else assert.equal(tin(...a), version, a.join(' '))
      }
      // without Node, tinc itself says what it lacks
      for (const c of nodeOnly) assert.equal(tin(c), alone ? `native ${c}` : version, c)
    }
  } finally { s.close() }
})

// The installed launcher with the real native tinc and the real Node tin beside it (nothing is downloaded but from the
// server on 127.0.0.1): what only the Node tin can run goes to it, and nothing else does. import js and import py run
// natively (src/wasi-interop.ts), with the same output.
test('install.sh: code: true and a gemini-live voice program run through the installed tin (handed to the Node tin before anything runs), voice on mock, import js and import py natively; without Node one line says what is needed', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const os = process.platform === 'darwin' ? 'darwin' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const t = nativeTinc()
  const store = memoryStore()
  const version = '0.1.0-7777777'
  // the Node tin as published (bin and src of these sources) and the native tinc built from them
  const pack = mkdtempSync(join(tmpdir(), 'tin-real-'))
  mkdirSync(join(pack, 'tin'))
  for (const p of ['bin', 'src', 'package.json']) cpSync(join(root, p), join(pack, 'tin', p), { recursive: true })
  const tgz = execFileSync('tar', ['-czf', '-', '-C', pack, 'tin'], { maxBuffer: 64 << 20 })
  const tincTgz = execFileSync('tar', ['-czf', '-', '-C', dirname(t.exe), 'tinc'], { maxBuffer: 64 << 20 })
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
  store.cli.set(`tin-${version}.tgz`, new Uint8Array(tgz))
  store.cli.set(`tinc-${version}-${os}-${arch}.tgz`, new Uint8Array(tincTgz))
  store.cli.set('latest.txt', new TextEncoder().encode(`version=${version}\nfile=tin-${version}.tgz\nsha256=${sha(tgz)}\ncommit=abc\nnode=>=24\ntinc_${os}-${arch}=tinc-${version}-${os}-${arch}.tgz ${sha(tincTgz)}\n`))
  const s = await serve(store)
  try {
    const home = mkdtempSync(join(tmpdir(), 'tin-home-'))
    const withNode = join(home, 'with'), alone = join(home, 'alone')
    const first = await run(s.base, withNode, { TIN_NATIVE: '0' })
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /it also runs agents with code: true, robot camera images and voice agents on gemini-live or bedrock-sonic: tin run, test, serve and mcp hand them to it/)
    assert.equal((await run(s.base, alone, { TIN_NATIVE: '0', TIN_NODE: '0' })).status, 0)

    const dir = mkdtempSync(join(tmpdir(), 'tin-kinds-'))
    const voice = readFileSync(join(root, 'examples/agents/13-voice.tin'), 'utf8')
    const guarded = '/// Wipe.\nguarded tool fn wipe(): string => "wiped"\n'
    const files: Record<string, string> = {
      'voice.tin': voice,
      'x.mjs': 'export const twice = (n) => n * 2\n',
      'js.tin': 'import js "./x.mjs" { extern fn twice(n: int): int }\n' + guarded + 'fn main() {\n  print(twice(21))\n  match approve wipe() { Ok(s) => print(s), Err(e) => print(e) }\n}\n',
      'py.tin': 'import py "math" { extern fn sqrt(x: float): float }\nfn main() { print(sqrt(16.0)) }\n',
      'code.tin': '/// Add two integers.\ntool fn add(a: int, b: int): int => a + b\nagent A {\n  model: "mock"\n  code: true\n  tools: [add]\n}\nfn main() { print(A("add 2 and 3")) }\n',
      'proj/a_ok.tin': 'test "native could run this" { assert(appendFile("ran.log", "a;").isOk()) }\n',
      'proj/b_voice.tin': voice.replace('fn main() {', 'test "voice file" { assert(appendFile("ran.log", "b;").isOk()) }\nfn main() {'),
      'bad.tin': 'import js "./x.mjs" { extern fn twice(n: int): int }\nfn main() { let n: int = "no"\n  print(twice(n)) }\n',
      'exit3.tin': 'fn main() {\n  print("once")\n  exit(3)\n}\n',
      'panic.tin': 'fn main() { panic("boom") }\n',
      'voices.tin': 'voice agent V { model: "gemini-live:gemini-3.8-live" }\n',
      'ws.tin': 'voice agent V { model: "gemini-live:gemini-3.8-live" }\nserver S grants [net.listen(8080), model] {\n  ws "/v" = V\n}\n',
      'live.tin': 'voice agent V { model: "gemini-live:gemini-3.8-live" }\nfn main() {\n  let s = V.open()\n  s.stop()\n}\n',
      'quotes.tin': 'fn main() { let n: int = "use `tin run`" }\n',
    }
    mkdirSync(join(dir, 'proj'))
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
    const env = { ...t.env, HOME: mkdtempSync(join(tmpdir(), 'tin-run-home-')), PATH: `${dirname(process.execPath)}:${t.env.PATH}`, PWD: dir }
    const call = (exe: string, args: string[], e: Record<string, string> = env) => {
      const r = spawnSync(exe, args, { cwd: dir, env: e, encoding: 'utf8', input: '', timeout: 120000 })
      const timeless = (x: string) => x.replace(/\(\d+(\.\d+)? ms\)/g, '(T ms)')
      return { status: r.status, stdout: timeless(r.stdout), stderr: timeless(r.stderr) }
    }
    const tin = (...a: string[]) => call(join(withNode, 'bin/tin'), a)
    const node = (...a: string[]) => call(process.execPath, [join(root, 'bin/tin'), ...a])
    // the same output, status and approvals as the Node tin run directly
    const same = [['run', 'voice.tin'], ['run', 'voice.tin', '--trace'], ['run', 'js.tin'], ['run', 'js.tin', '--yes'], ['run', 'py.tin'], ['run', 'code.tin'], ['test', 'proj/b_voice.tin'], ['test', 'proj']]
    for (const a of same) {
      const want = node(...a)
      assert.equal(want.status, 0, `${a.join(' ')}: ${want.stderr}`)
      assert.deepEqual(tin(...a), want, a.join(' '))
    }
    assert.match(tin('run', 'js.tin').stdout, /^42\ndenied/)
    assert.match(tin('run', 'js.tin', '--yes').stdout, /^42\nwiped/)
    rmSync(join(dir, 'ran.log'), { force: true })
    assert.equal(tin('test', 'proj').status, 0)
    assert.equal(readFileSync(join(dir, 'ran.log'), 'utf8').split(';').sort().join(''), 'ab', 'each test of the project ran once')
    // without Node: one line naming what it needs, never "use `tin run`"; a voice agent on mock runs natively
    const bare = { ...env, PATH: t.env.PATH }
    for (const a of [['run', 'voice.tin'], ['run', 'voice.tin', '--trace'], ['test', 'proj/b_voice.tin']]) assert.deepEqual(call(join(alone, 'bin/tin'), a, bare), node(...a), a.join(' '))
    for (const a of [['run', 'live.tin'], ['run', 'js.tin'], ['run', 'code.tin'], ['serve', 'voices.tin'], ['serve', 'ws.tin']]) {
      const r = call(join(alone, 'bin/tin'), a, bare)
      assert.notEqual(r.status, 0, a.join(' '))
      assert.equal(r.stderr.trimEnd().split('\n').length, 1, r.stderr)
      assert.match(r.stderr, a[1] === 'js.tin' ? /node is not on the PATH: .*needs Node\.js/ : /Node 24/, a.join(' '))
      assert.doesNotMatch(r.stderr + r.stdout, /use `tin run`/, a.join(' '))
    }
    // Python needs no Node
    assert.deepEqual(call(join(alone, 'bin/tin'), ['run', 'py.tin'], bare), node('run', 'py.tin'))
    // a server with an import js: served natively, and stopped when the tin that was started is stopped
    writeFileSync(join(dir, 'srv.tin'), 'import js "./x.mjs" { extern fn twice(n: int): int }\nserver S grants [net.listen(8080)] {\n  get "/" (req) => "ok"\n}\n')
    const p = spawn(join(withNode, 'bin/tin'), ['serve', 'srv.tin', '--port', '0'], { cwd: dir, env })
    let said = ''
    p.stdout.on('data', (b) => (said += b)); p.stderr.on('data', (b) => (said += b))
    const wait = async (ok: () => boolean | Promise<boolean>) => { for (let i = 0; i < 600; i++) { if (await ok()) return true; await new Promise((r) => setTimeout(r, 100)) } return false }
    try {
      assert.ok(await wait(() => /http:\/\/(127\.0\.0\.1|localhost):\d+/.test(said)), said)
      const url = /http:\/\/(127\.0\.0\.1|localhost):\d+/.exec(said)![0].replace('localhost', '127.0.0.1')
      assert.equal(await (await fetch(url + '/', { headers: { connection: 'close' } })).text(), 'ok')
      p.kill('SIGTERM')
      assert.ok(await wait(() => fetch(url + '/', { headers: { connection: 'close' } }).then(() => false, () => true)), 'the Node server stopped with its parent')
    } finally { p.kill('SIGKILL') }
    // never handed on: an ordinary compile error, a panic, and a program's own exit status 3
    writeFileSync(join(withNode, 'current/bin/tin'), 'console.log("HANDED OVER")\n')
    for (const [a, status] of [[['run', 'bad.tin'], 1], [['check', 'bad.tin'], 1], [['run', 'quotes.tin'], 1], [['serve', 'quotes.tin'], 1], [['run', 'panic.tin'], 1], [['run', 'exit3.tin'], 3], [['test', 'bad.tin'], 1]] as [string[], number][]) {
      const r = tin(...a)
      assert.doesNotMatch(r.stdout, /HANDED OVER/, a.join(' '))
      assert.equal(r.status === 0, false, `${a.join(' ')}: ${r.stderr}`)
      if (status === 3) assert.deepEqual([r.status, r.stdout], [3, 'once\n'])
    }
  } finally { s.close() }
})
