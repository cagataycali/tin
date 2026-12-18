// The playground's examples, shared by /play (inlines only the starter program) and /play/examples.json (all sources).
// Recorded sessions with a real model: the playground replays them, so the
// examples that talk to Claude run in the browser with no key and no network.
import { allExamples, example } from './examples'
const tapeFiles = import.meta.glob('../../../tests/tapes/*.json', { eager: true, import: 'default' }) as Record<string, unknown>
const tapes: Record<string, unknown> = {}
for (const [path, tape] of Object.entries(tapeFiles)) tapes[path.split('/').pop()!.replace(/\.json$/, '')] = tape

// A tape recorded from a real model carries the provider's tool-use ids; a scripted one (tests/fleet.test.ts) does not.
const recordedLive = (tape: unknown) => tape !== undefined && JSON.stringify(tape).includes('"toolu_')
export const examples = allExamples.filter((name) => !name.startsWith('learn/')).map((name) => {
  const tape = tapes[name.replace('/', '-')]
  return { name, src: example(name) + '\n', tape, tapeLabel: tape === undefined ? undefined : recordedLive(tape) ? 'recorded with Claude' : 'scripted tape' }
})
/** The short list /play offers: for a first visit, and each one runs in a browser with no key. Every other example still
 *  opens by its link (#ex=<name>). */
export const groups: [group: string, examples: [name: string, label: string][]][] = [
  ['Agents', [
    ['start/hello', 'Hello'],
    ['start/agent', 'An agent with a tool'],
    ['agents/02-typed', 'A typed reply'],
    ['start/approve', 'A tool that asks first'],
    ['agents/07-capabilities', 'What an agent can reach'],
    ['start/team', 'Agents working together'],
    ['agents/09-code', 'Code as action'],
    ['agents/05-claude', 'A recorded run, replayed'],
    ['models/fallback', 'Fallback and routing'],
    ['gallery/29-traced-checkout', 'Telemetry spans'],
  ]],
  ['Voice', [
    ['agents/14-call', 'Talk to a voice agent'],
    ['agents/13-voice', 'A voice session'],
  ]],
  ['Servers and mesh', [
    ['server/shop', 'A server'],
    ['gallery/05-websocket-chat.ws', 'WebSockets'],
    ['gallery/31-mesh-helpers.mesh', 'Mesh'],
  ]],
  ['Robots', [
    ['robots/wave', 'A robot arm'],
    ['policies/walk', 'A learned policy (downloads a robot)'],
  ]],
  ['Language', [
    ['03-shapes', 'Shapes and match'],
    ['02-fizzbuzz', 'FizzBuzz'],
    ['09-concurrency', 'Tasks at the same time'],
    ['gallery/11-log-analyzer', 'Standard library: regex'],
    ['16-tests', 'Tests'],
  ]],
]
export const featured = groups.flatMap(([, list]) => list)
export const start = featured[0][0]
