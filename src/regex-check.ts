// A literal pattern given to std/regex's compile is checked when the program compiles: the same parse as
// std/regex.tin, step for step and with the same messages (tests/regex.test.ts compares them on every error case and on
// random patterns), so `regex.compile("(a")` is an error at the pattern instead of an Err at run time. tinc calls
// std/regex itself (compiler/check.tin regexLiteral).

type Node =
  | { k: 'lit' }
  | { k: 'cls' }
  | { k: 'cat'; items: Node[] }
  | { k: 'alt'; alts: Node[] }
  | { k: 'rep'; x: Node; lo: number; hi: number }
  | { k: 'grp'; x: Node; cap: number }
  | { k: 'anchor' }

const MAX_PROG = 20000

class Fail extends Error {}

/** Why std/regex's compile(pattern) would answer Err, or undefined when it compiles. */
export function regexError(pattern: string): string | undefined {
  let icase = false
  let src = pattern
  if (src.startsWith('(?i)')) {
    icase = true
    src = src.slice(4)
  }
  void icase
  const p = new TextEncoder().encode(src)
  const shown = src
  let at = 0
  let groups = 0
  const names: string[] = ['']
  let err = ''
  const fail = (why: string): Node => {
    if (err === '') err = `regex: ${why} at byte ${at} of '${shown}'`
    throw new Fail()
  }
  const cpAt = (i: number): [number, number] => {
    const b0 = p[i]
    if (b0 < 128) return [b0, 1]
    const n = b0 >= 240 ? 4 : b0 >= 224 ? 3 : b0 >= 192 ? 2 : 1
    if (n === 1 || i + n > p.length) return [b0, 1]
    let c = n === 2 ? b0 % 32 : n === 3 ? b0 % 16 : b0 % 8
    for (let k = 1; k < n; k++) c = c * 64 + (p[i + k] % 64)
    return [c, n]
  }
  const isWord = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
  const hexVal = (c: number) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1)
  const isClassEsc = (c: number) => c === 100 || c === 68 || c === 119 || c === 87 || c === 115 || c === 83
  const chr = (c: number) => String.fromCodePoint(c)
  const escLit = (c: number): number => {
    const simple: Record<number, number> = { 110: 10, 116: 9, 114: 13, 102: 12, 118: 11, 48: 0 }
    if (c in simple) return simple[c]
    if (c === 120) {
      let v = 0
      if (at < p.length && p[at] === 123) {
        at++
        let n = 0
        while (at < p.length && p[at] !== 125) {
          const h = hexVal(p[at])
          if (h < 0 || n >= 6) fail('a bad \\x{...} escape')
          v = v * 16 + h
          n++
          at++
        }
        if (at >= p.length || n === 0 || v > 1114111) fail('a bad \\x{...} escape')
        at++
        return v
      }
      for (let k = 0; k < 2; k++) {
        const h = at < p.length ? hexVal(p[at]) : -1
        if (h < 0) fail('\\x needs two hex digits')
        v = v * 16 + h
        at++
      }
      return v
    }
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
      if (c >= 49 && c <= 57) fail(`backreferences (\\${c - 48}) are not supported: they cannot be matched in linear time`)
      else fail(`unknown escape \\${chr(c)}`)
    }
    return c
  }
  const parseClass = (): Node => {
    if (at < p.length && p[at] === 94) at++
    let first = true
    for (;;) {
      if (at >= p.length) fail('a [ without a ]')
      if (p[at] === 93 && !first) {
        at++
        break
      }
      first = false
      let lo: number
      const [c0, w0] = cpAt(at)
      at += w0
      if (c0 === 92) {
        if (at >= p.length) fail('a \\ at the end')
        const e = p[at]
        at++
        if (isClassEsc(e)) continue
        lo = escLit(e)
      } else lo = c0
      let hi = lo
      if (at + 1 < p.length && p[at] === 45 && p[at + 1] !== 93) {
        at++
        const [c1, w1] = cpAt(at)
        at += w1
        if (c1 === 92) {
          if (at >= p.length) fail('a \\ at the end')
          const e = p[at]
          at++
          hi = escLit(e)
        } else hi = c1
        if (hi < lo) fail(`a range out of order (${chr(lo)}-${chr(hi)})`)
      }
    }
    return { k: 'cls' }
  }
  const readInt = (): number => {
    let v = -1
    while (at < p.length && p[at] >= 48 && p[at] <= 57) {
      v = (v < 0 ? 0 : v) * 10 + p[at] - 48
      if (v > 1000) v = 1001
      at++
    }
    return v
  }
  const parseRep = (atom: Node): Node => {
    let node = atom
    while (at < p.length) {
      const b = p[at]
      let lo: number
      let hi: number
      if (b === 42) (lo = 0), (hi = -1), at++
      else if (b === 43) (lo = 1), (hi = -1), at++
      else if (b === 63) (lo = 0), (hi = 1), at++
      else if (b === 123) {
        const save = at
        at++
        const n = readInt()
        let m = n
        if (at < p.length && p[at] === 44) {
          at++
          m = readInt()
        }
        if (n < 0 || at >= p.length || p[at] !== 125) {
          at = save
          return node
        }
        at++
        if (n > 1000 || m > 1000) fail('a repeat count over 1000')
        if (m >= 0 && m < n) fail(`{${n},${m}} has its counts in the wrong order`)
        lo = n
        hi = m
      } else return node
      if (at < p.length && p[at] === 63) at++
      if (node.k === 'anchor') fail('nothing to repeat before this')
      if (node.k === 'rep') fail('a repeat of a repeat (add a group: (x*)*)')
      node = { k: 'rep', x: node, lo, hi }
    }
    return node
  }
  const parseAtom = (depth: number): Node => {
    if (depth > 200) fail('groups nested more than 200 deep')
    const [c, w] = cpAt(at)
    at += w
    if (c === 46) return { k: 'lit' }
    if (c === 94 || c === 36) return { k: 'anchor' }
    if (c === 91) return parseClass()
    if (c === 42 || c === 43 || c === 63) fail(`nothing to repeat before this ${chr(c)}`)
    if (c === 40) {
      let cap = -1
      let name = ''
      if (at + 1 < p.length && p[at] === 63) {
        const k = p[at + 1]
        if (k === 58) at += 2
        else if (k === 60 || (k === 80 && at + 2 < p.length && p[at + 2] === 60)) {
          at += k === 60 ? 2 : 3
          const from = at
          while (at < p.length && isWord(p[at])) at++
          if (at >= p.length || p[at] !== 62 || at === from) fail('a group name is letters, digits and _, then >')
          name = new TextDecoder().decode(p.slice(from, at))
          if (names.includes(name)) fail(`two groups are named '${name}'`)
          at++
          cap = ++groups
        } else if (k === 61 || k === 33 || k === 60) fail('lookaround ((?= (?! (?<=) is not supported: it cannot be matched in linear time')
        else fail(`unknown group (?${chr(k)}`)
      } else cap = ++groups
      while (names.length <= cap) names.push('')
      if (cap >= 0) names[cap] = name
      const inner = parseAlt(depth + 1)
      if (at >= p.length || p[at] !== 41) fail('a ( without a )')
      at++
      return { k: 'grp', x: inner, cap }
    }
    if (c === 41) fail('a ) without a (')
    if (c === 92) {
      if (at >= p.length) fail('a \\ at the end')
      const e = p[at]
      at++
      if (e === 98 || e === 66) return { k: 'anchor' }
      if (isClassEsc(e)) return { k: 'cls' }
      escLit(e)
      return { k: 'lit' }
    }
    return { k: 'lit' }
  }
  const parseCat = (depth: number): Node => {
    const items: Node[] = []
    while (at < p.length) {
      const b = p[at]
      if (b === 124 || b === 41) break
      items.push(parseRep(parseAtom(depth)))
    }
    return items.length === 1 ? items[0] : { k: 'cat', items }
  }
  const parseAlt = (depth: number): Node => {
    const alts = [parseCat(depth)]
    while (at < p.length && p[at] === 124) {
      at++
      alts.push(parseCat(depth))
    }
    return alts.length === 1 ? alts[0] : { k: 'alt', alts }
  }
  // std/regex.tin gen: the instructions a node compiles to (a lit under (?i) is one class instead of one char)
  const size = (n: Node): number => {
    switch (n.k) {
      case 'lit':
      case 'cls':
      case 'anchor':
        return 1
      case 'cat':
        return n.items.reduce((s, x) => s + size(x), 0)
      case 'alt':
        return n.alts.reduce((s, x) => s + size(x), 0) + 2 * (n.alts.length - 1)
      case 'rep': {
        const x = size(n.x)
        return n.lo * x + (n.hi < 0 ? x + 2 : (n.hi - n.lo) * (x + 1))
      }
      case 'grp':
        return size(n.x) + (n.cap >= 0 ? 2 : 0)
    }
  }
  let tree: Node
  try {
    tree = parseAlt(0)
    if (at < p.length) fail('a ) without a (')
  } catch (e) {
    if (e instanceof Fail) return err
    throw e
  }
  if (size(tree) + 3 > MAX_PROG) return `regex: '${pattern}' is too big once its repeats are spelled out (over ${MAX_PROG} steps)`
  return undefined
}
