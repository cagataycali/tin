// An STS3215 servo bus emulator: the register file of each servo behind a half-duplex wire, answering PING, READ,
// WRITE and SYNC_READ and applying SYNC_WRITE, as the reference's tests/test_drivers.py FakeSerial does, plus the
// faults a real bus has (an echoing adapter, a silent servo, a bad checksum, line noise before a reply). A servo here
// is perfect: it is where it was told to go. Used by tests and by `{ world: feetech, port: "emulator" }`.
import { checksum, decodeSm, HEADER, PING, READ, REG_GOAL_POSITION, REG_HOMING_OFFSET, REG_PRESENT_POSITION, RESOLUTION, SYNC_READ, SYNC_WRITE, WRITE, word, type Serial } from './robot-feetech-bus.ts'

export type Faults = {
  /** the adapter hears its own request before the reply */
  echo?: boolean
  /** servos that never answer a SYNC_READ (the first `silentTimes` of them when set) */
  silent?: number[]
  silentTimes?: number
  /** servos whose next replies carry a wrong checksum (counted down per reply) */
  corrupt?: Map<number, number>
  /** bytes of noise ahead of every reply */
  noise?: number
}

export class Sts3215Bus implements Serial {
  regs = new Map<number, Uint8Array>()
  /** the encoder; the firmware reports Present = Actual - Homing_Offset */
  actual = new Map<number, number>()
  rx: number[] = []
  /** every frame the host wrote, in order */
  frames: Uint8Array[] = []
  /** bytes asked for that never came: on a real wire each one costs the whole read timeout */
  waited = 0
  closed = false
  faults: Faults
  constructor(ids = [1, 2, 3, 4, 5, 6], faults: Faults = {}) {
    for (const i of ids) {
      this.regs.set(i, new Uint8Array(0x50))
      this.actual.set(i, 2048)
    }
    this.faults = faults
  }

  resetInput() { this.rx = [] }
  read(n: number): Uint8Array {
    this.waited += Math.max(0, n - this.rx.length)
    return Uint8Array.from(this.rx.splice(0, n))
  }
  close() { this.closed = true }

  private status(id: number, params: ArrayLike<number> = []): number[] {
    const payload = [id, params.length + 2, 0, ...Array.from(params)]
    let chk = checksum(payload)
    const left = this.faults.corrupt?.get(id) ?? 0
    if (left > 0) {
      this.faults.corrupt!.set(id, left - 1)
      chk ^= 0x5a
    }
    const noise = Array.from({ length: this.faults.noise ?? 0 }, (_, k) => (k * 37 + 11) & 0x7f)
    return [...noise, ...HEADER, ...payload, chk]
  }
  private homing(i: number) {
    const r = this.regs.get(i)!
    return decodeSm(r.subarray(REG_HOMING_OFFSET, REG_HOMING_OFFSET + 2), 11)
  }

  write(data: Uint8Array) {
    this.frames.push(Uint8Array.from(data))
    if (this.faults.echo) this.rx.push(...data)
    for (const [i, r] of this.regs) r.set(word(((this.actual.get(i)! - this.homing(i)) % RESOLUTION + RESOLUTION) % RESOLUTION), REG_PRESENT_POSITION)
    const [id, len, instr] = [data[2], data[3], data[4]]
    const params = data.subarray(5, 5 + len - 2)
    if (data[5 + len - 2] !== checksum(data.subarray(2, 5 + len - 2))) throw new Error('host sent a bad checksum')
    const r = this.regs.get(id)
    if (instr === PING && r) this.rx.push(...this.status(id))
    else if (instr === READ && r) this.rx.push(...this.status(id, r.subarray(params[0], params[0] + params[1])))
    else if (instr === WRITE && r) {
      r.set(params.subarray(1), params[0])
      this.rx.push(...this.status(id))
    } else if (instr === SYNC_READ) {
      const [reg, n] = [params[0], params[1]]
      const quiet = this.faults.silentTimes === 0 ? [] : this.faults.silent ?? []
      if (quiet.length && this.faults.silentTimes !== undefined) this.faults.silentTimes--
      for (const i of params.subarray(2)) {
        const ri = this.regs.get(i)
        if (ri && !quiet.includes(i)) this.rx.push(...this.status(i, ri.subarray(reg, reg + n)))
      }
    } else if (instr === SYNC_WRITE) {
      const [reg, per] = [params[0], params[1]]
      const body = params.subarray(2)
      for (let k = 0; k + per < body.length + 1 && k < body.length; k += per + 1) {
        const i = body[k]
        const chunk = body.subarray(k + 1, k + 1 + per)
        this.regs.get(i)?.set(chunk, reg)
        // a perfect servo: it is where it was told to be
        if (reg === REG_GOAL_POSITION && this.regs.has(i)) this.actual.set(i, ((chunk[0] | (chunk[1] << 8)) + this.homing(i)) % RESOLUTION)
      }
    }
  }
}
