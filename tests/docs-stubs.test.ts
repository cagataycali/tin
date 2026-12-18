// No docs or site section is only a pointer into the repository. A heading followed by a file path ("tools/x/README.md")
// or "see <file>" tells a reader of the site nothing: the facts belong on the page.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = join(import.meta.dirname, '..')
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]))
const pages = [...walk(join(root, 'docs/src/pages')).filter((f) => f.endsWith('.astro')), ...walk(join(root, 'site/pages')).filter((f) => f.endsWith('.html'))]

/** A file or folder of the repository, as prose names one. */
const PATH = /(?:\.{1,2}\/)?(?:[\w.-]+\/)+[\w.-]*\.(?:md|tin|ts|py|sh|json|mjs|toml|rs|c)\b|\b(?:README|REPORT|DESIGN|AGENTS)(?:\.md)?\b|\b(?:tools|src|scripts|tests|compiler|bench|examples)\/[\w./-]*/g
const FILLER = /\b(?:see|read|in|the|a|file|folder|for|more|details|here|at|of|and)\b|[\s.,:;()]/gi

/** The headings of `source` whose whole section is a repository path. */
export function stubs(source: string): string[] {
  // the frontmatter and comments are not on the page
  const page = source.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/<!--[\s\S]*?-->/g, '')
  const parts = page.split(/(<h[1-4]\b[^>]*>[\s\S]*?<\/h[1-4]>)/)
  const found: string[] = []
  for (let i = 1; i < parts.length; i += 2) {
    const body = parts[i + 1].replace(/<\/(?:Ref|LearnPage|Base|article|main|body|html)>[\s\S]*/, '')
    // a component, a table, a list or computed text is content
    if (/<[A-Z]|<(?:table|ul|ol|img|svg|figure)\b|(?<!&#123;)\{/.test(body)) continue
    const text = body.replace(/<[^>]+>/g, ' ')
    if (!text.match(PATH)) continue
    if (text.replace(PATH, '').replace(FILLER, '') === '') found.push(parts[i].replace(/<[^>]+>/g, '').trim())
  }
  return found
}

test('the check knows a stub when it sees one', () => {
  assert.deepEqual(stubs('<h2 id="x">NVIDIA Cosmos 3</h2>\n<p><code>tools/cosmos/README.md</code></p>\n\n</Ref>'), ['NVIDIA Cosmos 3'])
  assert.deepEqual(stubs('<h2>Setup</h2><p>See the file <code>docs/setup.md</code>.</p><h2>Next</h2><p>See README</p>'), ['Setup', 'Next'])
  assert.deepEqual(stubs('<h2>Run</h2><pre><code>tin run examples/01-hello.tin</code></pre>'), [])
  assert.deepEqual(stubs('<h2>Files</h2><p><code>tin.toml</code> lists your dependencies; see <code>src/pkg.ts</code>.</p>'), [])
})

test('no docs or site section is only a repository path', () => {
  assert.ok(pages.length > 15, `found ${pages.length} pages`)
  const bad = pages.flatMap((p) => stubs(readFileSync(p, 'utf8')).map((h) => `${relative(root, p)}: "${h}"`))
  assert.deepEqual(bad, [], 'write what the file says on the page, in the usual style (heading, a line, code, output)')
})
