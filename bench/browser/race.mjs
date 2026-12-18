// Race the browser subset: each program in Tin (wasm) and JavaScript, each run in a fresh worker.
//   import { race } from './race.mjs'
//   const results = await race({ runs: 3, onResult: console.log })
// Every result is checked against the native benchmark's output (manifest.json `expected`).
export async function loadManifest(base = '.') {
  return (await (await fetch(`${base}/manifest.json`)).json()).programs
}

/** Run one program once in one language: { ok, ms, out, matches } or { ok: false, error }. */
export function runOnce(program, lang, base = '.') {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => {
      worker.terminate()
      resolve(data.ok ? { ...data, matches: program.expected == null || data.out === program.expected } : data)
    }
    worker.onerror = (e) => {
      worker.terminate()
      resolve({ ok: false, error: e.message })
    }
    worker.postMessage(lang === 'tin' ? { lang, wasm: `${base}/${program.wasm}` } : { lang, src: `${base}/${program.js}` })
  })
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Every program, both languages, `runs` times each, one at a time so they don't compete for cores. */
export async function race({ runs = 3, names, base = '.', onResult = () => {} } = {}) {
  const programs = (await loadManifest(base)).filter((p) => !names || names.includes(p.name))
  const results = []
  for (const p of programs) {
    const row = { name: p.name, title: p.title }
    for (const lang of ['tin', 'js']) {
      const times = []
      for (let i = 0; i < runs; i++) {
        const r = await runOnce(p, lang, base)
        if (!r.ok) throw new Error(`${p.name}/${lang}: ${r.error}`)
        if (!r.matches) throw new Error(`${p.name}/${lang}: output differs from the native run`)
        times.push(r.ms)
      }
      row[lang] = { median: median(times), min: Math.min(...times), max: Math.max(...times), runs: times }
    }
    results.push(row)
    onResult(row)
  }
  return results
}
