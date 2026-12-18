// The registry's package archive: a deterministic ustar `.tar` of source files. No node:* imports, so the tin.ad
// Worker reads archives with the same code as the CLI (tinc has its own reader in Tin, kept identical by tests).
//
// Deterministic: regular files only, sorted by path, mode 0644, uid/gid 0, mtime 0, empty user/group names. The same
// files give the same bytes, so the sha256 of the .tar is the package's identity (tin.lock pins it).
// Refused on both pack and unpack: absolute paths, `..`, backslashes, control characters, links and devices, duplicate
// paths (also after case folding: macOS and Windows would merge them), too many files, too many bytes. Nothing in an
// archive ever runs: installing is checking the hash and writing these files.

export interface ArchiveFile {
  path: string
  data: Uint8Array
}

export const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024
export const MAX_ARCHIVE_FILES = 2000
const MAX_PATH = 255

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })

/** Device names Windows reserves in any folder and with any extension (CON.tin is the console). */
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i

/**
 * Why a path may not be in a package, or '' when it may. Segments are ASCII letters, digits, '.', '-' and '_' only:
 * that rules out Unicode look-alikes and normalization twins (APFS merges NFC/NFD), bidi and zero-width spoofing,
 * NTFS streams (a.tin:x), and spaces; plus no hidden segments, no trailing '.', no Windows device names.
 */
export function badPath(p: string): string {
  if (!p) return 'an empty path'
  if (p.length > MAX_PATH) return `a path longer than ${MAX_PATH} bytes`
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'an absolute path'
  if (p.includes('\\')) return 'a backslash'
  for (const part of p.split('/')) {
    if (part === '' || part === '.' || part === '..') return `a '${part || '//'}' path segment`
    if (!/^[A-Za-z0-9._-]+$/.test(part)) return `the segment ${JSON.stringify(part)} (only ASCII letters, digits, '.', '-' and '_' are allowed)`
    if (part.startsWith('.')) return `the hidden segment ${JSON.stringify(part)}`
    if (part.endsWith('.')) return `the segment ${JSON.stringify(part)} ending in '.' (Windows drops it)`
    if (DEVICE.test(part.split('.')[0])) return `the segment ${JSON.stringify(part)} (a Windows device name)`
  }
  return ''
}

function checkSet(files: { path: string; size: number }[]): void {
  if (files.length > MAX_ARCHIVE_FILES) throw new Error(`a package has at most ${MAX_ARCHIVE_FILES} files; this one has ${files.length}`)
  const seen = new Set<string>()
  let total = 0
  for (const f of files) {
    const why = badPath(f.path)
    if (why) throw new Error(`package file ${JSON.stringify(f.path)}: ${why} is not allowed`)
    const key = f.path.toLowerCase()
    if (seen.has(key)) throw new Error(`package file ${JSON.stringify(f.path)} appears twice (paths may not differ only in case)`)
    seen.add(key)
    total += f.size
  }
  if (total > MAX_ARCHIVE_BYTES) throw new Error(`a package is at most ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB of files; this one is ${total - MAX_ARCHIVE_BYTES} byte${total - MAX_ARCHIVE_BYTES === 1 ? "" : "s"} over`)
}

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, '0') + '\0'
}

/** ustar splits a long path at a '/' into prefix (≤ 155) and name (≤ 100). */
function splitPath(p: string): [string, string] {
  const b = enc.encode(p)
  if (b.length <= 100) return ['', p]
  for (let i = p.length - 1; i > 0; i--) {
    if (p[i] !== '/') continue
    const prefix = p.slice(0, i)
    const name = p.slice(i + 1)
    if (enc.encode(prefix).length <= 155 && enc.encode(name).length <= 100) return [prefix, name]
  }
  throw new Error(`package file ${JSON.stringify(p)}: the path is too long for the archive (split it into shorter folders)`)
}

/** The archive of these files: sorted, deterministic bytes. */
export function pack(files: ArchiveFile[]): Uint8Array<ArrayBuffer> {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  checkSet(sorted.map((f) => ({ path: f.path, size: f.data.length })))
  const blocks: Uint8Array[] = []
  for (const f of sorted) {
    const h = new Uint8Array(512)
    const [prefix, name] = splitPath(f.path)
    const put = (s: string, at: number) => h.set(enc.encode(s), at)
    put(name, 0)
    put(octal(0o644, 8), 100)
    put(octal(0, 8), 108)
    put(octal(0, 8), 116)
    put(octal(f.data.length, 12), 124)
    put(octal(0, 12), 136)
    put('        ', 148)
    h[156] = 0x30 // '0': a regular file
    put('ustar\0', 257)
    put('00', 263)
    put(prefix, 345)
    let sum = 0
    for (const byte of h) sum += byte
    put(octal(sum, 7) + ' ', 148)
    blocks.push(h, f.data)
    const pad = (512 - (f.data.length % 512)) % 512
    if (pad) blocks.push(new Uint8Array(pad))
  }
  blocks.push(new Uint8Array(1024))
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0))
  let at = 0
  for (const b of blocks) {
    out.set(b, at)
    at += b.length
  }
  return out
}

function field(h: Uint8Array, at: number, len: number): string {
  let end = at
  while (end < at + len && h[end] !== 0) end++
  return dec.decode(h.subarray(at, end))
}

function readOctal(h: Uint8Array, at: number, len: number, what: string): number {
  const s = field(h, at, len).trim()
  if (!/^[0-7]+$/.test(s)) throw new Error(`not a package archive: bad ${what} field`)
  return parseInt(s, 8)
}

/** The files of an archive, after every check `pack` makes; anything that is not a plain file is refused. */
export function unpack(tar: Uint8Array): ArchiveFile[] {
  if (tar.length > MAX_ARCHIVE_BYTES + (MAX_ARCHIVE_FILES + 2) * 1024) throw new Error(`a package archive is at most about ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB`)
  if (tar.length % 512 !== 0) throw new Error('not a package archive: its size is not a multiple of 512 bytes')
  const files: ArchiveFile[] = []
  let at = 0
  for (;;) {
    if (at + 512 > tar.length) throw new Error('not a package archive: it ends without the two empty end blocks')
    const h = tar.subarray(at, at + 512)
    if (h.every((b) => b === 0)) {
      if (at + 1024 > tar.length || !tar.subarray(at + 512, at + 1024).every((b) => b === 0)) throw new Error('not a package archive: a lone empty block')
      if (!tar.subarray(at + 1024).every((b) => b === 0)) throw new Error('not a package archive: bytes after the end blocks')
      break
    }
    if (field(h, 257, 6) !== 'ustar') throw new Error('not a package archive: only ustar entries are read')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]
    if (readOctal(h, 148, 8, 'checksum') !== sum) throw new Error('not a package archive: a header checksum does not match')
    const type = String.fromCharCode(h[156] || 0x30)
    const prefix = field(h, 345, 155)
    const path = prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100)
    if (type !== '0') throw new Error(`package entry ${JSON.stringify(path)}: only plain files are allowed (links, folders and devices are not)`)
    const size = readOctal(h, 124, 12, 'size')
    const why = badPath(path)
    if (why) throw new Error(`package file ${JSON.stringify(path)}: ${why} is not allowed`)
    if (at + 512 + size > tar.length) throw new Error(`package file ${JSON.stringify(path)}: the archive is cut short`)
    files.push({ path, data: tar.slice(at + 512, at + 512 + size) })
    at += 512 + Math.ceil(size / 512) * 512
  }
  checkSet(files.map((f) => ({ path: f.path, size: f.data.length })))
  for (let i = 1; i < files.length; i++) {
    if (!(files[i - 1].path < files[i].path)) throw new Error('not a package archive: files are not in sorted order (tin publish writes them sorted)')
  }
  return files
}

/** Files a package may contain: tin.toml, .tin sources, README/LICENSE, and the assets tin.toml's include lists. */
export function packable(path: string, include: string[] = []): boolean {
  if (path === 'tin.toml' || path.endsWith('.tin')) return !path.split('/').some((p) => p.startsWith('.') || p === 'node_modules')
  if (/^(README|LICENSE|LICENCE|COPYING|NOTICE)(\.[A-Za-z]+)?$/.test(path)) return true
  return include.some((g) => globMatch(g, path))
}

/** `assets/**`, `data/*.json`, `logo.svg`: * is one segment, ** any number. */
export function globMatch(glob: string, path: string): boolean {
  const parts = glob.split('/')
  let re = ''
  parts.forEach((seg, i) => {
    const last = i === parts.length - 1
    if (seg === '**') re += last ? '(?:[^/]+/)*[^/]+' : '(?:[^/]+/)*'
    else re += seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + (last ? '' : '/')
  })
  return new RegExp(`^${re}$`).test(path)
}

export const text = (f: ArchiveFile): string => dec.decode(f.data)
export const bytes = (s: string): Uint8Array => enc.encode(s)
