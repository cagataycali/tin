// One run of one program in one language, off the main thread.
// in:  { lang: 'tin', wasm: <url> } | { lang: 'js', src: <url> }
// out: { ok: true, ms, out } | { ok: false, error }
// ms is performance.now() around the run only: fetching, and for Tin compiling the .wasm, are outside it.
import { instantiate, describeError } from './runtime/runtime.js'

self.onmessage = async ({ data }) => {
  let out = ''
  try {
    if (data.lang === 'tin') {
      const module = await WebAssembly.compile(await (await fetch(data.wasm)).arrayBuffer())
      const inst = await instantiate(module, { write: (t) => (out += t) })
      const t0 = performance.now()
      await inst.run()
      self.postMessage({ ok: true, ms: performance.now() - t0, out })
    } else {
      const src = await (await fetch(data.src)).text()
      const console = { log: (...a) => (out += a.join(' ') + '\n') }
      const t0 = performance.now()
      new Function('console', src)(console)
      self.postMessage({ ok: true, ms: performance.now() - t0, out })
    }
  } catch (e) {
    self.postMessage({ ok: false, error: data.lang === 'tin' ? describeError(e) : String(e) })
  }
}
