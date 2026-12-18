// npm run parity:linux — the --cross Linux executables, run on Linux. Every example with a main (the parity:nojs set)
// is built with `tin build --native --cross linux-arm64` and `--cross linux-x64`, run on a Linux machine, and
// compared with `tin run` here (stdout, stderr, exit status). stdin is empty and no keys are set: agents use the mock.
//
// Where it runs the binaries:
//   - on Linux itself: directly (the other architecture through qemu-<arch> if it is installed, else skipped)
//   - on a Mac: in a Lima VM (TIN_LIMA, default "tinlinux"; limactl on PATH or ~/.local/lima/bin). No sudo needed:
//       curl -fsSL https://github.com/lima-vm/lima/releases/download/v2.3.0/lima-2.3.0-Darwin-arm64.tar.gz | tar xz -C ~/.local/lima
//       limactl start --name=tinlinux --vm-type=vz template:ubuntu ; limactl shell tinlinux sudo apt-get install -y qemu-user
//     x86-64 binaries then run under qemu-x86_64 in the arm64 VM (user-mode emulation, said so in the output).
// Needs zig for --cross (TIN_ZIG, zig on PATH, or pip install ziglang). Flags: --only arm64|x64, --keep (print the work dir),
// --tinc <path>: build the executables with that tinc (the Tin compiler written in Tin) instead of tin; still compared with tin run.
import './offline-mesh.mjs' // first: no program run from here reaches a real mesh
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { arch, homedir, platform, tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const tin = join(root, 'bin/tin')
const builder = process.argv.includes('--tinc') ? process.argv[process.argv.indexOf('--tinc') + 1] : tin
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined
const targets = ['arm64', 'x64'].filter((t) => !only || t === only)
const dir = mkdtempSync(join(tmpdir(), 'tin-linux-'))
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]))
const files = walk(join(root, 'examples')).filter((f) => f.endsWith('.tin') && !/\.fails\.|05-claude|hello-native|\/modules\/|\/packages\//.test(f) && /fn main\(/.test(readFileSync(f, 'utf8')))
const env = { ...process.env, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', AWS_BEARER_TOKEN_BEDROCK: '', TIN_MODEL: '' }
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', input: '', env, timeout: 60_000, maxBuffer: 1 << 26, ...opts })

// where Linux is
const onLinux = platform() === 'linux'
const limactl = [process.env.LIMACTL, 'limactl', join(homedir(), '.local/lima/bin/limactl')].find((p) => p && run(p, ['--version']).status === 0)
const vm = process.env.TIN_LIMA ?? 'tinlinux'
if (!onLinux && !limactl) {
  console.error('parity:linux needs Linux: run it on a Linux machine, or install Lima (see the top of scripts/linux-parity.mjs)')
  process.exit(2)
}
// the Linux shell gets the same: its executables stay off any real mesh
const offline = 'unset TIN_MESH_CONNECT ZENOH_CONNECT TIN_MESH_LISTEN ZENOH_LISTEN TIN_MESH_STRANDS_CONNECT TIN_MESH_STRANDS_LISTEN; export TIN_MESH_SCOUTING=off; '
const linux = (script) => (onLinux ? run('sh', ['-c', offline + script], { timeout: 1_800_000 }) : run(limactl, ['shell', vm, 'sh', '-c', offline + script], { timeout: 1_800_000 }))
const hostArch = onLinux ? (arch() === 'arm64' ? 'arm64' : 'x64') : linux('uname -m').stdout.trim() === 'aarch64' ? 'arm64' : 'x64'
const qemu = { arm64: 'qemu-aarch64', x64: 'qemu-x86_64' }
const how = {}
for (const t of targets) {
  if (t === hostArch) how[t] = ''
  else if (linux(`command -v ${qemu[t]}`).status === 0) how[t] = qemu[t] + ' '
  else how[t] = null
}

// build everything here, then run it all there in one go
const want = new Map()
const plan = []
const tally = { same: 0, differs: 0, refused: 0, random: 0, skipped: 0 }
mkdirSync(join(dir, 'bin'))
for (const [i, f] of files.entries()) {
  const rel = f.slice(root.length)
  const a = run(tin, ['run', f])
  if (run(tin, ['run', f]).stdout !== a.stdout) {
    tally.random++
    console.log(`random          ${rel}`)
    continue
  }
  want.set(i, a)
  for (const t of targets) {
    if (how[t] === null) {
      tally.skipped++
      continue
    }
    const out = join(dir, 'bin', `${i}-${t}`)
    // a build gets 10 minutes (a big program compiles for a minute and more on a loaded machine); a run gets 60 s
    const b = run(builder, ['build', f, '--native', '--cross', `linux-${t}`, '-o', out], { timeout: 600_000 })
    if (b.status !== 0) {
      tally.refused++
      console.log(`refused  ${t.padEnd(6)} ${rel}: ${b.error ? `the build did not finish (${b.error.message})` : (b.stderr.split('\n').find((l) => l.trim()) ?? '').replace(/^.*?: /, '').slice(0, 110)}`)
      continue
    }
    plan.push({ i, t, rel })
  }
}
const script = plan.map(({ i, t }) => `${how[t]}./bin/${i}-${t} </dev/null >out/${i}-${t}.out 2>out/${i}-${t}.err; echo $? >out/${i}-${t}.status`).join('\n')
writeFileSync(join(dir, 'run.sh'), `cd "$(dirname "$0")"\nmkdir -p out\n${script}\n`)
const there = onLinux ? dir : `/tmp/${dir.split('/').pop()}`
if (!onLinux) {
  run('tar', ['czf', join(dir, '..', 'tin-linux.tgz'), '-C', dir, 'bin', 'run.sh'])
  if (run(limactl, ['copy', join(dir, '..', 'tin-linux.tgz'), `${vm}:/tmp/tin-linux.tgz`]).status !== 0) throw new Error(`limactl copy to ${vm} failed`)
  linux(`rm -rf ${there} && mkdir -p ${there} && tar xzf /tmp/tin-linux.tgz -C ${there}`)
}
const ran = linux(`sh ${there}/run.sh; uname -srm; . /etc/os-release; echo "$PRETTY_NAME"`)
const where = ran.stdout.trim().split('\n').slice(-2).join(', ')
const read = (name) => (onLinux ? readFileSync(join(dir, 'out', name), 'utf8') : linux(`cat ${there}/out/${name}`).stdout)
// one read of everything (a shell per file is slow through limactl)
const all = onLinux ? undefined : linux(`cd ${there}/out && for f in *; do printf '\\036%s\\037' "$f"; cat "$f"; done`).stdout
const outputs = new Map()
if (all) for (const part of all.split('\x1e').slice(1)) { const k = part.indexOf('\x1f'); outputs.set(part.slice(0, k), part.slice(k + 1)) }
const get = (name) => (all ? outputs.get(name) ?? '' : read(name))
for (const { i, t, rel } of plan) {
  const w = want.get(i)
  const out = get(`${i}-${t}.out`), err = get(`${i}-${t}.err`), status = Number(get(`${i}-${t}.status`).trim())
  const ok = out === w.stdout && err === w.stderr && status === w.status
  tally[ok ? 'same' : 'differs']++
  if (!ok) console.log(`differs  ${t.padEnd(6)} ${rel}${out !== w.stdout ? ' (stdout)' : err !== w.stderr ? ' (stderr)' : ` (status ${status}, want ${w.status})`}`)
}
const runners = targets.map((t) => `linux-${t}: ${how[t] === null ? 'not run (no ' + qemu[t] + ')' : how[t] ? 'under ' + qemu[t] + ' (user-mode emulation)' : 'directly'}`).join('; ')
console.log(`\nbuilt by ${builder === tin ? 'tin' : `tinc (${builder})`}; on ${where} (${onLinux ? 'this machine' : `Lima VM ${vm}`}); ${runners}`)
console.log(`${files.length} programs × ${targets.length} targets: ${tally.same} identical (stdout, stderr, status), ${tally.differs} differ, ${tally.refused} refused at build time, ${tally.random} programs print something new on every run, ${tally.skipped} not run`)
if (process.argv.includes('--keep')) console.log(`work dir: ${dir}`)
process.exit(tally.differs ? 1 : 0)
