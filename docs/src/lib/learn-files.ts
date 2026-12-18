// The learn snippets and their expected output, read at build time.
const sources = import.meta.glob('../../../examples/learn/**/*.tin', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const expects = import.meta.glob('../../../examples/learn/**/*.{out,err}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const P = '../../../examples/learn/'

export function source(name: string): string {
  const s = sources[`${P}${name}.tin`]
  if (s === undefined) throw new Error(`learn: no file examples/learn/${name}.tin`)
  return s
}
export function has(name: string): boolean { return `${P}${name}.tin` in sources }
export function expected(name: string): string | undefined {
  return expects[`${P}${name}${name.endsWith('.fails') ? '.err' : '.out'}`]
}

// JavaScript hosts (chapter 28): name.host.mjs, run with Node at build by runHost.
const hostSources = import.meta.glob('../../../examples/learn/**/*.host.mjs', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
export function hostSource(name: string): string {
  const s = hostSources[`${P}${name}.mjs`]
  if (s === undefined) throw new Error(`learn: no file examples/learn/${name}.mjs`)
  return s
}
export function hasHost(name: string): boolean { return `${P}${name}.mjs` in hostSources }
