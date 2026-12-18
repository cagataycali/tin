// The Feetech world's own thread: it owns the serial port (or the emulator), runs every bus transaction, and keeps
// the hardware watchdog. The program's thread can be stuck (a policy that sleeps, loops or waits on a remote that
// never answers): this thread is not, so when no command arrives within the timeout after a write while torque is on,
// it holds the arm itself (Goal := Present, never speed-capped), once, as the reference's safety/watchdog.py thread
// does, and tells the program at its next step. Messages: src/robot-feetech.ts.
import { parentPort, workerData } from 'node:worker_threads'
import { appendFileSync } from 'node:fs'
import { FeetechBus, type Serial } from './robot-feetech-bus.ts'
import { TtySerial } from './robot-feetech-tty.ts'
import { Sts3215Bus, type Faults } from './robot-feetech-emu.ts'
import { FeetechDriver, parseCalibration, type Calibration } from './robot-feetech-driver.ts'

export type Init = { port: string, joints: { name: string, lo: number, hi: number }[], calibration?: unknown, calibrationSource?: string, faults?: Faults, log?: string }

const nap = new Int32Array(new SharedArrayBuffer(4))
const sleepMs = (ms: number) => { Atomics.wait(nap, 0, 0, ms) }

const init = workerData as Init
let emu: Sts3215Bus | undefined
let driver: FeetechDriver
const t0 = performance.now()
const log = (what: string) => { if (init.log) appendFileSync(init.log, `${(performance.now() - t0).toFixed(1)} ${what}\n`) }

let timeout = 0 // seconds; 0 = off
let lastWrite = 0
let timer: ReturnType<typeof setTimeout> | undefined
let tripped = ''

function arm() {
  if (timer) clearTimeout(timer)
  timer = undefined
  if (!(timeout > 0) || !driver.torqueOn) return
  timer = setTimeout(() => {
    timer = undefined
    const quiet = performance.now() - lastWrite
    try {
      driver.hold()
      tripped = `watchdog: no command for ${quiet.toFixed(1)}ms (timeout ${(timeout * 1000).toFixed(1)}ms), the arm was held`
    } catch (e: any) {
      tripped = `watchdog: the hold failed: ${e?.message ?? e}`
    }
    log(`hold ${quiet.toFixed(1)}`)
  }, timeout * 1000)
}

const state = () => {
  const s = driver.read()
  return { q: Array.from(s.q), qd: Array.from(s.qd) }
}

try {
  const serial: Serial = init.port === 'emulator' ? (emu = new Sts3215Bus([1, 2, 3, 4, 5, 6], init.faults ?? {})) : new TtySerial(init.port)
  const limits = new Map(init.joints.map((j) => [j.name, [j.lo, j.hi] as [number, number]]))
  const calibration: Calibration | undefined = init.calibration ? parseCalibration(init.calibration, init.calibrationSource ?? 'calibration', limits) : undefined
  driver = new FeetechDriver(new FeetechBus(init.port, serial), init.joints, { calibration })
  parentPort!.postMessage({ ok: true, ...state() })
} catch (e: any) {
  parentPort!.postMessage({ error: String(e?.message ?? e) })
}

parentPort!.on('message', (m: any) => {
  try {
    if (m.op === 'step') {
      const fault = tripped
      tripped = ''
      const targets = Float64Array.from(m.targets)
      // write now, and again every 20 ms while `seconds` pass (act, reach and wait take real time on hardware)
      const end = performance.now() + m.seconds * 1000
      while (true) {
        driver.write(targets)
        lastWrite = performance.now()
        log('write')
        const left = end - performance.now()
        if (left <= 0) break
        sleepMs(Math.min(20, left))
      }
      arm()
      parentPort!.postMessage({ ok: true, fault, ...state() })
    } else if (m.op === 'watch') {
      timeout = m.seconds
      arm()
      parentPort!.postMessage({ ok: true })
    } else if (m.op === 'hold') {
      if (driver.torqueOn) driver.hold()
      parentPort!.postMessage({ ok: true, ...state() })
    } else if (m.op === 'frames') {
      parentPort!.postMessage({ ok: true, frames: (emu?.frames ?? []).map((f) => Buffer.from(f).toString('hex')) })
    } else if (m.op === 'close') {
      if (timer) clearTimeout(timer)
      driver.close()
      parentPort!.postMessage({ ok: true })
      parentPort!.close()
    }
  } catch (e: any) {
    parentPort!.postMessage({ error: String(e?.message ?? e) })
  }
})
