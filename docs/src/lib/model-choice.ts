// Which model a Run on a docs page uses. The code on the page is the one truth: picking a model in the switch rewrites
// the model: strings the reader sees (and edits, copies and opens in the playground), and Run asks the model the code
// names. The pick is remembered across pages (localStorage; the weights are in the Cache API, shared by every page of
// this origin). Nothing heavy loads here: the first run of a size asks first, with its download size. When the named
// model cannot run, nothing runs in its place by itself: the page says why and what to do, and offers the mock.

import { WEB_BUILDS, WEB_DEFAULT, webSize, webgpuProblem } from './tin-webgpu.ts'

export type Choice = 'tin:0.8b' | 'tin:2b' | 'mock'
export const CHOICES: Choice[] = ['tin:0.8b', 'tin:2b', 'mock']
const KEY = 'tin.model'
const WEB_DEFAULT_CHOICE: Choice = `tin:${WEB_DEFAULT}` as Choice
const get = (k: string) => { try { return localStorage.getItem(k) } catch { return null } }
const set = (k: string, v: string) => { try { localStorage.setItem(k, v) } catch {} }

/** The visitor's own pick; undefined until they make one (each program then runs the model it names). */
export const stored = (): Choice | undefined => CHOICES.find((c) => c === get(KEY))

/** The Tin models a program names; an agent with no model: line is a Tin one too. */
function named(src: string): string[] {
  const out = [...src.matchAll(/\bmodel:\s*"(tin(?::[\w.]+)?)"/g)].map((m) => m[1])
  if (/(?<!voice\s+)\bagent\s+[\w.]+\s*\{(?:(?!\bmodel:)[^}])*\}/.test(src)) out.push('tin')
  return out
}
export const usesTin = (src: string): boolean => named(src).length > 0

// the model: strings the switch owns: the mock and the Tin sizes of every agent but a voice agent (no Tin voice model)
const OWN = /(?<!\bvoice\s+agent\s+[\w.]+\s*\{[^}]*)(\bmodel:\s*)"(mock|tin(?::[\w.]+)?)"/g

/** `src` with those agents naming `choice`. */
export const retarget = (src: string, choice: Choice): string => src.replace(OWN, (_m, head) => `${head}"${choice}"`)
/** True when the switch can change which model `src` names. */
export const switchable = (src: string): boolean => new RegExp(OWN.source).test(src)
/** The choice the code names now, if it names one of the switch's. */
export const written = (src: string): Choice | undefined => {
  const m = [...src.matchAll(OWN)].map((x) => (x[2] === 'tin' ? 'tin:2b' : x[2]))
  return CHOICES.find((c) => c === (m.find((x) => x !== 'mock') ?? m[0]))
}
/** What a page shows before the code is touched: the reader's pick, else tin:0.8b. */
export const shown = (): Choice => stored() ?? WEB_DEFAULT_CHOICE

/** A <select> for the switch: it reads as the code does. `pick` is told when the reader chooses. */
export function modelSelect(src: () => string, pick?: (choice: Choice) => void): HTMLSelectElement {
  const el = Object.assign(document.createElement('select'), { className: 'model-pick' })
  el.setAttribute('aria-label', 'Model')
  for (const c of CHOICES) el.append(new Option(c, c))
  const sync = () => (el.value = written(src()) ?? shown())
  sync()
  el.addEventListener('change', () => { const c = el.value as Choice; set(KEY, c); pick?.(c); dispatchEvent(new Event('tin-model')) })
  // another switch on this page, or in another tab, was used: the code follows first (their listeners), then the label
  addEventListener('tin-model', () => queueMicrotask(sync))
  return el
}

/** True once this browser has loaded the size and still holds its weights. */
export async function downloaded(size: string): Promise<boolean> {
  if (get(`tin.model.ok.${size}`) !== '1') return false
  try {
    const keys = await (await caches.open('webllm/model')).keys()
    return keys.some((r) => r.url.startsWith(WEB_BUILDS[size].repo + '/'))
  } catch {
    return false
  }
}
export const markDownloaded = (size: string): void => set(`tin.model.ok.${size}`, '1')

export type Plan =
  /** the code names a Tin model and it can run: the variables for the worker */
  | { kind: 'tin'; env: Record<string, string>; label: string }
  /** the code names a Tin model and it cannot run now: say why and what to do; nothing runs by itself */
  | { kind: 'cannot'; model: string; why: string; todo: string }
  /** the code names no Tin model: it runs as written */
  | { kind: 'written' }

/** Decide how `src` runs. `ask` shows the download question and resolves true for "Download". */
export async function plan(src: string, ask: (question: string) => Promise<boolean>): Promise<Plan> {
  const names = named(src)
  // an agent with no model: line alone, with "mock" picked: the mock stands in, as picked
  if (!names.length || (stored() === 'mock' && names.every((m) => m === 'tin') && !/\bmodel:\s*"tin/.test(src))) return { kind: 'written' }
  const model = names.join(' + ')
  const cannot = (why: string, todo: string): Plan => ({ kind: 'cannot', model, why, todo })
  let sizes: string[]
  try {
    sizes = [...new Set(names.map((m) => (m === 'tin' ? WEB_DEFAULT : webSize(m))))]
  } catch {
    return cannot('It has no browser build.', 'Pick tin:0.8b or tin:2b, or run it with tin on an Apple-silicon Mac.')
  }
  const WA = WebAssembly as unknown as { Suspending?: unknown }
  if (typeof WA.Suspending !== 'function') return cannot('This browser cannot pause WebAssembly (JSPI).', 'Open this page in Chrome or Edge 137 or newer.')
  const why = await webgpuProblem()
  if (why) return cannot(`No model here: ${why}.`, 'Use Chrome or Edge on a computer with a recent graphics card.')
  for (const size of sizes) {
    if (await downloaded(size)) continue
    if (!(await ask(`tin:${size} runs on your GPU: ${WEB_BUILDS[size].mb.toLocaleString('en-US')} MB download, once.`))) return cannot('It was not downloaded.', 'Press Run again to download it.')
  }
  return { kind: 'tin', env: { TIN_WEBGPU: '1' }, label: `${sizes.map((s) => `tin:${s}`).join(' + ')} on your GPU` }
}

/** The notice for a model that did not run: why, what to do, and the mock only if the reader presses for it. */
export function notRun(model: string, why: string, todo: string, mock: () => void): HTMLElement {
  const box = Object.assign(document.createElement('div'), { className: 'model-notrun' })
  box.setAttribute('role', 'alert')
  box.append(
    Object.assign(document.createElement('p'), { className: 'h', textContent: `${model} did not run.` }),
    Object.assign(document.createElement('p'), { textContent: `${why} ${todo}` }),
    Object.assign(document.createElement('button'), { type: 'button', className: 'model-mock', textContent: 'Run the mock instead (not a model)', onclick: () => { box.remove(); mock() } }),
  )
  return box
}

/** The download question, under `host`: two buttons, "Cancel" has the focus. */
export function askDownload(host: Element, before: Element | null, question: string, signal?: AbortSignal): Promise<boolean> {
  const box = Object.assign(document.createElement('div'), { className: 'learn-ask model-ask' })
  box.setAttribute('role', 'group')
  box.setAttribute('aria-label', 'Download the model')
  const q = Object.assign(document.createElement('p'), { textContent: question })
  const bar = Object.assign(document.createElement('p'), { className: 'answers' })
  const no = Object.assign(document.createElement('button'), { type: 'button', className: 'learn-no model-no', textContent: 'Cancel' })
  const yes = Object.assign(document.createElement('button'), { type: 'button', className: 'learn-yes model-yes', textContent: 'Download' })
  bar.append(no, yes)
  box.append(q, bar)
  if (before) before.before(box); else host.append(box)
  no.focus()
  return new Promise((resolve) => {
    const answer = (v: boolean) => { box.remove(); resolve(v) }
    no.onclick = () => answer(false)
    yes.onclick = () => answer(true)
    signal?.addEventListener('abort', () => box.remove())
  })
}
