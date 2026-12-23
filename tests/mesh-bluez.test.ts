// Bluetooth Messaging on Linux: the BlueZ radio (src/native/mesh_radio_bluez.c), whole, between two native programs.
// A stand-in for bluetoothd (tests/fixtures/mesh-bluez.c) runs on a bus of its own. Nothing here reaches the system
// bus, a radio, or the LAN: the programs make no Zenoh session.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { dir, root, tin, skip, source, isolated, freePort, home } from './mesh-native-helpers.ts'

const lib = join(homedir(), '.tin', 'btm-0.2.0', `linux-${process.arch}`)
const skipRadio = process.platform !== 'linux' ? 'BlueZ is on Linux' : skip || (!existsSync(join(lib, 'lib/libtinradio.a')) && 'sh scripts/install-native.sh bluetooth')
  || (spawnSync('dbus-daemon', ['--version']).status !== 0 && 'dbus-daemon is not installed')

const program = `fn main() {
  let b = match mesh.bluetooth("Tin") {
    Ok(b) => b
    Err(why) => {
      print(why)
      return
    }
  }
  print(b.id)
  if args().len == 0 { return }
  if args()[0] == "serve" {
    let s = b.serve().unwrap()
    while true {
      match s.next(60s) {
        Ok(Some(q)) => { let _ = s.reply(q, "reply " + q.text) }
        Ok(None) => {}
        Err(why) => sleep(100ms)
      }
    }
  }
  let long = "ü".repeat(1500)
  while true {
    let peers = match b.peers() {
      Ok(peers) => peers
      Err(why) => {
        print(why)
        []
      }
    }
    for p in peers {
      match mesh.askWithin(p.id, long, 2s) {
        Ok(a) => print(if a == "reply " + long { "answered {p.hops}" } else { "wrong" })
        Err(why) => print("no answer")
      }
    }
    sleep(100ms)
  }
}`

test('two programs find each other through BlueZ, ask, and go on after bluetoothd restarts', { skip: skipRadio }, async (t) => {
  const exe = join(dir, 'bluez-program'), daemon = join(dir, 'bluez-daemon')
  execFileSync(tin, ['build', source('bluez-program', program), '--native', '-o', exe], { env: { ...process.env, TIN_BTM: lib } })
  execFileSync('cc', [join(root, 'tests/fixtures/mesh-bluez.c'), '-o', daemon, '-lsystemd'])

  const started: ChildProcess[] = []
  t.after(() => { for (const p of started) p.kill('SIGKILL') })
  const run = (cmd: string, args: string[], env: Record<string, string>) => {
    const p = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    started.push(p)
    let out = '', err = ''
    p.stdout.on('data', (s) => { out += s })
    p.stderr.on('data', (s) => { err += s })
    /** Waits until what is printed after `from` matches. */
    const until = async (what: RegExp, from = 0) => {
      for (let i = 0; i < 600; i++) {
        const m = what.exec(out.slice(from))
        if (m) return m
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.fail(`${cmd} ${args} never printed ${what}: ${JSON.stringify({ out, err })}`)
    }
    return { p, until, length: () => out.length, output: () => out }
  }
  const address = 'unix:path=' + join(dir, 'bluez-bus')
  await run('dbus-daemon', ['--session', '--nofork', '--nopidfile', '--print-address', '--address=' + address], { PATH: process.env.PATH! }).until(/unix:/)
  const env = async (extra: Record<string, string>) =>
    isolated(await freePort(), undefined, { TIN_MESH_SCOUTING: 'on', DBUS_SYSTEM_BUS_ADDRESS: address, ...extra })

  const early = spawnSync(exe, [], { env: await env({}), encoding: 'utf8' })
  assert.equal(early.stdout, 'mesh: Bluetooth is off\n', 'without bluetoothd it says so instead of waiting')

  let bluez = run(daemon, [], { DBUS_SYSTEM_BUS_ADDRESS: address })
  await bluez.until(/ready/)

  // A named identity is a file that only its owner can read, and stays the same.
  const own = { HOME: home(), TIN_MESH_BLUETOOTH_KEYCHAIN: 'test' }
  const id = async () => spawnSync(exe, [], { env: await env(own), encoding: 'utf8' }).stdout.trim()
  const asker = await id()
  assert.match(asker, /^btm:[a-f0-9]{32}$/)
  assert.equal(await id(), asker)
  const key = join(own.HOME, '.config/bluetooth-messaging/tin.mesh.test')
  assert.deepEqual([readFileSync(key).length, statSync(key).mode & 0o777], [32, 0o600])

  run(exe, ['serve'], await env({ TIN_MESH_BLUETOOTH_ALLOW: asker, TIN_MESH_UNSIGNED_PER_MIN: '1000', TIN_MESH_PER_PEER_PER_MIN: '1000' }))
  const client = run(exe, ['ask'], await env(own))
  await client.until(/^answered 0$/m)

  bluez.p.kill('SIGKILL')
  const before = client.length()
  await client.until(/no answer/, before)
  bluez = run(daemon, [], { DBUS_SYSTEM_BUS_ADDRESS: address })
  await bluez.until(/connected to/)
  await client.until(/^answered 0$/m, client.length())

  // A person switches Bluetooth off. It stays off, also when bluetoothd restarts later, until they switch it on.
  bluez.p.kill('SIGUSR1')
  await client.until(/Bluetooth is off/, client.length())
  await new Promise((r) => setTimeout(r, 5500))
  bluez.p.kill('SIGKILL')
  bluez = run(daemon, [], { DBUS_SYSTEM_BUS_ADDRESS: address, POWERED: '0' })
  await bluez.until(/ready/)
  await new Promise((r) => setTimeout(r, 3000))
  assert.doesNotMatch(bluez.output(), /switched it on|connected/)
  bluez.p.kill('SIGUSR1')
  await bluez.until(/connected to/)
  await client.until(/^answered 0$/m, client.length())

  // A key that others can read, or that is not one, is refused and left as it is.
  for (const [name, text, mode] of [['open', 'a'.repeat(32), 0o644], ['short', 'a'.repeat(31), 0o600], ['long', 'a'.repeat(33), 0o600]] as const) {
    const file = join(own.HOME, '.config/bluetooth-messaging', 'tin.mesh.' + name)
    writeFileSync(file, text)
    chmodSync(file, mode)
    const bad = spawnSync(exe, [], { env: await env({ ...own, TIN_MESH_BLUETOOTH_KEYCHAIN: name }), encoding: 'utf8' })
    assert.match(bad.stdout, /cannot load the Bluetooth identity/)
    assert.equal(readFileSync(file, 'utf8'), text)
  }
})
