// Sharing (src/checker.ts SHARE) is sound only while no string or enum block is written once a second value may hold
// it. Two checks keep that true. The standard library: every function that writes memory directly is listed here with
// why it cannot reach a held block, so a new writer fails until someone has looked. The checker's own IR: a store into
// a string or enum value goes into a block the same function has just allocated.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from '../src/parser.ts'
import { check } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { PRELUDE } from '../src/prelude.ts'
import { SERVE_PRELUDE } from '../src/serve-prelude.ts'
import { ROBOT_PRELUDE, ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE } from '../src/robot-prelude.ts'
import { STD_SOURCES } from '../src/std-sources.ts'

const root = join(import.meta.dirname, '..')

/** The intrinsics and standard-library functions that write memory at an address they are given. */
// (__host_bytes_encode / __host_bytes_decode: the host writes a base64 or hex part at the address it is given)
const WRITES = new Set(['__store32', '__store8', '__store64', '__copy', '__store_be', '__host_bytes_encode', '__host_bytes_decode', '__host_digest'])

/**
 * Every standard-library function that calls one of WRITES. NEW: it writes only into blocks it (or its caller, for a
 * helper) has just allocated. ARRAY: it writes an array's header or items; arrays are never shared. COUNT: it writes the
 * holder count of a closure or task record, which is neither a string nor an enum. HELD: it may be handed a shared block
 * and asks __unheld first.
 */
const REVIEWED: Record<string, 'NEW' | 'ARRAY' | 'COUNT' | 'HELD'> = {
  '__str_concat': 'NEW',
  '__copy_str': 'NEW',
  '__make_str': 'NEW',
  '__copy_bytes': 'NEW', // only to the block its caller just allocated
  '__raw_str_append_i64': 'NEW', // only to the block __raw_str_append_bytes just gave it (new, or held by no one else)
  // an interpolation: the block __raw_str_room allocated, then appended in place where __unheld says it is o's alone
  '__raw_str_room': 'NEW',
  __raw_str_append_int: 'HELD',
  // the float printer: only into the string __float_to_str just allocated (__f64_write, __put_digits and __put_short
  // write where it tells them)
  '__float_to_str': 'NEW',
  '__f64_write': 'NEW',
  '__put_digits': 'NEW',
  '__put_short': 'NEW',
  // x.fixed(n): only into the string it just allocated
  '__float_fixed': 'NEW',
  // Json.stringify's writer: only into the text block it allocated itself (and grows by a new allocation)
  '__raw_json_text': 'NEW',
  '__raw_jw_arr': 'NEW',
  '__raw_jw_obj': 'NEW',
  '__raw_jw_scalar': 'NEW',
  '__raw_jw_str': 'NEW',
  '__raw_jw_esc': 'NEW',
  '__raw_jw_num': 'NEW',
  '__raw_jw_room': 'NEW',
  // (and JSON.stringify(j, null, 2), a server's replies without JavaScript, the same way)
  '__raw_json_pretty': 'NEW',
  '__raw_jw_pretty': 'NEW',
  '__raw_jw_line': 'NEW',
  // parseJson: into its own stack, key table and key index (int blocks it allocated), and into the header, items and
  // pairs of an array or object it has just allocated
  '__raw_jarr': 'NEW',
  '__raw_jobj': 'NEW',
  '__raw_jgrow': 'NEW',
  '__raw_jkey': 'NEW',
  '__raw_json_arr': 'NEW',
  '__raw_json_obj': 'NEW',
  '__raw_jidx_put': 'NEW',
  '__raw_jidx_at': 'NEW',
  // Json.items: the header and items of the array it has just allocated
  '__raw_json_items': 'NEW',
  '__int_to_str': 'NEW',
  '__char_to_str': 'NEW',
  'fromChars': 'NEW',
  '__map_bytes': 'NEW',
  // Both return the input untouched on a full range. Otherwise they write the length
  // and copy the selected bytes into a fresh __alloc(4 + len) block.
  'string.slice': 'NEW',
  'string.trim': 'NEW',
  'string.repeat': 'NEW',
  'string.replace': 'NEW',
  'encodeUri': 'NEW',
  'escapeHtml': 'NEW',
  '__put_text': 'NEW',
  'string.reverse': 'NEW',
  'join': 'NEW',
  '__bytes_new': 'NEW',
  'bytesOf': 'NEW',
  'base64Bytes': 'NEW',
  'hexBytes': 'NEW',
  'Bytes.slice': 'NEW',
  'Bytes.concat': 'NEW',
  'Bytes.hex': 'NEW',
  'Bytes.base64': 'NEW',
  '__b64_groups': 'NEW', // base64Bytes' decoding table: only the block it allocates and returns
  '__url_decode': 'NEW',
  'HttpResponse.body': 'NEW',
  '__copy_flat': 'NEW',
  // __host_digest writes only the new Bytes block, which is freed on a Keccak miss.
  'sha1': 'NEW',
  'sha256': 'NEW',
  'sha512': 'NEW',
  'hmacSha256': 'NEW',
  'hmacSha512': 'NEW',
  '__keccak256_host': 'NEW',
  'pbkdf2Sha256': 'NEW',
  '__sha256_block': 'NEW',
  '__sha256_init_at': 'NEW',
  '__store_be': 'NEW',
  // the hashes' Tin code (where the host has no digest): only into the scratch block the hash function just allocated,
  // and the digest into the Bytes block its caller (sha256, hmacSha512, ...) just made with __bytes_new
  '__sha256_k_at': 'NEW',
  '__sha256_run': 'NEW',
  '__sha512_scratch': 'NEW',
  '__sha512_run': 'NEW',
  '__sha512_block': 'NEW',
  '__sha1_block': 'NEW',
  '__pad_tail': 'NEW',
  '__hmac_to': 'NEW',
  'Image.png': 'NEW',
  '__png_tag': 'NEW',
  '__png_u32': 'NEW',
  '__arr_grow': 'ARRAY',
  '__slot_remove': 'ARRAY',
  // a Map's hash index (an int[]): its hint, its slots of hash and entry position
  '__map_find': 'ARRAY',
  'Map.set': 'ARRAY',
  '__index_put': 'ARRAY',
  '__index_remove': 'ARRAY',
  '__drop_replace': 'ARRAY',
  '__copy_fn': 'COUNT',
  '__copy_task': 'COUNT',
  '__copy_res': 'COUNT',
  '__drop_fn': 'COUNT',
  __raw_str_append_bytes: 'HELD',
}

function writers(text: string): string[] {
  const out: string[] = []
  for (const d of parse(text, true) as any[]) {
    if (d.k !== 'fn' || !d.body) continue
    let writes = false
    const seen = new Set<unknown>()
    const walk = (n: any) => {
      if (writes || !n || typeof n !== 'object' || seen.has(n)) return
      seen.add(n)
      if (n.k === 'ident' && WRITES.has(n.name)) writes = true
      for (const v of Object.values(n)) walk(v)
    }
    walk(d.body)
    if (writes) out.push(d.name)
  }
  return out
}

test('every standard-library function that writes memory directly has been looked at for sharing', () => {
  const libs = [PRELUDE, SERVE_PRELUDE, ROBOT_PRELUDE, ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE, ...Object.values(STD_SOURCES as Record<string, string>)]
  const found = new Set<string>()
  for (const text of libs) {
    // std modules are ordinary Tin: they cannot name an intrinsic, and parse as user code
    let names: string[] = []
    try { names = writers(text) } catch { assert.ok(!/\b__(store32|store8|store64|copy|store_be)\(/.test(text), 'a library that does not parse as the prelude writes memory') }
    for (const n of names) found.add(n)
  }
  const unreviewed = [...found].filter((n) => !(n in REVIEWED)).sort()
  assert.deepEqual(unreviewed, [], 'say in REVIEWED why each of these never writes into a string or enum another value may hold')
  assert.deepEqual(Object.keys(REVIEWED).filter((n) => !found.has(n)).sort(), [], 'REVIEWED names a function that no longer writes memory')
  assert.match(PRELUDE, /fn __raw_str_append_bytes[\s\S]{0,200}?__unheld\(pa\)/, 'the in-place append asks whether the string is held')
  assert.match(PRELUDE, /fn __raw_str_append_int[\s\S]{0,600}?__unheld\(pa\)/, "an interpolation's int digits go in place only when the string is held by no one else")
})

test('the checker writes into a string or enum value only where it has just allocated it', () => {
  const files: string[] = []
  for (const dir of ['examples', 'tests/poison', 'bench/programs', 'compiler']) {
    for (const f of readdirSync(join(root, dir), { recursive: true }) as string[]) if (f.endsWith('.tin') && (dir !== 'compiler' || f === 'tinc.tin')) files.push(join(root, dir, f))
  }
  let programs = 0, stores = 0
  const bad: string[] = []
  for (const file of files) {
    let program: ReturnType<typeof check>
    try { program = check(bundle(file, readFileSync(file, 'utf8')).src) } catch { continue }
    programs++
    for (const fn of program.funcs) {
      const fresh = new Set<number>()
      const found: any[] = []
      const seen = new Set<unknown>()
      const walk = (n: any) => {
        if (!n || typeof n !== 'object' || seen.has(n)) return
        seen.add(n)
        if (n.k === 'set' && n.v?.k === 'alloc') fresh.add(n.id)
        if ((n.k === 'store' || n.k === 'copy') && ['string', 'enum'].includes((n.p ?? n.d)?.t?.k)) found.push(n.p ?? n.d)
        for (const [key, v] of Object.entries(n)) if (key !== 't' && key !== 'fn') walk(v)
      }
      walk(fn.body)
      for (const p of found) {
        stores++
        if (!(p.k === 'local' && fresh.has(p.id))) bad.push(`${file.slice(root.length + 1)} ${fn.name}`)
      }
    }
  }
  assert.ok(programs > 100 && stores > 100, `${programs} programs, ${stores} stores`)
  assert.deepEqual([...new Set(bad)], [])
})
