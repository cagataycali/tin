// Record and replay.
//
// A tape holds everything nondeterministic a run took from the outside world:
// model responses, fetch results, typed input and random numbers. Replaying a
// tape runs the same program with no network and no model, and gets the same
// answers — which turns a conversation with a real model into a regression test.

import type { ChatRequest, ChatResponse } from './models.ts'

export interface Tape {
  version: 1
  /** Model responses, keyed by a hash of the request that produced them. */
  /** pieces: the text as it streamed, when it came in more than one piece (absent: the text blocks, one call each). */
  /** standIn: the offline mock answered in this model's place (src/providers.ts); a replay says so and approves nothing after it. */
  model: { key: string; agent: string; response?: ChatResponse; error?: string; pieces?: string[]; standIn?: string }[]
  fetch: string[]
  /** Each line typed; null where input had ended. */
  input: (string | null)[]
  random: number[]
  /** randomBytes(n) results, each as lower-case hex; absent on tapes that never asked (older tapes too). */
  bytes?: string[]
  /** unixMillis() readings (uuidV7 reads it); absent on older tapes, which then read the live clock. */
  wall?: number[]
  /** Every mesh reply (std/mesh: peers, asks, samples, stops), '+json' or '-error'; absent on tapes that never used the mesh. */
  mesh?: string[]
}

export const emptyTape = (): Tape => ({ version: 1, model: [], fetch: [], input: [], random: [] })

/** A stable fingerprint of what the model was asked (not which model was asked). */
export function requestKey(req: ChatRequest): string {
  const text = JSON.stringify({
    system: req.system,
    messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
    tools: req.tools.map((t) => ({ name: t.name, description: t.description, schema: t.schema })),
    // an agent's request options (thinking, stop, ...) change the answer; absent = the key is as before
    options: req.options,
    outputSchema: req.outputSchema,
  })
  // FNV-1a, 64 bits as two 32-bit halves
  let a = 0x811c9dc5
  let b = 0xcbf29ce4
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ (c + i), 0x01000193)
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')
}

export class TapeMismatch extends Error {}

/**
 * A model call that failed when the tape was recorded (no key, a bad model, a fallback that moved
 * on). Replay fails it the same way, so a live run with a failure in it replays too (found live:
 * a run with an all-broken fallback chain could not be replayed).
 */
export class RecordedFailure extends Error {}

const answer = (m: Tape['model'][number], req: ChatRequest): ChatResponse => {
  if (m.error !== undefined || !m.response) throw new RecordedFailure(m.error ?? 'model call failed')
  const res = m.response
  if (m.pieces) for (const t of m.pieces) req.onText?.(t)
  else for (const b of res.content) if (b.type === 'text' && b.text) req.onText?.(b.text)
  return { ...res, content: res.content.map((b) => ({ ...b })) }
}

/** Hands back recorded values in order, or by key for model calls. */
export class Player {
  tape: Tape
  used = new Set<number>()
  /** Who the offline mock stood in for in the reply handed out last, if it did. */
  standIn?: string
  cursors = { fetch: 0, input: 0, random: 0, bytes: 0, wall: 0, mesh: 0 }

  constructor(tape: Tape) {
    if (tape.version !== 1) throw new TapeMismatch(`unsupported tape version ${tape.version}`)
    this.tape = tape
  }

  /** The recorded answer to this request, or undefined if the tape has none left. */
  tryModel(req: ChatRequest): ChatResponse | undefined {
    const key = requestKey(req)
    const i = this.tape.model.findIndex((m, idx) => m.key === key && !this.used.has(idx))
    if (i < 0) return undefined
    this.used.add(i)
    this.standIn = this.tape.model[i].standIn
    return answer(this.tape.model[i], req)
  }

  /** Are there recorded values of this kind left? */
  has(kind: 'fetch' | 'input' | 'random' | 'bytes' | 'wall' | 'mesh'): boolean {
    return this.cursors[kind] < (this.tape[kind]?.length ?? 0)
  }

  model(req: ChatRequest, agent: string): ChatResponse {
    const key = requestKey(req)
    const i = this.tape.model.findIndex((m, idx) => m.key === key && !this.used.has(idx))
    if (i < 0) {
      throw new TapeMismatch(
        `replay: ${agent} asked the model something that is not on the tape. ` +
          'The program, its prompts or its tools changed since the tape was recorded — record it again with --record.',
      )
    }
    this.used.add(i)
    this.standIn = this.tape.model[i].standIn
    return answer(this.tape.model[i], req)
  }

  next<K extends 'fetch' | 'input' | 'random' | 'bytes' | 'wall' | 'mesh'>(kind: K): NonNullable<Tape[K]>[number] {
    const list = (this.tape[kind] ?? []) as (string | number)[]
    const i = this.cursors[kind]++
    if (i >= list.length) throw new TapeMismatch(`replay: the program asked for more ${kind} values than the tape holds — record it again with --record.`)
    return list[i] as NonNullable<Tape[K]>[number]
  }
}
