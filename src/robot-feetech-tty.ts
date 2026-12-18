// The Feetech bus on a real serial port: a tty at 1 Mbaud, raw, read with a 20 ms timeout per call (the reference's
// pyserial timeout). The port is opened first and the line is set through stty on that held fd (stty's stdin), then
// read back: on macOS a tty's settings go back to their defaults when its last fd closes, so `stty -f <port>` before
// the open would not stick, and a driver that cannot do 1 Mbaud is refused here, by the speed it reports. Reads and
// writes go through a second, non-blocking fd opened after that: handing an fd to a child process (stty) makes it
// blocking, and the first fd stays open until close() so the settings hold.
import { closeSync, openSync, readSync, writeSync, constants } from 'node:fs'
import { execFileSync } from 'node:child_process'
import type { Serial } from './robot-feetech-bus.ts'

const nap = new Int32Array(new SharedArrayBuffer(4))
const sleepMs = (ms: number) => { Atomics.wait(nap, 0, 0, ms) }

/** stty on an open fd (its stdin); the error stty printed, if it failed */
function stty(fd: number, args: string[]): string {
  try {
    return execFileSync('stty', args, { stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8' }).trim()
  } catch (e: any) {
    throw new Error(String(e?.stderr || e?.message || e).trim().split('\n')[0])
  }
}

export class TtySerial implements Serial {
  private held: number
  private fd: number
  /** the speed the port reported after it was set */
  readonly baud: number
  readonly port: string
  constructor(port: string, baud = 1_000_000) {
    this.port = port
    const flags = constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK
    this.held = openSync(port, flags)
    try {
      try {
        stty(this.held, [String(baud), 'raw', '-echo', 'clocal', 'cread'])
      } catch (e: any) {
        throw new Error(`${port}: could not set ${baud} baud: ${e.message}`)
      }
      // `stty -a` says "speed N baud" on macOS, GNU and uutils coreutils (uutils has no `stty speed`)
      this.baud = Number(/speed (\d+) baud/.exec(stty(this.held, ['-a']))?.[1] ?? NaN)
      if (this.baud !== baud) throw new Error(`${port}: the port runs at ${this.baud} baud after setting ${baud}; its driver does not take ${baud} baud`)
      this.fd = openSync(port, flags)
    } catch (e) {
      closeSync(this.held)
      throw e
    }
  }
  write(b: Uint8Array) { writeSync(this.fd, b) }
  read(n: number): Uint8Array {
    const out = new Uint8Array(n)
    let got = 0
    const end = performance.now() + 20
    while (got < n) {
      let k = 0
      try {
        k = readSync(this.fd, out, got, n - got, null)
      } catch (e: any) {
        if (e.code !== 'EAGAIN') throw e
      }
      got += k
      // nothing yet (EAGAIN, or 0 from a line set to VMIN 0): wait, up to the timeout
      if (k === 0) {
        if (performance.now() > end) break
        sleepMs(0.2)
      }
    }
    return out.subarray(0, got)
  }
  resetInput() { this.read(4096).length }
  close() {
    closeSync(this.fd)
    closeSync(this.held)
  }
}
