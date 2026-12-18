// Node only: the parsed standard library kept between `tin` processes (BEST F10). Parsing src/prelude.ts is most of
// the compile of a small program (~25 ms of `tin run hello.tin`); a structured-clone copy of the parsed declarations
// loads in a few. It lives next to the stripped sources (dist/js, bin/load.mjs) and is named by the prelude text and
// by dist/js/stamp (every source's size and mtime), so a changed parser or prelude never reads an old one.
// Running the .ts files directly (TIN_JS_CACHE=0) or any read/write failure just parses, as before.

import { preludeCache } from './compiler.ts'
import type { Decl } from './ast.ts'

export function installPreludeCache(): void {
  const { fileURLToPath } = process.getBuiltinModule('node:url')
  const dir = fileURLToPath(new URL('.', import.meta.url))
  if (!/[\\/]dist[\\/]js[\\/]$/.test(dir) || process.env.TIN_JS_CACHE === '0') return
  const fs = process.getBuiltinModule('node:fs')
  const { join } = process.getBuiltinModule('node:path')
  let stamp: string | undefined
  const fileOf = (key: string) => {
    if (stamp === undefined) {
      const text = fs.readFileSync(join(dir, 'stamp'), 'utf8')
      let h = 0x811c9dc5
      for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
      stamp = (h >>> 0).toString(16)
    }
    return join(dir, `prelude-${key}-${stamp}.v8`)
  }
  preludeCache.load = (key) => {
    try {
      return process.getBuiltinModule('node:v8').deserialize(fs.readFileSync(fileOf(key))) as Decl[]
    } catch {
      return undefined
    }
  }
  preludeCache.save = (key, decls) => {
    try {
      const f = fileOf(key)
      const tmp = `${f}.${process.pid}.tmp`
      fs.writeFileSync(tmp, process.getBuiltinModule('node:v8').serialize(decls))
      fs.renameSync(tmp, f) // parallel writers write the same bytes; rename is atomic
    } catch {}
  }
}
