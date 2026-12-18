// The first check on a real Feetech bus: open the port the way world: feetech does, report
// the baud the port actually runs at, ping one servo and read its present position. Reads only; never writes a register.
//   node scripts/feetech-ping.ts /dev/tty.usbmodemXXXX [servo id, default 1]
import { TtySerial } from '../src/robot-feetech-tty.ts'
import { FeetechBus, REG_PRESENT_POSITION } from '../src/robot-feetech-bus.ts'

const [port, idArg = '1'] = process.argv.slice(2)
if (!port) {
  console.error('usage: node scripts/feetech-ping.ts <port> [servo id]')
  process.exit(2)
}
const id = Number(idArg)
let serial: TtySerial
try {
  serial = new TtySerial(port)
} catch (e: any) {
  console.error(`✗ ${e.message}`)
  process.exit(1)
}
console.log(`port ${port}: ${serial.baud} baud (set 1000000 on the open port, read back with stty -a)`)
const bus = new FeetechBus(port, serial)
try {
  if (!bus.ping(id)) {
    console.error(`✗ servo ${id} did not answer a ping (check the 12 V supply, the cable and the servo id)`)
    process.exit(1)
  }
  const raw = bus.read(id, REG_PRESENT_POSITION, 2)
  console.log(`✓ servo ${id} answered; present position ${raw[0] | (raw[1] << 8)} of 4096`)
} finally {
  bus.close()
}
