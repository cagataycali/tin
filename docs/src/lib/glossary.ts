// Tin's own words, a few words each. /ref/glossary/ lists them; the term links to its page.
export interface Term { id: string; term: string; def: string; see: string }

export const glossary: Term[] = [
  { id: 'agent', term: 'agent', def: 'A model with tools.', see: '/learn/thinks/' },
  { id: 'tool', term: 'tool', def: 'A function a model calls.', see: '/learn/tools/' },
  { id: 'guarded', term: 'guarded', def: 'Needs a yes.', see: '/learn/tools/#guarded' },
  { id: 'capability', term: 'capability', def: 'What code can reach.', see: '/learn/tools/#caps' },
  { id: 'taint', term: 'taint', def: 'Untrusted text.', see: '/ref/agents/#taint' },
  { id: 'tape', term: 'tape', def: 'A saved run.', see: '/ref/cli/#run' },
  { id: 'mock', term: 'mock model', def: 'An offline stand-in.', see: '/learn/thinks/' },
  { id: 'typed-reply', term: 'typed reply', def: 'A reply as a type.', see: '/learn/thinks/#typed' },
  { id: 'task', term: 'task', def: 'Work started with spawn.', see: '/ref/language/#concurrency' },
  { id: 'grant', term: 'grant', def: 'What a server may do.', see: '/ref/server/#grants' },
]
