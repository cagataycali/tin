// One worker per runner, so a slow language never blocks the page or another runner.
// Times are performance.now() around the run only: Tin's compile happened at build time (its .wasm is
// fetched first, untimed), JavaScript's parse+JIT is inside its time, Pyodide's download is not.
import { instantiate, describeError } from '../../../src/runtime.ts'

type Msg = { lang: 'tin'; wasmUrl: string } | { lang: 'js'; src: string } | { lang: 'py'; src: string; pyodide: string }
const post = (m: unknown) => (self as unknown as Worker).postMessage(m)

self.onmessage = async ({ data }: MessageEvent<Msg>) => {
  let out = ''
  try {
    if (data.lang === 'tin') {
      const wasm = new Uint8Array(await (await fetch(data.wasmUrl)).arrayBuffer())
      const module = await WebAssembly.compile(wasm)
      const inst = await instantiate(module, { write: (t) => (out += t) })
      post({ type: 'start' })
      const t0 = performance.now()
      await inst.run()
      post({ type: 'done', ms: performance.now() - t0, out })
    } else if (data.lang === 'js') {
      const console = { log: (...a: unknown[]) => (out += a.join(' ') + '\n') }
      post({ type: 'start' })
      const t0 = performance.now()
      new Function('console', data.src)(console)
      post({ type: 'done', ms: performance.now() - t0, out })
    } else {
      post({ type: 'loading' })
      const { loadPyodide } = await import(/* @vite-ignore */ `${data.pyodide}pyodide.mjs`)
      const py = await loadPyodide({ indexURL: data.pyodide, stdout: (l: string) => (out += l + '\n') })
      post({ type: 'start' })
      const t0 = performance.now()
      py.runPython(data.src)
      post({ type: 'done', ms: performance.now() - t0, out, version: py.runPython('import sys; sys.version.split()[0]') })
    }
  } catch (e) {
    post({ type: 'failed', message: describeError(e) })
  }
}
