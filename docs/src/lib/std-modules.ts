// The standard library as one reference page per module. Signatures and notes come from lib/stdlib.ts (the library's
// own source + src/std-notes.ts), so they cannot drift; this file groups sections into modules and gives each a short
// summary, an example and links. Every example runs through <Tin> at build, so a wrong one fails the build.
import { stdlib, type Entry } from './stdlib'

// pick: this module takes the entries of its sections whose name matches; the module without pick gets the rest
export interface Module { slug: string; title: string; summary: string; sections: string[]; pick?: RegExp; example?: string; seeAlso: [string, string][] }

export const modules: Module[] = [
  { slug: 'strings', title: 'Strings and characters', sections: ['strings', 'formatting-support'],
    summary: 'Text cannot change. Positions and <code>len</code> count bytes. A <code>char</code> is one character.',
    example: `let line = "  name: Ada Lovelace  "
let parts = line.trim().split(": ")
print(parts[1].upper())
print(parts[1].split(" ").map(w => w.slice(0, 1)).join("."))
print("{parts[0].padRight(8, ".")}{parts[1].len}")
print(parseInt("42").or(0) + 1)`,
    seeAlso: [['The language: text', '/ref/language/#strings'], ['Bytes', '/ref/std/bytes/'], ['Json', '/ref/std/json/']] },
  { slug: 'arrays', title: 'Arrays', sections: ['arrays'],
    summary: 'These give a new list and leave the old one: write <code>xs = xs.sort()</code>. Only <code>push</code> and <code>pop</code> change a <code>var</code> in place.',
    example: `let scores = [72, 95, 58, 88]
print(scores.filter(s => s >= 70).map(s => s / 10))
print(sort(scores).reverse().slice(0, 2))
print(scores.reduce(0, (best, s) => max(best, s)))
print(scores.find(s => s < 60))
print("{sum(scores)} over {scores.len}, any perfect: {scores.any(s => s == 100)}")`,
    seeAlso: [['The language: arrays', '/ref/language/#arrays'], ['The language: lambdas', '/ref/language/#lambdas'], ['Map and Set', '/ref/std/map/']] },
  { slug: 'map', title: 'Map and Set', sections: ['map'],
    summary: 'A <code>Map</code> finds values by key. A <code>Set</code> holds each value once. Assigning one copies it.',
    example: `var stock: Map<string, int> = newMap()
stock.set("tea", 4)
stock.set("coffee", 0)
stock["milk"] = 2
stock["milk"] += 1
print("{stock.get("tea")} {stock.get("milk")} {stock.has("coffee")} {stock.len}")
print(stock.keys())
for item, n in stock { print("{item}: {n}") }
var seen = setOf(["tea", "tea", "jam"])
seen.add("bun")
print("{seen} {seen.has("jam")} {seen.len}")`,
    seeAlso: [['Arrays', '/ref/std/arrays/']] },
  { slug: 'option-and-result', title: 'Option and Result', sections: ['option-and-result'],
    summary: 'No null and no exceptions. A value that may be missing is an <code>Option</code>. A call that may fail gives a <code>Result</code>. <code>?</code> passes a failure up.',
    example: `let port = parseInt("8080")
print(port.isSome())
print(parseInt("eighty").or(80))
let r: Result<int, string> = parseInt("x").okOr("not a number")
print(r.isErr())
print(r.ok())`,
    seeAlso: [['The language: Option and Result', '/ref/language/#errors'], ['Built in', '/ref/stdlib/#core-types']] },
  { slug: 'numbers', title: 'Numbers and math', sections: ['numbers'],
    summary: '<code>int</code> is 32-bit. Overflow stops the program.',
    example: `print(max(3, 7))
print(abs(-4))
print(sqrt(2.0).fixed(3))
print(pow(2.0, 10.0))
print(round(2.5) + floor(2.9))
print(1.compare(2))`,
    seeAlso: [['The language: numbers', '/ref/language/#numbers'], ['Bits', '/ref/std/bits/'], ['Traits', '/ref/std/traits/']] },
  { slug: 'bits', title: 'Bits', sections: ['bits'],
    summary: 'Sums that wrap around, for checksums and hashes.',
    example: `print(255.rotl(8))
print(2147483647.wrapAdd(1))
print((-1).u32())`,
    seeAlso: [['Numbers and math', '/ref/std/numbers/'], ['Hashing', '/ref/std/hashing/']] },
  { slug: 'bytes', title: 'Bytes', sections: ['bytes'],
    summary: 'Raw bytes, with hex and base64.',
    example: `let b = "Tin".bytes()
print(b.hex())
print(b.base64())
print(b.at(0))
print(base64Bytes("VGlu").unwrap().text().unwrap())`,
    seeAlso: [['Strings and characters', '/ref/std/strings/'], ['Hashing', '/ref/std/hashing/']] },
  { slug: 'json', title: 'Json', sections: ['json'],
    summary: 'Read and write JSON. <code>fromJson(text)</code> reads into your own type, and <code>toJson(value)</code> writes one. <code>parseJson</code> is for unknown shapes. <code>fromToml</code> and <code>fromCsv</code> work the same way.',
    example: `let j = parseJson(r#"{"name": "Ada", "langs": ["Tin", "C"]}"#).unwrap()
print(j.field("name").asStr())
print(j.field("langs").items().len)
print(j.with("age", Num(36.0)).stringify())
let ages = mapOf([("Ada", 36), ("Alan", 41)])
print(toJson(ages))
let back: Result<Map<string, int>, string> = fromJson(toJson(ages))
print(back.unwrap()["Alan"])`,
    seeAlso: [['Typed replies', '/ref/agents/#typed'], ['Strings and characters', '/ref/std/strings/']] },
  { slug: 'hashing', title: 'Hashing and secure random', sections: ['hashing', 'secure-random'],
    summary: 'Hashes, and safe random values: <code>randomBytes</code> and <code>uuid</code>. Do not use <code>random()</code> for secrets.',
    example: `print(sha256("abc".bytes()).hex())
print(hmacSha256("key".bytes(), "message".bytes()).hex().slice(0, 16))
let token = randomBytes(32)
print(token.len)
print(uuid().len)
print(constantTimeEquals(token, token))`,
    seeAlso: [['Bytes', '/ref/std/bytes/'], ['Bits', '/ref/std/bits/']] },
  { slug: 'sql-values', title: 'SQL values', sections: ['sql-values-std-sqlite-'],
    summary: 'The values that fill the <code>?</code> marks of a <code>std/sqlite</code> statement.',
    seeAlso: [['Hashing and secure random', '/ref/std/hashing/']] },
  { slug: 'files', title: 'Files', sections: ['time-io'], pick: /^(FileStat|readBytes|readFile|writeBytes|writeFile|exists|isDir|listDir|stat|mkdir|mkdirAll|remove|removeAll|tempDir|rename|appendBytes|appendFile|glob)$/,
    summary: 'Read, write and list files. <code>tin caps</code> reports each use.',
    seeAlso: [['Programs', '/ref/std/programs/'], ['tin caps', '/ref/cli/#tools']] },
  { slug: 'programs', title: 'Programs', sections: ['time-io'], pick: /^(exec|execInherit|command|Exec\w*(\.\w+)?)$/,
    summary: 'Run other programs. <code>tin caps</code> reports each use.',
    seeAlso: [['Files', '/ref/std/files/'], ['tin caps', '/ref/cli/#tools']] },
  { slug: 'network', title: 'Network', sections: ['time-io'], pick: /^((Datagram|UdpSocket|TcpListener|TcpConn|WsMessage|WsConn|HttpResponse)(\.\w+)?|fetch|http|wsConnect|tcp\w+|udp\w+|resolve)$/,
    summary: 'HTTP, WebSockets and sockets. <code>tin caps</code> reports each use.',
    seeAlso: [['A server', '/ref/server/'], ['tin caps', '/ref/cli/#tools']] },
  { slug: 'time-io', title: 'Time and input', sections: ['time-io'],
    summary: 'Clocks, input, the environment and tests.',
    example: `let started = now()
sleep(20ms)
print(now() - started >= 20ms)
print(env("TIN_NO_SUCH_VARIABLE").isEmpty())`,
    seeAlso: [['The language: time', '/ref/language/#durations'], ['Files', '/ref/std/files/'], ['Programs', '/ref/std/programs/'], ['Network', '/ref/std/network/']] },
  { slug: 'traits', title: 'Traits', sections: ['traits-the-standard-library-uses-as-bounds'],
    summary: 'The traits that <code>sort</code> and <code>max</code> ask for. Add one to your type to use them.',
    seeAlso: [['The language: traits', '/ref/language/#traits'], ['Numbers and math', '/ref/std/numbers/']] },
  { slug: 'voice', title: 'Voice', sections: ['talking-agents-speech-to-speech-'],
    summary: 'The types a <code>voice agent</code> session uses.',
    seeAlso: [['Voice agents', '/ref/agents/#voice']] },
]

/** Each module with its entries, in library order. Throws if a library section is in no module (so none goes missing). */
export function moduleEntries(): (Module & { entries: Entry[] })[] {
  const lib = stdlib()
  const claimed = new Set(modules.flatMap((m) => m.sections))
  const lost = lib.filter((s) => !claimed.has(s.id)).map((s) => s.id)
  if (lost.length) throw new Error(`std-modules: library sections in no module: ${lost.join(', ')} (add them in docs/src/lib/std-modules.ts)`)
  const taken = (m: Module, name: string) => modules.some((o) => o !== m && o.pick && o.sections.some((id) => m.sections.includes(id)) && o.pick.test(name))
  return modules.map((m) => ({ ...m, entries: lib.filter((s) => m.sections.includes(s.id)).flatMap((s) => s.entries).filter((e) => (m.pick ? m.pick.test(e.name) : !taken(m, e.name))) }))
}

export const symbolId = (name: string) => name.replace(/[^A-Za-z0-9]+/g, '-')
