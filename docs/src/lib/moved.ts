// Every old URL keeps working. pages/[...moved].astro builds a small page for each entry here that sends the reader to
// the page that does that job now (meta refresh, canonical, one link). When you remove a page, add it here.
import { allExamples } from './examples'
import { chapters } from './chapters'
import { oldChapters } from './learn'

// old Learn chapters → their new home; the language chapters go to the language reference
const oldChapter: Record<string, string> = {
  hello: 'learn/basics/', 'first-agent': 'learn/thinks/', 'typed-replies': 'learn/thinks/#typed', 'real-models': 'learn/thinks/#real', 'latest-models': 'ref/providers/',
  teams: 'ref/agents/#teams', 'code-as-action': 'ref/agents/#code', fleet: 'ref/agents/#teams',
  approval: 'learn/tools/#guarded', capabilities: 'learn/tools/#caps',
  robots: 'learn/moves/', 'robot-safety': 'learn/moves/#gate', policies: 'ref/robot/#run', agidiy: 'ref/robot/', 'world-models': 'ref/robot/',
  mesh: 'learn/talks/',
  server: 'learn/ships/', net: 'ref/stdlib/', telemetry: 'ref/server/#observe', replay: 'ref/cli/#run', share: 'ref/cli/#add',
  cli: 'ref/cli/', browser: 'play/', 'js-interop': 'ref/language/#files', tests: 'ref/cli/#test', modules: 'ref/language/#files',
}

/** old path under the docs base (no leading or trailing slash) → new path under the base ('' = docs home), with an optional #anchor */
export const moved: Record<string, string> = {
  install: 'start/#install',
  status: '',
  deploy: 'ref/server/#deploy',
  'ref/deploy': 'ref/server/#deploy', 'ref/net': 'ref/stdlib/', 'ref/telemetry': 'ref/server/#observe',
  'ref/internals': 'ref/', 'ref/api': 'ref/cli/', 'ref/modules': 'ref/stdlib/', 'ref/anthropic': 'ref/providers/#claude',
  'ref/bidi': 'ref/agents/#voice', 'ref/modalities': 'ref/robot/',
  from: 'learn/',
  tour: 'learn/',
  ...Object.fromEntries(chapters.map((c) => [`tour/${c.slug}`, 'learn/'])),
  ...Object.fromEntries(oldChapters.map((c) => [`learn/${c}`, oldChapter[c] ?? 'ref/language/'])),
  ...Object.fromEntries(allExamples.map((n) => [`examples/${n}`, `play/#ex=${encodeURIComponent(n)}`])),
}
