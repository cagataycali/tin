// The Learn chapters in reading order. One to-do list program grows across part 1 (examples/learn/37-todo/);
// part 2 grows a coding agent (examples/learn/38-coder/, replayed from tapes of the local model).
// Part 3 is a simulated robot arm (32-robots/, 34-robot-safety/), agents on a mesh (36-mesh/), tasks (21-concurrency/)
// and a voice agent (29-voice/).
// A chapter with written: false is listed on the index, not linked.

export type Part = { id: number; title: string; blurb: string }
export type LearnChapter = { slug: string; part: number; title: string; lead: string; written: boolean }

export const parts: Part[] = [
  { id: 1, title: 'One program that grows', blurb: 'A to-do list. Each chapter adds one thing.' },
  { id: 2, title: 'Build an agent', blurb: 'A shell, a memory, a package.' },
  { id: 3, title: 'Robots, mesh and more', blurb: 'A simulated arm. Agents that talk.' },
]

const c = (slug: string, part: number, title: string, lead: string, written = false): LearnChapter => ({ slug, part, title, lead, written })

export const learnChapters: LearnChapter[] = [
  c('basics', 1, 'Hello, Tin', 'Print your first message, put jobs in a list and give each job a type.', true),
  c('thinks', 1, 'It thinks', 'Ask a model which job to do next and get a typed reply.', true),
  c('tools', 1, 'It uses tools', 'Let a model use a tool and ask for approval before removing a job.', true),
  c('ships', 1, 'It ships', 'Test the program, serve it locally and put it online.', true),
  c('coder', 2, 'Build a coding agent', 'Give an agent a shell, memory and a package you can reuse.', true),
  c('moves', 3, 'It moves', 'Move a simulated robot arm and set limits on what it can do.', true),
  c('talks', 3, 'Agents talk', 'Connect agents over a network and exchange signed messages.', true),
  c('concurrency', 3, 'Many at once', 'Start several tasks, wait for answers and stop a slow task.', true),
  c('voice', 3, 'It speaks', 'Talk to a voice agent and handle events as they arrive.', true),
]

/** Older chapters that no longer have a page. lib/moved.ts sends each one to the page that covers it. */
export const oldChapters = ['hello', 'values', 'functions', 'control', 'structs', 'enums', 'errors', 'collections', 'closures', 'generics', 'values-not-references', 'units', 'modules', 'tests', 'first-agent', 'typed-replies', 'approval', 'capabilities', 'teams', 'code-as-action', 'replay', 'real-models', 'latest-models', 'js-interop', 'fleet', 'cli', 'share', 'browser', 'server', 'net', 'telemetry', 'robots', 'policies', 'robot-safety', 'agidiy', 'world-models', 'mesh']

export function neighbours(slug: string) {
  const written = learnChapters.filter((ch) => ch.written)
  const i = written.findIndex((ch) => ch.slug === slug)
  const n = learnChapters.findIndex((ch) => ch.slug === slug)
  return { chapter: learnChapters[n], number: n + 1, prev: written[i - 1], next: written[i + 1] }
}
