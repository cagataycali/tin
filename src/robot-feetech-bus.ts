// The Feetech STS/SMS servo bus (the SO-101's STS3215): wire protocol and half-duplex transactions, ported from the
// reference driver strands-labs/robots strands_robots/robot/drivers/feetech/bus.py (f719072), byte for byte
// (tests/robot-feetech.test.ts checks our frames against that code's on the same operations).
// Wire: FF FF ID LEN INSTR params CHK, CHK = ~sum(ID..params) & 0xFF, 1 Mbaud, little-endian words, sign-magnitude
// values (bit 15 for positions/velocities, bit 10 for load, bit 11 for the homing offset).
// Synchronous on purpose: the bus lives on its own thread (src/robot-feetech.ts), so a transaction never waits on the
// program's event loop, and the watchdog there can hold the arm while the program is busy.

export const HEADER = [0xff, 0xff]
export const BROADCAST = 0xfe
export const RESOLUTION = 4096
export const PING = 0x01, READ = 0x02, WRITE = 0x03, SYNC_READ = 0x82, SYNC_WRITE = 0x83
export const REG_HOMING_OFFSET = 0x1f // EEPROM, 2 bytes, sign bit 11
export const REG_TORQUE_ENABLE = 0x28
export const REG_GOAL_POSITION = 0x2a // 2 bytes
export const REG_LOCK = 0x37
export const REG_PRESENT_POSITION = 0x38 // 2 bytes, then velocity 0x3A, load 0x3C (contiguous: one 6-byte read)
/** bytes skipped looking for FF FF before a reply is refused: a UART break streams 0x00 forever */
export const MAX_SLIDE = 64

export class ProtocolError extends Error {}

/** A byte transport: a serial port, or the emulator. read(n) returns at most n bytes (fewer on its timeout). */
export interface Serial {
  write(b: Uint8Array): void
  read(n: number): Uint8Array
  resetInput(): void
  close(): void
}

export const checksum = (payload: ArrayLike<number>): number => {
  let s = 0
  for (let i = 0; i < payload.length; i++) s += payload[i]
  return ~s & 0xff
}

export function frame(id: number, instr: number, params: ArrayLike<number> = []): Uint8Array {
  const payload = [id, params.length + 2, instr, ...Array.from(params)]
  return Uint8Array.from([...HEADER, ...payload, checksum(payload)])
}

export const word = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff]

/** A sign-magnitude word: the named bit is the direction, the bits below it the magnitude. */
export function decodeSm(raw: ArrayLike<number>, signBit: number): number {
  const v = raw[0] | (raw[1] << 8)
  const mag = v & ((1 << signBit) - 1)
  return v & (1 << signBit) ? -mag : mag
}

export function encodeSm(value: number, signBit: number): number[] {
  const mag = Math.min(Math.abs(Math.trunc(value)), (1 << signBit) - 1)
  return word(value < 0 ? mag | (1 << signBit) : mag)
}

const findHeader = (b: Uint8Array) => {
  for (let i = 0; i + 1 < b.length; i++) if (b[i] === 0xff && b[i + 1] === 0xff) return i
  return -1
}
const startsWithHeader = (b: Uint8Array) => b.length >= 2 && b[0] === 0xff && b[1] === 0xff
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

/** [error byte, params] of a status reply from servo expectId carrying nparams bytes. */
export function parseStatus(raw: Uint8Array, expectId: number, nparams: number): [number, Uint8Array] {
  const i = findHeader(raw)
  if (i < 0) throw new ProtocolError(`no FF FF header in ${raw.length} bytes from servo ${expectId}`)
  const f = raw.subarray(i)
  if (f.length < 6 + nparams) throw new ProtocolError(`servo ${expectId}: truncated reply (${f.length} bytes, need ${6 + nparams})`)
  const [mid, len, err] = [f[2], f[3], f[4]]
  if (mid !== expectId) throw new ProtocolError(`reply from servo ${mid}, expected ${expectId}`)
  if (len !== nparams + 2) throw new ProtocolError(`servo ${expectId}: LEN ${len} != ${nparams + 2}`)
  const params = f.slice(5, 5 + nparams)
  if (f[5 + nparams] !== checksum(f.subarray(2, 5 + nparams))) throw new ProtocolError(`servo ${expectId}: bad checksum`)
  return [err, params]
}

export class FeetechBus {
  readonly port: string
  readonly serial: Serial
  /** learned from the wire: does this adapter hear its own request? */
  echoes: boolean | undefined = undefined
  constructor(port: string, serial: Serial) {
    this.port = port
    this.serial = serial
  }

  private txrx(packet: Uint8Array, expectId: number, nparams: number): [number, Uint8Array] {
    this.serial.resetInput()
    this.serial.write(packet)
    return parseStatus(this.echoed(packet, this.frame()), expectId, nparams)
  }

  /** Drop the request an echoing adapter hears; learn which kind of adapter this is. A frame equal to the request is
   * the echo unless the adapter is known not to echo (a reply can be byte-identical); echo then silence is unanswered. */
  private echoed(packet: Uint8Array, raw: Uint8Array): Uint8Array {
    if (!equal(raw, packet)) {
      if (startsWithHeader(raw) && this.echoes === undefined) this.echoes = false
      return raw
    }
    if (this.echoes === false) return raw
    const reply = this.frame()
    if (reply.length) this.echoes = true
    return reply
  }

  /** One frame off the wire: find FF FF, read ID LEN, then exactly LEN bytes, never a guess. */
  private frame(): Uint8Array {
    let head = this.serial.read(4)
    for (let k = 0; k < MAX_SLIDE; k++) {
      if (head.length < 4 || startsWithHeader(head)) break
      const more = this.serial.read(1)
      head = Uint8Array.from([...head.subarray(1), ...more])
    }
    if (head.length === 4 && startsWithHeader(head)) return Uint8Array.from([...head, ...this.serial.read(head[3])])
    return head
  }

  ping(id: number): boolean {
    try {
      this.txrx(frame(id, PING), id, 0)
      return true
    } catch (e) {
      if (e instanceof ProtocolError) return false
      throw e
    }
  }

  read(id: number, reg: number, n: number): Uint8Array {
    return this.txrx(frame(id, READ, [reg, n]), id, n)[1]
  }

  write(id: number, reg: number, data: ArrayLike<number>): void {
    this.txrx(frame(id, WRITE, [reg, ...Array.from(data)]), id, 0)
  }

  /** One reply per servo; a garbled or missing reply is asked for again, up to `retries` more times. */
  syncRead(reg: number, n: number, ids: number[], retries = 0): Map<number, Uint8Array> {
    for (let k = 0; k < retries; k++) {
      try {
        return this.syncReadOnce(reg, n, ids)
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e
      }
    }
    return this.syncReadOnce(reg, n, ids)
  }

  /** The servos answer in the order asked; a frame is filed under the ID it carries, a silent servo is named by its
   * own ID, and the read goes on to the last servo so every silent one is named. */
  private syncReadOnce(reg: number, n: number, ids: number[]): Map<number, Uint8Array> {
    const packet = frame(BROADCAST, SYNC_READ, [reg, n, ...ids])
    const out = new Map<number, Uint8Array>()
    this.serial.resetInput()
    this.serial.write(packet)
    let raw = this.echoed(packet, this.frame())
    while (startsWithHeader(raw) && raw.length >= 3) {
      const mid = raw[2]
      if (!ids.includes(mid) || out.has(mid)) throw new ProtocolError(`sync_read: a reply from servo ${mid}, which was not asked or answered twice`)
      out.set(mid, parseStatus(raw, mid, n)[1])
      if (mid === ids[ids.length - 1]) break
      raw = this.frame()
    }
    const missing = ids.filter((i) => !out.has(i))
    if (missing.length) throw new ProtocolError(`sync_read: no reply from servo(s) [${missing.join(', ')}] (got ${out.size} of ${ids.length})`)
    return out
  }

  syncWrite(reg: number, per: number, items: [number, number[]][]): void {
    const params = [reg, per]
    for (const [id, data] of items) params.push(id, ...data)
    this.serial.write(frame(BROADCAST, SYNC_WRITE, params))
  }

  torque(ids: number[], on: boolean): void {
    this.syncWrite(REG_TORQUE_ENABLE, 1, ids.map((i) => [i, [on ? 1 : 0]]))
  }

  close(): void {
    this.serial.close()
  }
}
