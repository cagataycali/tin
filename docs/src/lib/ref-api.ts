// Signatures and types read out of the standard library's own source (src/prelude.ts, src/serve-prelude.ts) for the
// reference tables, so a table cannot drift from the library. Throws when a name it was asked for is gone.
const clean = (s: string) => s.replace(/\\`/g, '`')

export interface ApiFn { name: string; sig: string; doc: string }

/** Every top-level `fn` whose name (with its `Type.` prefix) matches `pick`, with its /// comment. */
export function fns(source: string, pick: RegExp): ApiFn[] {
  const lines = clean(source).split('\n')
  const out: ApiFn[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^fn ([A-Za-z_][A-Za-z0-9_.]*)/.exec(lines[i])
    if (!m || !pick.test(m[1])) continue
    const doc: string[] = []
    for (let k = i - 1; k >= 0 && lines[k].startsWith('///'); k--) doc.unshift(lines[k].slice(3).trim())
    out.push({ name: m[1], sig: lines[i].replace(/\s*(\{[^}]*\}\s*$|\{\s*$|=>.*$)/, '').trim(), doc: doc.join(' ') })
  }
  if (!out.length) throw new Error(`docs: no fn matches ${pick} in the library source`)
  return out
}

/** The declaration of `type Name`, as written, without its private `__` fields. */
export function type(source: string, name: string): string {
  const lines = clean(source).split('\n')
  const at = lines.findIndex((l) => new RegExp(`^type ${name}\\b`).test(l))
  if (at < 0) throw new Error(`docs: no type ${name} in the library source`)
  const out = [lines[at]]
  for (let i = at + 1; i < lines.length && /^(\s+\S|\})/.test(lines[i]); i++) out.push(lines[i])
  return out.filter((l) => !/^\s+__\w+:/.test(l)).join('\n')
}

/** An example without its opening comment (how to run it is the page's command line). */
export const bare = (source: string) => source.replace(/^(?:\/\/(?!\/).*\n|\n)+/, '')

/** `code` spans of a /// comment as HTML. */
export const docHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`([^`]+)`/g, '<code>$1</code>')
