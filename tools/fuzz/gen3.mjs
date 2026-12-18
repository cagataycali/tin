// Task generator: random spawn trees (spawn / await / within / never awaited) whose tasks print and compute.
// No sleeps by default, so the order is the scheduler's alone and every backend must agree on it.
//   node tools/fuzz/gen3.mjs <seed>
import { rng } from './gen.mjs'
const SLEEP = process.env.FUZZ_SLEEP === '1' // sleeps make the order depend on timer ties: off unless FUZZ_SLEEP=1
export function generate3(seed) {
  const r = rng(seed ^ 0x27d4eb2f)
  const fns = []
  let uid = 0
  function task(depth) {
    const name = `t${uid++}`, lines = []
    lines.push(`  print("{tag} ${name} start")`)
    const kids = []
    for (let i = 0, k = depth > 0 ? r.int(0, 3) : 0; i < k; i++) {
      const kid = task(depth - 1), h = `h${uid++}`
      lines.push(`  let ${h} = spawn ${kid}("{tag}.${i}", ${r.int(1, 20)})`)
      kids.push(h)
      if (r.chance(0.3)) lines.push(`  print("{tag} ${name} after spawn ${i}")`)
    }
    lines.push(`  var acc = n`, `  for i in 0..${r.int(0, 200)} { acc = (acc * 31 + i) % 10007 }`)
    if (SLEEP && r.chance(0.3)) lines.push(`  sleep(${r.pick([0, 40, 80])}ms)`)
    for (const h of kids) {
      const how = r.int(0, 4)
      if (how <= 2) lines.push(`  acc = (acc + await ${h}) % 10007`)
      else if (how === 3) lines.push(`  print("{tag} within {${h} |> within(2s)}")`)
      // how 4: never awaited — still finishes before this task does (structured)
    }
    lines.push(`  print("{tag} ${name} done {acc}")`, `  acc`)
    fns.push(`fn ${name}(tag: string, n: int): int {\n${lines.join('\n')}\n}`)
    return name
  }
  const roots = Array.from({ length: r.int(1, 3) }, () => task(r.int(1, 3)))
  const main = roots.map((t, i) => r.chance(0.5) ? `  print(await spawn ${t}("r${i}", ${i}))` : `  print(${t}("r${i}", ${i}))`)
  return `// fuzz3 seed ${seed}\n${fns.join('\n\n')}\n\nfn main() {\n${main.join('\n')}\n}\n`
}
if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(generate3(Number(process.argv[2] ?? 1)))
