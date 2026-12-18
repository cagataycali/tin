// The real example files and their expected output, read at build time.

const sources = import.meta.glob('../../../examples/**/*.tin', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const outputs = import.meta.glob('../../../tests/expected/*.out', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

/** `example('agents/01-tools')` → the file's text. */
export function example(name: string): string {
  const src = sources[`../../../examples/${name}.tin`]
  if (src === undefined) throw new Error(`docs: no example examples/${name}.tin`)
  return src.trimEnd()
}

/** What `tin run` prints for an example, if the test suite records it. */
export function output(name: string): string | undefined {
  return outputs[`../../../tests/expected/${name.replace('/', '-')}.out`]?.trimEnd()
}

export const allExamples = Object.keys(sources)
  .map((k) => k.replace('../../../examples/', '').replace(/\.tin$/, ''))
  .sort()

/** The first sentence of an example's opening comment, as HTML (`code` becomes <code>). */
export function summary(name: string): string {
  const para: string[] = []
  for (const line of example(name).split('\n')) {
    const m = /^\/\/(?!\/)\s?(.*)$/.exec(line)
    if (!m || !m[1].trim()) break
    para.push(m[1].trim())
    if (m[1].trim().endsWith(':')) break // a list follows; the lead-in is the summary
  }
  let text = para.join(' ').replace(/\s+Run it with:.*$/, '')
  const end = /[.;](\s|$)|:$/.exec(text)
  if (end) text = text.slice(0, end.index) + '.'
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return esc.replace(/`([^`]+)`/g, '<code>$1</code>')
}

const tapes = import.meta.glob('../../../tests/tapes/*.json', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

/** Whether an example has a recorded tape in tests/tapes/ (its model side replays offline). */
export function tape(name: string): boolean {
  return `../../../tests/tapes/${name.replace('/', '-')}.json` in tapes
}

/** A tape's text by its file name (`agents-08-fleet`), for /files/tapes/. */
export function tapeText(file: string): string {
  const t = tapes[`../../../tests/tapes/${file}.json`]
  if (t === undefined) throw new Error(`docs: no tape tests/tapes/${file}.json`)
  return t
}
