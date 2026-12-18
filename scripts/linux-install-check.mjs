// npm run check:linux-install — the install without Node, on Linux, end to end, before anything is published.
// Builds here what publish-cli would publish (tinc for linux-arm64 and linux-x64 by tin build --cross, the static wasm2c of
// scripts/build-wasm2c-linux.sh, this checkout's install-native.sh and install.sh, a manifest naming them), serves them from
// the Linux machine itself, and runs `curl .../install.sh | sh` there with an empty HOME and PATH=/usr/bin:/bin (no node), then
// tinc run (hello, an HTTPS fetch), tinc build --target wasi and tinc check. x64 is not installed (the VM is arm64): its tinc and
// wasm2c run under qemu-x86_64 and must print what the arm64 ones print (version, the wasi bytes, the wasm2c C).
// Where: a Lima VM (TIN_LIMA, default "tinlinux"; see scripts/linux-parity.mjs) with curl, python3, cc and qemu-user.
// Needs zig (TIN_ZIG), cmake and ninja (CMAKE, NINJA) here. Prints the transcript; exit 1 when a step fails.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26, ...opts })
const must = (r, what) => { if (r.status !== 0) { console.error(`${what} failed:\n${r.stderr || r.stdout}`); process.exit(1) } return r }
const limactl = [process.env.LIMACTL, 'limactl', join(homedir(), '.local/lima/bin/limactl')].find((p) => p && run(p, ['--version']).status === 0)
if (!limactl) { console.error('check:linux-install needs a Lima VM (see scripts/linux-parity.mjs)'); process.exit(2) }
const vm = process.env.TIN_LIMA ?? 'tinlinux'
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const dir = mkdtempSync(join(tmpdir(), 'tin-linux-install-'))
const cli = join(dir, 'base/cli')
mkdirSync(cli, { recursive: true })
const version = 'check'
let manifest = `version=${version}\nfile=tin-${version}.tgz\nsha256=00\ncommit=check\nnode=>=24\n`
must(run('sh', [join(root, 'scripts/build-wasm2c-linux.sh'), join(dir, 'w2c')]), 'build-wasm2c-linux.sh')
for (const a of ['arm64', 'x64']) {
  const d = join(dir, a)
  mkdirSync(d)
  must(run(join(root, 'bin/tin'), ['build', 'compiler/tinc.tin', '--native', '--cross', `linux-${a}`, '-o', join(d, 'tinc')], { cwd: root }), `tin build tinc --cross linux-${a}`)
  must(run('tar', ['-czf', join(cli, `tinc-${version}-linux-${a}.tgz`), '-C', d, 'tinc']), 'tar')
  manifest += `tinc_linux-${a}=tinc-${version}-linux-${a}.tgz ${sha(join(cli, `tinc-${version}-linux-${a}.tgz`))}\n`
  const w = join(dir, `w2c-${a}`)
  mkdirSync(w)
  copyFileSync(join(dir, 'w2c', `wasm2c-1.0.42-linux-${a}`), join(w, 'wasm2c'))
  must(run('tar', ['-czf', join(cli, `wasm2c-1.0.42-linux-${a}.tgz`), '-C', w, 'wasm2c']), 'tar')
}
copyFileSync(join(root, 'scripts/install-native.sh'), join(cli, `install-native-${version}.sh`))
manifest += `native_tools=install-native-${version}.sh ${sha(join(cli, `install-native-${version}.sh`))}\n`
writeFileSync(join(cli, 'latest.txt'), manifest)
copyFileSync(join(root, 'cloud/install.sh'), join(dir, 'base/install.sh'))
writeFileSync(join(dir, 'hello.tin'), 'fn main() {\n  print("hi {1 + 2}")\n}\n')
writeFileSync(join(dir, 'net.tin'), 'fn main() {\n  match fetch("https://example.com") {\n    Ok(b) => print("https: {b.contains("Example Domain")}"),\n    Err(e) => print(e),\n  }\n}\n')
must(run('tar', ['-czf', join(dir, 'all.tgz'), '-C', dir, 'base', 'hello.tin', 'net.tin', 'arm64', 'x64', 'w2c']), 'tar')
const there = '/tmp/tin-linux-install'
must(run(limactl, ['copy', join(dir, 'all.tgz'), `${vm}:/tmp/tin-linux-install.tgz`]), 'limactl copy')
const script = `set -e
rm -rf ${there} && mkdir -p ${there} && cd ${there} && tar xzf /tmp/tin-linux-install.tgz
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
(cd base; python3 -m http.server $port --bind 127.0.0.1 >/dev/null 2>&1 & echo $! > ${there}/server.pid)
sleep 1
. /etc/os-release; echo "on $PRETTY_NAME, $(uname -m)"
export HOME=${there}/home PATH=/usr/bin:/bin; mkdir -p $HOME
if command -v node >/dev/null; then echo "node is on PATH: $(command -v node)"; exit 1; else echo "node: not on PATH"; fi
curl -fsSL http://127.0.0.1:$port/install.sh | TIN_BASE=http://127.0.0.1:$port sh
export PATH=$HOME/.tin/bin:$PATH
echo '$ tinc version'; tinc version
echo '$ tinc run hello.tin'; tinc run hello.tin
echo '$ tinc run net.tin'; tinc run net.tin
echo '$ tinc build hello.tin --target wasi'; tinc build hello.tin --target wasi -o h.wasm
echo '$ tinc check hello.tin'; tinc check hello.tin
echo '$ ldd wasm2c'; ldd $HOME/.tin/wabt-1.0.42/bin/wasm2c 2>&1 || true
echo '-- x64 under qemu-x86_64 (not installed: this VM is arm64)'
qemu-x86_64 x64/tinc version
qemu-x86_64 x64/tinc build hello.tin --target wasi -o h64.wasm >/dev/null && cmp h.wasm h64.wasm && echo "x64 tinc: the same wasi bytes"
tinc build hello.tin --target wasi --preview1 -o core.wasm >/dev/null
$HOME/.tin/wabt-1.0.42/bin/wasm2c core.wasm -o a.c -n tin && qemu-x86_64 w2c/wasm2c-1.0.42-linux-x64 core.wasm -o b.c -n tin
sed -i 's/"b.h"/"a.h"/' b.c && cmp a.c b.c && echo "x64 wasm2c: the same C"
kill $(cat ${there}/server.pid)
`
const r = run(limactl, ['shell', vm, 'sh', '-c', script], { timeout: 1_800_000 })
process.stdout.write(r.stdout)
if (r.status !== 0) { process.stderr.write(r.stderr); console.error('check:linux-install: FAILED'); process.exit(1) }
console.log('check:linux-install: ok')
