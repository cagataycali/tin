// The Feetech bus on a real serial port: a tty at 1 Mbaud, raw, read with a 20 ms timeout per call (the reference's
// pyserial timeout). The port is opened first and the line is set through stty on that held fd (stty's stdin), then
// read back: on macOS a tty's settings go back to their defaults when its last fd closes, so `stty -f <port>` before
// the open would not stick, and a driver that cannot do 1 Mbaud is refused here, by the speed it reports. Reads and
// writes go through a second, non-blocking fd opened after that: handing an fd to a child process (stty) makes it
// blocking, and the first fd stays open until close() so the settings hold.
// macOS's termios stops at B230400, and its USB serial drivers refuse `stty 1000000` ("tcsetattr: Invalid argument";
// a pty takes it). So stty with the speed is tried first everywhere; when it fails on macOS above 230400 baud, the line
// is set raw by stty without a speed, then the speed by ioctl(IOSSIOSPEED) (<IOKit/serial/ioss.h>, what pyserial does
// on macOS) on the same held fd. Node has no ioctl, so /usr/bin/perl, which ships with macOS, makes the call: no
// compiler, nothing built or cached. A later tcsetattr would reset the speed; nothing here makes one.
import { closeSync, openSync, readSync, writeSync, constants } from 'node:fs'
import { execFileSync } from 'node:child_process'
import type { Serial } from './robot-feetech-bus.ts'

const nap = new Int32Array(new SharedArrayBuffer(4))
const sleepMs = (ms: number) => { Atomics.wait(nap, 0, 0, ms) }

/** ioctl(0, IOSSIOSPEED, &speed) on stdin: 0x80085402 is _IOW('T', 2, speed_t) with macOS's 8-byte speed_t */
const IOSSIOSPEED_PL = 'my $b = pack("Q", $ARGV[0]); ioctl(STDIN, 0x80085402, $b) or die "IOSSIOSPEED: $!\\n"'
const PERL = '/usr/bin/perl'
const RAW = ['raw', '-echo', 'clocal', 'cread']

/** The ways to set the line, tried in order until one works; each is commands run with the held fd as their stdin.
 * stty with the speed everywhere; on macOS above B230400, then stty without a speed and IOSSIOSPEED through perl. */
export function lineSetup(baud: number, platform: string = process.platform): [string, string[]][][] {
  const plain: [string, string[]][] = [['stty', [String(baud), ...RAW]]]
  if (platform === 'darwin' && baud > 230_400) return [plain, [['stty', RAW], [PERL, ['-e', IOSSIOSPEED_PL, String(baud)]]]]
  return [plain]
}

/** a command on an open fd (its stdin); the error it printed, if it failed */
function onFd(cmd: string, fd: number, args: string[]): string {
  try {
    return execFileSync(cmd, args, { stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8' }).trim()
  } catch (e: any) {
    if (e?.code === 'ENOENT' && cmd === PERL) {
      throw new Error(`macOS sets a speed above 230400 baud with IOSSIOSPEED, which Tin calls through ${PERL}, and ${PERL} is missing here; it ships with macOS, so restore it (a macOS reinstall or update puts it back)`)
    }
    throw new Error(String(e?.stderr || e?.message || e).trim().split('\n')[0])
  }
}

const stty = (fd: number, args: string[]) => onFd('stty', fd, args)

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
      const failed: string[] = []
      for (const way of lineSetup(baud)) {
        try {
          for (const [cmd, args] of way) onFd(cmd, this.held, args)
          failed.length = 0
          break
        } catch (e: any) {
          if (!failed.includes(e.message)) failed.push(e.message)
        }
      }
      if (failed.length) throw new Error(`${port}: could not set ${baud} baud: ${failed.join('; then ')}`)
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
