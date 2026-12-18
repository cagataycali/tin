// The JS modules a tin.ad tenant isolate runs: src/serve.ts (createHandler: routes and agent endpoints read from the
// module's own tin.meta) and everything it imports, with types stripped, under tin/. server.js re-exports it.
// The platform never runs JavaScript a client uploads.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

export function runtimeModules(): Record<string, string> {
  const out: Record<string, string> = { 'server.js': "export { createHandler } from './tin/serve.js'\nexport { useModelsModule } from './tin/tin-models.js'\nexport { Tracer, telemetryFromEnv } from './tin/otel.js'\n" }
  const queue = ['serve.ts', 'env-models.ts', 'tin-models.ts', 'otel.ts']
  const seen = new Set<string>()
  const warn = process.emitWarning
  process.emitWarning = () => {}
  try {
    while (queue.length) {
      const f = queue.pop()!
      if (seen.has(f)) continue
      seen.add(f)
      const ts = readFileSync(join(SRC, f), 'utf8')
      for (const m of ts.matchAll(/^import (?!type )[^'"]*from '\.\/([^']+)'/gm)) queue.push(m[1])
      const js = stripTypeScriptTypes(ts, { mode: 'strip' })
      out[`tin/${f.replace(/\.ts$/, '.js')}`] = js.replace(/((?:from|import)\s*\(?\s*['"]\.{1,2}\/[^'"]*)\.ts(['"])/g, '$1.js$2')
    }
  } finally {
    process.emitWarning = warn
  }
  return out
}
