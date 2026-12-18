// assertSnapshot's files: __snapshots__/<file>.snap next to the test file, one entry per call, keyed by
// the test's name and the call's number in it. Each line of a value is written after "| ", so any text (blank lines,
// "==" at the start, no final newline) reads back exactly, and a diff in review shows the lines that changed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const HEAD = '# tin snapshots: each entry is the text a test passed to assertSnapshot. tin test writes new ones;\n# tin test --update rewrites changed ones. Commit this file.\n'

export function snapPath(testFile: string): string {
  return join(dirname(testFile), '__snapshots__', `${basename(testFile)}.snap`)
}

export function parseSnaps(text: string): Map<string, string> {
  const out = new Map<string, string>()
  let key: string | undefined
  let lines: string[] = []
  const flush = () => {
    if (key !== undefined) out.set(key, lines.join('\n'))
  }
  for (const line of text.split('\n')) {
    if (line.startsWith('== ')) {
      flush()
      key = line.slice(3)
      lines = []
    } else if (key !== undefined && line.startsWith('| ')) lines.push(line.slice(2))
    else if (key !== undefined && line === '|') lines.push('')
  }
  flush()
  return out
}

export function formatSnaps(snaps: Map<string, string>, file: string): string {
  const keys = [...snaps.keys()]
  return `${HEAD}# for ${basename(file)}\n` + keys.map((k) => `\n== ${k}\n` + snaps.get(k)!.split('\n').map((l) => (l ? `| ${l}` : '|')).join('\n') + '\n').join('')
}

/**
 * The snapshots of one test file during a run: check(test, text) for each assertSnapshot call, then save().
 * update: a changed value is saved instead of failing. ci: a missing snapshot fails instead of being written.
 */
export class SnapshotFile {
  file: string
  update: boolean
  ci: boolean
  path: string
  old: Map<string, string>
  now = new Map<string, string>()
  written = 0
  updated = 0
  private counts = new Map<string, number>()
  constructor(file: string, update: boolean, ci: boolean) {
    this.file = file
    this.update = update
    this.ci = ci
    this.path = snapPath(file)
    this.old = existsSync(this.path) ? parseSnaps(readFileSync(this.path, 'utf8')) : new Map()
  }
  /** '' or why it fails; last: the expected/actual pair for --json */
  check(test: string, text: string): { error: string; expected?: string } {
    const n = (this.counts.get(test) ?? 0) + 1
    this.counts.set(test, n)
    const key = `${test} #${n}`
    const was = this.old.get(key)
    if (was === undefined) {
      if (this.ci) return { error: `assertSnapshot: no snapshot '${key}' in ${this.path} (CI is set, so it is not written: run tin test there and commit the file)` }
      this.now.set(key, text)
      this.written++
      return { error: '' }
    }
    if (was === text || this.update) {
      if (was !== text) this.updated++
      this.now.set(key, text)
      return { error: '' }
    }
    this.now.set(key, was)
    return { error: `assertSnapshot: '${key}' changed (tin test --update saves the new value)\n--- saved\n${was}\n+++ now\n${text}`, expected: was }
  }
  /** Write the file when something was added or changed. ran: the tests that ran in full (their old entries no longer
   *  asserted are dropped with --update); entries of tests that did not run are kept. */
  save(ran: Set<string>): void {
    const merged = new Map<string, string>()
    let dropped = 0
    for (const [k, v] of this.old) {
      const test = k.slice(0, k.lastIndexOf(' #'))
      if (this.now.has(k)) merged.set(k, this.now.get(k)!)
      else if (this.update && ran.has(test)) dropped++
      else merged.set(k, v)
    }
    for (const [k, v] of this.now) if (!merged.has(k)) merged.set(k, v)
    if (!this.written && !this.updated && !dropped) return
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path, formatSnaps(merged, this.file))
  }
}
