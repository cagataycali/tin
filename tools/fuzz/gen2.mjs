// Feature-template generator: each program strings together 3–6 fragments that exercise one feature each
// (Map, generics + Option, Result + ?, closures capturing vars, chars, traits, recursive enums, sortBy/reduce,
// tuples, i64 bit ops) with random data. Complements gen.mjs, whose expressions stay in scalars.
//   node tools/fuzz/gen2.mjs <seed>
import { rng } from './gen.mjs'

const WORDS = ['tin', 'arm', 'tin', 'joint', 'é', 'robot', 'arm', '', 'ünï', 'x', 'zz', 'Tin', 'a b', '🤖']
export function generate2(seed) {
  const r = rng(seed ^ 0x5bd1e995)
  const n = () => r.int(-60, 60)
  const ns = (k) => Array.from({ length: k }, n)
  const ws = (k) => Array.from({ length: k }, () => r.pick(WORDS))
  const S = (s) => JSON.stringify(s)
  const decls = new Set(), body = []
  const frags = [
    () => { // Map counting, iteration order, get/or
      const w = ws(r.int(0, 9))
      body.push(`  var m${body.length}: Map<string, int> = newMap()`)
      const m = `m${body.length - 1}`
      body.push(`  let w${m}: string[] = [${w.map(S).join(', ')}]`, `  for w in w${m} { ${m}.set(w, ${m}.get(w).or(0) + ${r.int(1, 3)}) }`)
      body.push(`  print(${m})`, `  print(${m}.get(${S(r.pick(WORDS))}))`, `  print(${m}.len)`)
      body.push(`  for k, v in ${m} { print("{k}={v}") }`)
    },
    () => { // generic stack + Option
      decls.add(`type Stack<T> = { items: T[] }\nfn Stack.push<T>(s: inout Stack<T>, item: T) { s.items.push(item) }\nfn Stack.pop<T>(s: inout Stack<T>): Option<T> {\n  if s.items.len == 0 { None } else { Some(s.items.pop()) }\n}`)
      const strs = r.chance(0.5), k = r.int(0, 4)
      const v = `st${body.length}`
      body.push(`  var ${v}: Stack<${strs ? 'string' : 'int'}> = Stack { items: [] }`)
      for (const x of strs ? ws(k).map(S) : ns(k)) body.push(`  ${v}.push(${x})`)
      for (let i = 0; i < r.int(1, 6); i++) body.push(`  print(${v}.pop())`)
    },
    () => { // Result + ? with parseInt
      decls.add(`fn addAll(xs: string[]): Result<int, string> {\n  var t = 0\n  for x in xs {\n    let v = match parseInt(x) {\n      Some(n) => n\n      None => return Err("bad {x}")\n    }\n    t += v\n  }\n  Ok(t)\n}\nfn twice(xs: string[]): Result<int, string> {\n  let a = addAll(xs)?\n  Ok(a * 2)\n}`)
      const toks = Array.from({ length: r.int(0, 5) }, () => r.pick([`${n()}`, '+3', '-0', ' 4', '0x10', '12a', '', '2147483647', '-2147483648', '2147483648', '007']))
      body.push(`  print(twice([${toks.map(S).join(', ')}]))`)
      body.push(`  print(parseInt(${S(r.pick(toks.concat(['9'])))}))`)
    },
    () => { // closures capturing a mutable var
      const v = `cnt${body.length}`
      body.push(`  let ${v} = ${n()}`, `  let k${v}: int[] = [${ns(2).join(', ')}]`)
      body.push(`  let bump${v} = (by: int) => ${v} * by + k${v}[0] - k${v}.len`)
      body.push(`  let fs${v} = [bump${v}, (x: int) => x - ${v}, (x: int) => bump${v}(bump${v}(x) % 1000)]`)
      for (let i = 0; i < r.int(1, 4); i++) body.push(`  print(fs${v}[${r.int(0, 2)}](${n()}))`)
    },
    () => { // chars
      decls.add(`fn shift(s: string, by: int): string {\n  var out: char[] = []\n  for c in s.chars() {\n    let base = if c.isLower() { int('a') } else if c.isUpper() { int('A') } else { -1 }\n    out.push(if base < 0 { c } else { char(base + ((int(c) - base + by) % 26 + 26) % 26) })\n  }\n  fromChars(out)\n}`)
      const s = ws(r.int(1, 4)).join(r.pick([' ', '-', '']))
      body.push(`  print(shift(${S(s)}, ${n()}))`, `  print(${S(s)}.chars())`, `  print(${S(s)}.len)`)
      body.push(`  for c in ${S(s)}.chars() { print("{c} {int(c)} {c.isLetter()} {c.isDigit()}") }`)
    },
    () => { // traits
      decls.add(`trait Part {\n  fn describe(p: Self): string\n  fn healthy(p: Self): bool\n}\ntype Joint = { name: string, angle: float, limit: float }\nfn Joint.describe(j: Joint): string => "{j.name} at {j.angle.fixed(2)}"\nfn Joint.healthy(j: Joint): bool => abs(j.angle) <= j.limit\nfn report<T: Part>(parts: T[]): string[] {\n  var lines: string[] = []\n  for p in parts {\n    let mark = if p.healthy() { "ok" } else { "BAD" }\n    lines.push("{mark} {p.describe()}")\n  }\n  lines\n}`)
      const js = Array.from({ length: r.int(0, 3) }, () => `Joint { name: ${S(r.pick(WORDS))}, angle: ${(n() / 7).toFixed(4)}, limit: ${(r.int(0, 30) / 4).toFixed(2)} }`)
      const jn = `js${body.length}`
      body.push(`  let ${jn}: Joint[] = [${js.join(', ')}]`, `  print(report(${jn}))`)
    },
    () => { // recursive enum tree
      decls.add(`type Tree = | Leaf | Node(Tree, int, Tree)\nfn insert(t: Tree, v: int): Tree => match t {\n  Leaf => Node(Leaf, v, Leaf)\n  Node(l, x, r) => if v < x { Node(insert(l, v), x, r) } else if v > x { Node(l, x, insert(r, v)) } else { t }\n}\nfn walk(t: Tree, out: inout int[]) {\n  match t {\n    Leaf => {}\n    Node(l, x, r) => {\n      walk(l, &out)\n      out.push(x)\n      walk(r, &out)\n    }\n  }\n}\nfn depth(t: Tree): int => match t {\n  Leaf => 0\n  Node(l, _, r) => 1 + max(depth(l), depth(r))\n}`)
      const t = `tr${body.length}`
      body.push(`  var ${t} = Leaf`)
      body.push(`  let vs${t}: int[] = [${ns(r.int(0, 12)).join(', ')}]`, `  for v in vs${t} { ${t} = insert(${t}, v) }`)
      body.push(`  var o${t}: int[] = []`, `  walk(${t}, &o${t})`, `  print(o${t})`, `  print(depth(${t}))`)
    },
    () => { // sortBy / reduce / any / all on records
      const xs = ns(r.int(0, 7))
      body.push(`  let xs${body.length}: int[] = [${xs.join(', ')}]`)
      const v = `xs${body.length - 1}`
      body.push(`  print(${v}.sortBy((a, b) => a > b))`, `  print(${v}.reduce(${n()}, (a, b) => a * 3 % 1009 + b))`)
      body.push(`  print(${v}.any(q => q > ${n()}))`, `  print(${v}.all(q => q % 2 == 0))`)
      body.push(`  print(${v}.map(q => "{q}").join(","))`)
      body.push(`  let ss${v}: string[] = [${ws(r.int(0, 5)).map(S).join(', ')}]`, `  print(ss${v}.sortBy((a, b) => a < b))`)
    },
    () => { // tuples + destructuring
      body.push(`  let (ta${body.length}, tb${body.length}) = (${n()}, ${S(r.pick(WORDS))})`)
      body.push(`  print("{ta${body.length - 1}} {tb${body.length - 1}}")`)
      body.push(`  print([(${n()}, ${r.chance(0.5)}), (${n()}, ${r.chance(0.5)})])`)
    },
    () => { // i64 bit ops
      const a = `${n()}`, b = r.int(0, 63)
      body.push(`  let q${body.length}: i64 = i64(${a}) * i64(${r.pick(['1000003', '2147483647', '-65537', '7'])})`)
      const q = `q${body.length - 1}`
      body.push(`  print(${q}.shl(${b % 32}))`, `  print(${q}.ushr(${b}))`, `  print(${q}.rotl(${b}))`, `  print(${q} ^ ${q}.shr(${r.int(0, 63)}))`)
      body.push(`  print(${q}.lo32())`, `  print(${q}.lo32().u32())`)
    },
  ]
  for (let i = 0, k = r.int(3, 6); i < k; i++) r.pick(frags)()
  return `// fuzz2 seed ${seed}\n${[...decls].join('\n\n')}\n\nfn main() {\n${body.join('\n')}\n}\n`
}
if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(generate2(Number(process.argv[2] ?? 1)))
