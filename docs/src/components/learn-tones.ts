// The toy colour of each Learn chapter and part (docs/DESIGN-LANGUAGE.md, "Components: docs"): the section a chapter
// belongs to (agents sky, robots sun, the mesh mint, shipping to tin.ad bubble, approvals tomato), or the metal when it
// belongs to none. Decoration only: the dot carries the chapter's number and the title says what it is. A chapter
// missing here is metal; tests do not depend on it.
export const chapterTone: Record<string, string> = {
  basics: 'tin', thinks: 'sky', tools: 'heat', ships: 'bubble', coder: 'sky', moves: 'sun', talks: 'mint', concurrency: 'tin', voice: 'sky',
}
export const partTone: Record<number, string> = { 1: 'tin', 2: 'sky', 3: 'sun' }
export const toneOf = (slug: string) => chapterTone[slug] ?? 'tin'
