// The first release with file sizes can use its own builds. Until then, compare only
// sizes from the December 18 run. Its timings were noisy. Reject mismatched programs
// or machines so the website and generated tables cannot silently combine them.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export function footprint(release, resultsDir) {
  if (release.method.size) return release
  const builds = JSON.parse(readFileSync(join(resultsDir, 'footprint-2026-12-18-darwin-m5-pro.json'), 'utf8'))
  if (['cpu', 'arch', 'os'].some(k => release.machine[k] !== builds.machine[k]) ||
      release.programs.length !== builds.programs.length ||
      release.programs.some((p, i) => p.name !== builds.programs[i].name || p.output !== builds.programs[i].output)) {
    throw new Error('bench: rebuild the file size comparison for the current programs and machine')
  }
  return builds
}
