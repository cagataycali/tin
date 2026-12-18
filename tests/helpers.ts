// Shared test helpers: compile and run Tin source in-process.

import { compile, CompileError } from '../src/compiler.ts'
import { describeError, instantiate, TinPanic } from '../src/runtime.ts'
import type { RuntimeOptions } from '../src/runtime.ts'
import { chunks, concatPcm, silence, tone } from '../src/bidi.ts'
import type { VoiceHost } from '../src/voice-host.ts'

/** A scripted microphone (quiet, 0.6 s of speech, quiet) and a silent speaker, for programs that use mic()/speaker(). */
export function scriptedVoice(): VoiceHost {
  const parts = chunks(concatPcm([silence(0.2, 24000), tone(300, 0.6, 24000), silence(0.5, 24000)]), 100)
  let i = 0
  return { mic: () => ({ read: async () => parts[i++] }), speaker: () => ({ play() {}, clear() {} }), idleMs: 50 }
}

export interface Outcome {
  /** Everything the program printed. */
  out: string
  /** A compile error, panic or trap, if there was one. */
  error?: string
  kind?: 'compile' | 'panic' | 'trap'
}

export async function runTin(src: string, opts: RuntimeOptions = {}): Promise<Outcome> {
  let out = ''
  let wasm: Uint8Array
  try {
    wasm = compile(src, 'test.tin').wasm
  } catch (e) {
    if (e instanceof CompileError) return { out, error: e.message, kind: 'compile' }
    throw e
  }
  try {
    const instance = await instantiate(wasm, { write: (t) => (out += t), compile, ...opts })
    await instance.run()
    return { out }
  } catch (e) {
    return { out, error: describeError(e), kind: e instanceof TinPanic ? 'panic' : 'trap' }
  }
}

/** Run a program that must succeed and return its output lines. */
export async function lines(src: string, opts: RuntimeOptions = {}): Promise<string[]> {
  const r = await runTin(src, opts)
  if (r.error) throw new Error(`program failed (${r.kind}):\n${r.error}\n--- output so far ---\n${r.out}`)
  return r.out.replace(/\n$/, '').split('\n')
}

/** Wrap statements in `fn main() { ... }`. */
export const main = (body: string, decls = '') => `${decls}\nfn main() {\n${body}\n}\n`

/**
 * The exports of every wasm instance made from now on, as it is made (the runtime keeps a module's memory to itself):
 * `seen` gets them, whether the instance came from WebAssembly.instantiate or `new WebAssembly.Instance` (which the
 * runtime uses where the host allows it). Returns the undo.
 */
export function onInstance(seen: (exports: any) => void): () => void {
  const realInstantiate = WebAssembly.instantiate
  const RealInstance = WebAssembly.Instance
  ;(WebAssembly as any).instantiate = async (...a: any[]) => {
    const r: any = await (realInstantiate as any)(...a)
    seen((r.instance ?? r).exports)
    return r
  }
  ;(WebAssembly as any).Instance = new Proxy(RealInstance, {
    construct(target, args, newTarget) {
      const r = Reflect.construct(target, args, newTarget)
      seen((r as WebAssembly.Instance).exports)
      return r
    },
  })
  return () => {
    ;(WebAssembly as any).instantiate = realInstantiate
    ;(WebAssembly as any).Instance = RealInstance
  }
}
