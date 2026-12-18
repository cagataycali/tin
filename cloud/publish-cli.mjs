#!/usr/bin/env node
// Publish the tin CLI to tin.ad (operator script): a gzipped `git archive` of origin/main — never the working tree —
// with only bin/, src/, package.json and README.md, checked for secrets, then stored in KV tin-bundles under cli/:
//   cli/tin-<version>.tgz        the tarball (version = package.json version + short commit, e.g. 0.1.0-54004c1)
//   cli/<version>.txt            its manifest: version=, file=, sha256=, commit=, node= (read by cloud/install.sh)
//   cli/latest.txt               the same manifest, for the newest publish
//   cli/tinc-<version>-<os>-<arch>.tgz   tinc, the Tin compiler written in Tin, as one native binary for this machine
//                                (tin build compiler/tinc.tin --native, from the same commit); manifest line
//                                tinc_<os>-<arch>=<file> <sha256>. Skipped with --no-tinc, or when this machine cannot build natively.
//   cli/tinc-<version>-linux-<arch>.tgz   the same for linux-arm64 and linux-x64 (static, musl), cross-built here with zig cc
//                                (tin build --native --cross; TIN_ZIG, zig on PATH, ~/.tiny/pypi's ziglang, or pip install ziglang).
//                                No zig (or any tinc build failing) stops the publish before anything is uploaded; --no-linux
//                                leaves Linux out on purpose. The manifest is checked by cloud/release-manifest.mjs first.
//   cli/wasm2c-1.0.42-linux-<arch>.tgz   a static wasm2c for those installs (scripts/build-wasm2c-linux.sh: zig, cmake, ninja), with wabt's LICENSE
//   cli/install-native-<version>.sh  scripts/install-native.sh from the same commit (wabt + Mbed TLS), for installs without Node
//                                (and cli/install-native.sh, the newest one, which `tin build --native` names when wasm2c is missing):
//                                manifest line native_tools=<file> <sha256>
// Every tinc fetches (packages, tin.ad), so it links Mbed TLS for its target: ~/.tin/mbedtls-<v>/<os>-<arch>, made by
// `sh scripts/install-native.sh tls` (and with CC="zig cc -target ..." TIN_TLS_TARGET=linux-... for Linux). A missing one
// fails the build and nothing is uploaded. Archives carry no extended attributes: GNU tar on Linux warns about macOS ones.
//   node cloud/publish-cli.mjs [--dry-run] [--no-tinc] [--no-linux] [--commit <sha on origin/main>]
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { manifestProblems } from './release-manifest.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const wrangler = process.env.WRANGLER ?? join(homedir(), '.npm-global/bin/wrangler')
const KV = '1d9551055b664b30b561307d5c16da82' // tin-bundles
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim()
const dry = process.argv.includes('--dry-run')
const noTinc = process.argv.includes('--no-tinc')
const noLinux = process.argv.includes('--no-linux')
const fail = (m) => { console.error(`publish-cli: refusing: ${m}; nothing was uploaded`); process.exit(1) }

// Linux tinc and the static wasm2c are cross-built with zig cc, cmake and ninja. Find them before building anything
// (0.1.0-e3d5a67 shipped Linux-less because zig was not on this shell's PATH): TIN_ZIG / PATH, then the pip venv at
// ~/.tiny/pypi (pip install ziglang cmake ninja), whose bin/ is put on PATH for the children.
if (!noTinc && !noLinux) {
  const has = (c) => spawnSync('sh', ['-c', `command -v ${c}`], { stdio: 'ignore' }).status === 0
  const venv = join(homedir(), '.tiny/pypi/bin')
  if (!(process.env.TIN_ZIG || has('zig'))) {
    const py = join(venv, 'python3')
    const z = existsSync(py) && spawnSync(py, ['-c', 'import ziglang,os;print(os.path.join(os.path.dirname(ziglang.__file__),"zig"))'], { encoding: 'utf8' }).stdout?.trim()
    if (z && existsSync(z)) process.env.TIN_ZIG = z
  }
  if (existsSync(venv)) process.env.PATH = `${process.env.PATH}:${venv}`
  const missing = [!(process.env.TIN_ZIG || has('zig')) && 'zig', !has(process.env.CMAKE ?? 'cmake') && 'cmake', !has(process.env.NINJA ?? 'ninja') && 'ninja'].filter(Boolean)
  if (missing.length) fail(`the Linux builds need ${missing.join(', ')} (TIN_ZIG / PATH, or ~/.tiny/pypi: pip install ziglang cmake ninja); pass --no-linux to publish without Linux on purpose`)
  console.log(`publish-cli: zig ${process.env.TIN_ZIG ?? 'on PATH'}`)
}

// a release is never built without HTTPS (TIN_TLS=0 is for bootstrap.sh on a bare machine)
delete process.env.TIN_TLS
/** A .tar.gz of files in a directory, with no extended attributes or AppleDouble files. */
const tarGz = (dir, ...names) => execFileSync('tar', ['--no-xattrs', '-czf', '-', '-C', dir, ...names], { maxBuffer: 64 << 20, env: { ...process.env, COPYFILE_DISABLE: '1' } })

git('fetch', '-q', 'origin', 'main')
// --commit <sha>: publish exactly that commit (docs:deploy passes its HEAD, so a push to main mid-deploy cannot make the CLI
// and the docs differ); it must be on origin/main. Default: origin/main.
const ci = process.argv.indexOf('--commit')
const commit = ci > 0 ? git('rev-parse', `${process.argv[ci + 1]}^{commit}`) : git('rev-parse', 'origin/main')
if (spawnSync('git', ['merge-base', '--is-ancestor', commit, 'origin/main'], { cwd: root }).status !== 0) {
  console.error(`publish-cli: refusing: ${commit.slice(0, 7)} is not on origin/main`); process.exit(1)
}
const short = commit.slice(0, 7)
const pkg = JSON.parse(git('show', `${commit}:package.json`))
const version = `${pkg.version}-${short}`
const file = `tin-${version}.tgz`
const tgz = execFileSync('git', ['archive', '--format=tar.gz', `--prefix=tin/`, commit, 'bin', 'src', 'package.json', 'README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'], { cwd: root, maxBuffer: 64 << 20 })

// Refuse to publish anything that looks like a credential (the OAuth client secret by value, if this machine has it).
const tar = gunzipSync(tgz).toString('latin1')
const secretFile = join(homedir(), '.tiny/secrets/tin-ad-github.env')
const oauth = existsSync(secretFile) ? /GITHUB_CLIENT_SECRET=([0-9a-f]{40})/.exec(readFileSync(secretFile, 'utf8'))?.[1] : undefined
const bad = [
  oauth && tar.includes(oauth) && 'the tin.ad OAuth client secret',
  /AKIA[0-9A-Z]{16}/.test(tar) && 'an AWS access key id',
  /ABSK[A-Za-z0-9+/=]{40,}/.test(tar) && 'a Bedrock API key',
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/.test(tar) && 'an OpenAI-style key',
  /\bgh[opsu]_[A-Za-z0-9]{36}/.test(tar) && 'a GitHub token',
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(tar) && 'a private key',
].filter(Boolean)
if (bad.length) { console.error(`publish-cli: refusing: the archive contains ${bad.join(', ')}`); process.exit(1) }

const sha256 = createHash('sha256').update(tgz).digest('hex')
let manifest = `version=${version}\nfile=${file}\nsha256=${sha256}\ncommit=${commit}\nnode=${pkg.engines?.node ?? '>=24'}\n`

// tinc for this machine, built from the same commit (a clean export, never the working tree)
const tincs = []
if (!noTinc) {
  const os = { darwin: 'darwin', linux: 'linux' }[process.platform]
  const arch = { arm64: 'arm64', x64: 'x64' }[process.arch]
  const src = mkdtempSync(join(tmpdir(), 'tin-publish-src-'))
  try {
    if (!os || !arch) throw new Error(`no tinc for ${process.platform}-${process.arch}`)
    execFileSync('sh', ['-c', `git -C "${root}" archive ${commit} | tar -x -C "${src}"`])
    mkdirSync(join(src, 'out'))
    execFileSync(process.execPath, [join(src, 'bin/tin'), 'build', 'compiler/tinc.tin', '--native', '-o', join(src, 'out/tinc')], { cwd: src, stdio: ['ignore', 'ignore', 'inherit'] })
    const v = execFileSync(join(src, 'out/tinc'), ['version'], { encoding: 'utf8' }).trim()
    const tfile = `tinc-${version}-${os}-${arch}.tgz`
    const tgzT = tarGz(join(src, 'out'), 'tinc')
    const tsha = createHash('sha256').update(tgzT).digest('hex')
    tincs.push({ file: tfile, tgz: tgzT })
    manifest += `tinc_${os}-${arch}=${tfile} ${tsha}\n`
    console.log(`${tfile}: ${tgzT.length} bytes (${v}), sha256 ${tsha}`)
    // Linux, from here: one static executable per CPU (run on Linux by npm run parity:linux -- --tinc)
    for (const t of noLinux ? [] : ['linux-arm64', 'linux-x64']) {
      if (t === `${os}-${arch}`) continue
      mkdirSync(join(src, 'out', t), { recursive: true })
      // (TIN_MBEDTLS names one directory, for this machine: a cross build finds its target's own in ~/.tin)
      const { TIN_MBEDTLS: _host, ...crossEnv } = process.env
      const b = spawnSync(process.execPath, [join(src, 'bin/tin'), 'build', 'compiler/tinc.tin', '--native', '--cross', t, '-o', join(src, 'out', t, 'tinc')], { cwd: src, encoding: 'utf8', env: crossEnv })
      // the docs say Linux works: a manifest without it must not ship silently (--no-linux leaves Linux out on purpose)
      if (b.status !== 0) throw new Error(`publish-cli: no tinc for ${t} (${(b.stderr || '').trim().split('\n')[0]}); fix it, or pass --no-linux`)
      const tf = `tinc-${version}-${t}.tgz`
      const tg = tarGz(join(src, 'out', t), 'tinc')
      const ts = createHash('sha256').update(tg).digest('hex')
      tincs.push({ file: tf, tgz: tg })
      manifest += `tinc_${t}=${tf} ${ts}\n`
      console.log(`${tf}: ${tg.length} bytes, sha256 ${ts}`)
    }
    // tinc without Node on Linux runs wasm2c: a static one (scripts/build-wasm2c-linux.sh, pinned in install-native.sh)
    const w = noLinux ? { status: 0 } : spawnSync('sh', [join(src, 'scripts/build-wasm2c-linux.sh'), join(src, 'out', 'w2c')], { cwd: src, encoding: 'utf8' })
    if (w.status !== 0) throw new Error(`no static wasm2c for Linux (${(w.stderr || '').trim().split('\n').pop()}); Linux installs without Node would not find it`)
    for (const a of noLinux ? [] : ['arm64', 'x64']) {
      const d = join(src, 'out', `w2c-${a}`)
      mkdirSync(d)
      writeFileSync(join(d, 'wasm2c'), readFileSync(join(src, 'out', 'w2c', `wasm2c-1.0.42-linux-${a}`)), { mode: 0o755 })
      writeFileSync(join(d, 'LICENSE'), readFileSync(join(src, 'out', 'w2c', 'wabt-LICENSE')))
      tincs.push({ file: `wasm2c-1.0.42-linux-${a}.tgz`, tgz: tarGz(d, 'wasm2c', 'LICENSE') })
      console.log(`wasm2c-1.0.42-linux-${a}.tgz: static wasm2c for Linux`)
    }
  } catch (e) {
    // never half a release: a manifest without the tinc lines the docs promise is not uploaded (--no-tinc / --no-linux opt out)
    fail(`${e.message.split('\n')[0].replace(/^publish-cli: /, '')}`)
  }
}
// the native toolchain script (wabt + Mbed TLS) from the same commit, for installs without Node (cloud/install.sh)
const nativeTools = execFileSync('git', ['show', `${commit}:scripts/install-native.sh`], { cwd: root, maxBuffer: 1 << 20 })
const nfile = `install-native-${version}.sh`
manifest += `native_tools=${nfile} ${createHash('sha256').update(nativeTools).digest('hex')}\n`
console.log(`${file}: ${tgz.length} bytes, sha256 ${sha256}`)
const problems = manifestProblems(manifest, { tinc: !noTinc, linux: !noLinux })
if (problems.length) fail(`the manifest is incomplete: ${problems.join('; ')}`)
if (dry) { console.log(manifest); process.exit(0) }
const dir = mkdtempSync(join(tmpdir(), 'tin-publish-'))
writeFileSync(join(dir, file), tgz)
writeFileSync(join(dir, 'manifest.txt'), manifest)
const put = (key, path) => execFileSync(wrangler, ['kv', 'key', 'put', '--namespace-id', KV, '--remote', `cli/${key}`, '--path', path], { stdio: 'inherit' })
put(file, join(dir, file))
for (const t of tincs) {
  writeFileSync(join(dir, t.file), t.tgz)
  put(t.file, join(dir, t.file))
}
writeFileSync(join(dir, nfile), nativeTools)
put(nfile, join(dir, nfile))
// the same script under a stable name, for the hints an installed tin prints (src/native.ts: no checkout there)
put('install-native.sh', join(dir, nfile))
put(`${version}.txt`, join(dir, 'manifest.txt'))
put('latest.txt', join(dir, 'manifest.txt'))
console.log(`published ${version}: curl -fsSL https://tin.ad/install.sh | bash`)
