// The label a result file gives the machine it was measured on: platform and CPU, never the host name.
// BENCH_MACHINE=<label> overrides it.
import { execFileSync } from 'node:child_process'
import { arch, cpus, platform } from 'node:os'

export function machineLabel() {
  if (process.env.BENCH_MACHINE) return process.env.BENCH_MACHINE
  const cpu = platform() === 'darwin' ? execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8' }).trim() : cpus()[0]?.model
  return `${platform()}-${(cpu ?? arch()).toLowerCase().replace(/^apple /, '').replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '')}`
}
