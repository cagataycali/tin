// The same in Node: N async functions at once, Promise.all. KIND=sleep | fetch | none. Prints the sum.
const N = Number(process.env.N ?? 1000), KIND = process.env.KIND, URL_ = process.env.URL
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const job = KIND === 'sleep' ? async (i) => { await sleep(10); return i }
  : KIND === 'fetch' ? async (i) => { try { return (await (await fetch(URL_)).text()) === 'ok' ? i : 0 } catch { return 0 } }
  : async (i) => i
console.log((await Promise.all(Array.from({ length: N }, (_, i) => job(i)))).reduce((a, b) => a + b, 0))
