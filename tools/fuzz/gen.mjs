// Random well-typed Tin programs for the differential fuzzer.
//   node tools/fuzz/gen.mjs <seed>        prints one program
// Deterministic per seed (xorshift32). Programs stay small, terminate, and print every value they make.
export function rng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296 }
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = (xs) => xs[Math.floor(next() * xs.length)]
  const chance = (p) => next() < p
  return { next, int, pick, chance }
}

const EDGE_INT = [0, 1, -1, 2, 7, 10, 31, 255, 1000, 65535, 46340, -46341, 2147483647, -2147483648]
const EDGE_FLOAT = ['0.0', '1.0', '-1.0', '0.5', '0.1', '2.5', '1e9', '1e21', '1e-7', '3.141592653589793', '123456.789', '-0.0', '1e300', '5e-324']
const WORDS = ['', 'a', 'tin', 'héllo', 'x y', 'ünï', '42', 'robot', 'émoji 🤖']

export function generate(seed) {
  const r = rng(seed)
  const fns = [] // {name, params:[types], ret}
  let lines = []
  let uid = 0
  const fresh = (p) => `${p}${uid++}`

  // scope: array of {name, type, mutable}
  function varsOf(scope, t) { return scope.filter((v) => v.type === t) }

  function intLit() {
    if (r.chance(0.3)) { const v = r.pick(EDGE_INT); return v < 0 ? `(${v})` : `${v}` }
    const v = r.int(-50, 50); return v < 0 ? `(${v})` : `${v}`
  }
  function floatLit() {
    if (r.chance(0.4)) { const v = r.pick(EDGE_FLOAT); return v.startsWith('-') ? `(${v})` : v }
    const v = (r.int(-5000, 5000) / r.pick([1, 4, 8, 10, 100, 3])).toString()
    const s = v.includes('.') || v.includes('e') ? v : v + '.0'
    return s.startsWith('-') ? `(${s})` : s
  }
  function strLit() { return JSON.stringify(r.pick(WORDS)) }

  function expr(t, scope, d) {
    const leaf = d <= 0 || r.chance(0.25)
    const vs = varsOf(scope, t)
    if (leaf) {
      if (vs.length && r.chance(0.6)) return r.pick(vs).name
      if (t === 'Pt') return `(Pt { x: ${intLit()}, y: ${floatLit()}, n: ${strLit()} })`
      if (t === 'Sh') return r.pick([`Circle(${floatLit()})`, `(Rect { w: ${intLit()}, h: ${intLit()} })`, 'Empty'])
      if (t === 'i64' && r.chance(0.2)) return `i64(${r.pick(['9223372036854775807', '-9223372036854775807', '4294967296', '3037000499', '-1'])})`
      return t === 'int' ? intLit() : t === 'float' ? floatLit() : t === 'bool' ? r.pick(['true', 'false']) : t === 'i64' ? `i64(${intLit()})` : strLit()
    }
    const e = (tt) => expr(tt, scope, d - 1)
    const callable = fns.filter((f) => f.ret === t)
    if (callable.length && r.chance(0.15)) {
      const f = r.pick(callable)
      return `${f.name}(${f.params.map((p) => e(p)).join(', ')})`
    }
    switch (t) {
      case 'int': return r.pick([
        () => `(${e('int')} + ${e('int')})`,
        () => `(${e('int')} - ${e('int')})`,
        () => `(${e('int')} * ${e('int')})`,
        () => `(${e('int')} / ${r.chance(0.9) ? `(${e('int')} % 7 + 8)` : e('int')})`,
        () => `(${e('int')} % ${r.chance(0.9) ? `(${e('int')} % 5 + 6)` : e('int')})`,
        () => `(${e('int')} & ${e('int')})`,
        () => `(${e('int')} | ${e('int')})`,
        () => `(${e('int')} ^ ${e('int')})`,
        () => `${e('int')}.shl(${r.int(0, 31)})`,
        () => `${e('int')}.shr(${r.int(0, 31)})`,
        () => `(-${e('int')})`,
        () => `(if ${e('bool')} { ${e('int')} } else { ${e('int')} })`,
        () => `int(${e('float')})`,
        () => `${e('string')}.len`,
        () => `${e('int')}.abs()`,
        () => `${e('int')}.min(${e('int')})`,
        () => `${e('int')}.max(${e('int')})`,
        () => `${e('string')}.indexOf(${e('string')})`,
        () => `rec(${e('int')} % 40, ${e('int')})`,
        () => `${e('Pt')}.x`,
        () => `match ${e('Sh')} { Circle(r) => int(r.min(1e6).max(-1e6))\n Rect { w, h: 0 } => w\n Rect { w, h } => (w % 1000) * (h % 1000)\n Empty => ${e('int')} }`,
        () => `${e('int')}.wrapMul(${e('int')})`,
        () => `match ${e('int')} { 0 => ${e('int')}\n 1 => ${e('int')}\n n if n < 0 => ${e('int')}\n _ => ${e('int')} }`,
      ])()
      case 'i64': return r.pick([
        () => `(${e('i64')} + ${e('i64')})`,
        () => `(${e('i64')} * ${e('i64')})`,
        () => `(${e('i64')} - ${e('i64')})`,
        () => `(${e('i64')} / i64(${e('int')} % 9 + 10))`,
        () => `(${e('i64')} % i64(${e('int')} % 9 + 10))`,
        () => `(${e('i64')} ^ ${e('i64')})`,
        () => `i64(${e('int')})`,
      ])()
      case 'float': return r.pick([
        () => `(${e('float')} + ${e('float')})`,
        () => `(${e('float')} - ${e('float')})`,
        () => `(${e('float')} * ${e('float')})`,
        () => `(${e('float')} / ${e('float')})`,
        () => `float(${e('int')})`,
        () => `${e('float')}.${r.pick(['floor', 'ceil', 'abs', 'sqrt', 'round'])}()`,
        () => `${e('float')}.${r.pick(['min', 'max'])}(${e('float')})`,
        () => `${e('Pt')}.y`,
        () => `area(${e('Sh')})`,
        () => `(-${e('float')})`,
        () => `(if ${e('bool')} { ${e('float')} } else { ${e('float')} })`,
      ])()
      case 'bool': return r.pick([
        () => `(${e('int')} < ${e('int')})`,
        () => `(${e('int')} == ${e('int')})`,
        () => `(${e('int')} >= ${e('int')})`,
        () => `(${e('float')} < ${e('float')})`,
        () => `(${e('float')} == ${e('float')})`,
        () => `(${e('string')} == ${e('string')})`,
        () => `(${e('i64')} > ${e('i64')})`,
        () => `${e('string')}.${r.pick(['contains', 'startsWith'])}(${e('string')})`,
        () => `(${e('bool')} && ${e('bool')})`,
        () => `(${e('bool')} || ${e('bool')})`,
        () => `(!${e('bool')})`,
      ])()
      case 'string': return r.pick([
        () => `"<{${e('int')}}|{${e('float')}}>"`,
        () => `"{${e('bool')}}:{${e('i64')}}"`,
        () => `(${e('string')} + ${e('string')})`,
        () => `${e('string')}.${r.pick(['upper', 'lower', 'trim', 'reverse'])}()`,
        () => `${e('string')}.replace(${e('string')}, ${e('string')})`,
        () => `${e('string')}.repeat(${r.int(0, 3)})`,
        () => `${e('string')}.slice(${r.int(0, 3)}, ${r.int(0, 6)})`,
        () => `${e('float')}.fixed(${r.int(0, 12)})`,
        () => `${e('string')}.split(${JSON.stringify(r.pick([' ', 'l', ',', 'é', '']))}).join(${JSON.stringify(r.pick(['-', '', '🤖']))})`,
        () => `"{${e('Pt')}} {${e('Sh')}}"`,
        () => `${e('Pt')}.n`,
        () => `(if ${e('bool')} { ${e('string')} } else { ${e('string')} })`,
      ])()
      case 'Pt': return r.pick([
        () => `(Pt { x: ${e('int')}, y: ${e('float')}, n: ${e('string')} })`,
        () => `(if ${e('bool')} { ${e('Pt')} } else { ${e('Pt')} })`,
      ])()
      case 'Sh': return r.pick([
        () => `Circle(${e('float')})`,
        () => `(Rect { w: ${e('int')}, h: ${e('int')} })`,
        () => `(if ${e('bool')} { ${e('Sh')} } else { Empty })`,
      ])()
    }
  }

  const TYPES = ['int', 'int', 'int', 'float', 'float', 'bool', 'string', 'string', 'i64', 'Pt', 'Sh']

  function stmts(scope, n, d, out, ind, inLoop) {
    for (let i = 0; i < n; i++) {
      const k = r.int(0, 9)
      if (k <= 2) {
        const t = r.pick(TYPES), name = fresh('v'), mut = r.chance(0.5)
        out.push(`${ind}${mut ? 'var' : 'let'} ${name}${r.chance(0.3) ? ': ' + t : ''} = ${expr(t, scope, d)}`)
        scope = [...scope, { name, type: t, mutable: mut }]
        if (r.chance(0.5)) out.push(`${ind}print(${name})`)
      } else if (k === 3) {
        const m = scope.filter((v) => v.mutable)
        if (m.length) { const v = r.pick(m); out.push(`${ind}${v.name} = ${expr(v.type, scope, d)}`); out.push(`${ind}print(${v.name})`) }
      } else if (k === 4) {
        out.push(`${ind}print(${expr(r.pick(TYPES), scope, d)})`)
      } else if (k === 5 && d > 0) {
        out.push(`${ind}if ${expr('bool', scope, d - 1)} {`)
        stmts(scope, r.int(1, 3), d - 1, out, ind + '  ', inLoop)
        out.push(`${ind}} else {`)
        stmts(scope, r.int(1, 2), d - 1, out, ind + '  ', inLoop)
        out.push(`${ind}}`)
      } else if (k === 6 && d > 0) {
        const iv = fresh('i')
        out.push(`${ind}for ${iv} in ${r.int(-2, 3)}..${r.int(0, 6)} {`)
        stmts([...scope, { name: iv, type: 'int', mutable: false }], r.int(1, 3), d - 1, out, ind + '  ', true)
        out.push(`${ind}}`)
      } else if (k === 7 && d > 0) {
        // array of ints: build, fold, print
        const a = fresh('xs'), acc = fresh('acc'), x = fresh('x')
        out.push(`${ind}var ${a}: int[] = [${Array.from({ length: r.int(0, 4) }, () => expr('int', scope, 1)).join(', ')}]`)
        out.push(`${ind}${a}.push(${expr('int', scope, d - 1)})`)
        out.push(`${ind}print(${a})`)
        out.push(`${ind}var ${acc} = 0`)
        out.push(`${ind}for ${x} in ${a} { ${acc} = (${acc} ^ ${x}) % 100000 }`)
        out.push(`${ind}print("${a} {${a}.len} {${acc}}")`)
        if (r.chance(0.5)) out.push(`${ind}print(${a}.map((q: int) => float(q) / ${floatLit()}).filter((q: float) => q < ${floatLit()}))`)
        if (r.chance(0.3)) out.push(`${ind}print(${a}.sort())`)
        scope = [...scope, { name: acc, type: 'int', mutable: true }]
      } else if (k === 8 && d > 0) {
        const c = fresh('c'), steps = fresh('n')
        out.push(`${ind}var ${steps} = 0`)
        out.push(`${ind}var ${c} = ${expr('int', scope, d - 1)}`)
        out.push(`${ind}loop {`)
        out.push(`${ind}  ${steps} += 1`)
        out.push(`${ind}  ${c} = ${c} / 2 + ${r.int(-3, 3)}`)
        out.push(`${ind}  if ${steps} >= ${r.int(1, 12)} || ${c} == 0 { break }`)
        out.push(`${ind}}`)
        out.push(`${ind}print("${c}={${c}} after {${steps}}")`)
      } else if (k === 9 && d > 0) {
        const f = fresh('f'), p = fresh('p')
        out.push(`${ind}let ${f} = (${p}: int) => ${expr('int', [...scope.filter((v) => !v.mutable), { name: p, type: 'int' }], d - 1)}`)
        out.push(`${ind}print(${f}(${expr('int', scope, 1)}))`)
      }
    }
  }

  lines.push(`type Pt = { x: int, y: float, n: string }
type Sh = | Circle(float) | Rect { w: int, h: int } | Empty

fn area(s: Sh): float => match s {
  Circle(r) => r * r * 3.0
  Rect { w, h } => float(w) * float(h)
  Empty => 0.0
}

fn rec(n: int, acc: int): int {
  if n <= 0 { acc } else { rec(n - 1, (acc % 1000003) * 31 % 1000003 + n) }
}
`)
  // top-level functions
  const nf = r.int(0, 3)
  for (let i = 0; i < nf; i++) {
    const name = fresh('fn'), ret = r.pick(TYPES)
    const params = Array.from({ length: r.int(0, 3) }, () => r.pick(TYPES))
    const scope = params.map((t, j) => ({ name: `a${j}`, type: t, mutable: false }))
    const body = expr(ret, scope, 3)
    lines.push(`fn ${name}(${params.map((t, j) => `a${j}: ${t}`).join(', ')}): ${ret} {\n  ${body}\n}\n`)
    fns.push({ name, params, ret })
  }
  const body = []
  stmts([], r.int(4, 12), 3, body, '  ', false)
  lines.push(`fn main() {\n${body.join('\n')}\n}\n`)
  return `// fuzz seed ${seed}\n` + lines.join('\n')
}

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(generate(Number(process.argv[2] ?? 1)))
