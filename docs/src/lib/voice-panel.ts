// The playground's voice controls: which speech-to-speech model a `voice agent` talks to, the visitor's key for it, and
// the live transcript of a call.
//
// - The code in the editor is the truth: picking a provider or a model rewrites the voice agents' model: strings (and a
//   voice name the new provider does not have).
// - A key stays in this page's memory. "keep for this tab" copies it to sessionStorage; nothing here uses localStorage,
//   the address bar or a link. The page hands it to the run's worker, which gives it only to that provider.
// - The pure parts (top half) import nothing from the DOM, so tests/play-voice.test.ts runs them in Node.

import { tokenize } from '../../../src/lexer.ts'

export type VoiceProvider = 'mock' | 'openai' | 'gemini'

export interface VoiceChoice {
  label: string
  prefix: string
  /** the one host the key is sent to */
  host?: string
  /** model ids offered; the first is the default */
  models: string[]
  /** voice names this provider has; the first replaces one it does not have */
  voices: string[]
}

// Model ids checked against the providers' public documentation on 2026-11-27 (developers.openai.com model pages,
// ai.google.dev models and Live API capabilities). gemini-2.5-flash-native-audio-latest is the alias this repo ran live.
export const VOICE_CHOICES: Record<VoiceProvider, VoiceChoice> = {
  mock: { label: 'mock (not a model)', prefix: '', models: [], voices: [] },
  openai: {
    label: 'OpenAI Realtime', prefix: 'openai-realtime:', host: 'api.openai.com',
    models: ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'],
    voices: ['marin', 'alloy', 'ash', 'ballad', 'cedar', 'coral', 'echo', 'sage', 'shimmer', 'verse'],
  },
  gemini: {
    label: 'Gemini Live', prefix: 'gemini-live:', host: 'generativelanguage.googleapis.com',
    models: ['gemini-3.8-live', 'gemini-3.8-live-extended-thinking', 'gemini-2.5-flash-native-audio-latest', 'gemini-2.5-flash-native-audio-preview-12-2025'],
    voices: ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr'],
  },
}

type Span = { s: number; e: number; value: string }
interface VoiceBlock { model?: Span; voice?: Span }

/** The model: and voice: strings of every `voice agent` in `src` (none when the text does not lex). */
export function voiceAgents(src: string): VoiceBlock[] {
  let toks: ReturnType<typeof tokenize>
  try { toks = tokenize(src) } catch { return [] }
  const out: VoiceBlock[] = []
  for (let i = 0; i + 1 < toks.length; i++) {
    if (toks[i].text !== 'voice' || toks[i + 1].text !== 'agent') continue
    let j = i + 2
    while (j < toks.length && toks[j].text !== '{') j++
    const block: VoiceBlock = {}
    for (let depth = 0; j < toks.length; j++) {
      const t = toks[j]
      if (t.kind === 'op' && t.text === '{') depth++
      else if (t.kind === 'op' && t.text === '}') { if (--depth === 0) break }
      else if (depth === 1 && (t.text === 'model' || t.text === 'voice') && toks[j + 1]?.text === ':' && toks[j + 2]?.kind === 'str') {
        const v = toks[j + 2]
        block[t.text] = { s: v.s, e: v.e, value: v.text.slice(1, -1) }
      }
    }
    out.push(block)
    i = j
  }
  return out
}

/** What the code names now: the provider and model of its first voice agent; undefined without a voice agent. */
export function voiceNamed(src: string): { provider: VoiceProvider | 'other'; model: string } | undefined {
  const blocks = voiceAgents(src)
  if (!blocks.length) return undefined
  const name = blocks[0].model?.value ?? ''
  for (const p of ['openai', 'gemini'] as const) {
    const { prefix } = VOICE_CHOICES[p]
    if (name.startsWith(prefix)) return { provider: p, model: name.slice(prefix.length) }
  }
  return { provider: name === 'mock' ? 'mock' : 'other', model: name }
}

/** The providers that `src` needs a key for. */
export const voiceKeysNeeded = (src: string): ('openai' | 'gemini')[] =>
  (['openai', 'gemini'] as const).filter((p) => voiceAgents(src).some((b) => b.model?.value.startsWith(VOICE_CHOICES[p].prefix)))

/** A voice program that reads the microphone: its Run button says Talk. */
export function talks(src: string): boolean {
  if (!voiceAgents(src).length) return false
  const toks = tokenize(src)
  return toks.some((t, i) => t.text === 'mic' && toks[i + 1]?.text === '(' && toks[i - 1]?.text !== 'fn')
}

/** `src` with every voice agent on `provider` and `model`, and a voice that provider has. */
export function retargetVoice(src: string, provider: VoiceProvider, model = VOICE_CHOICES[provider].models[0] ?? ''): string {
  const choice = VOICE_CHOICES[provider]
  const name = provider === 'mock' ? 'mock' : choice.prefix + model.replace(/["\\{}\s]/g, '')
  const edits: Span[] = []
  for (const b of voiceAgents(src)) {
    if (b.model) edits.push({ ...b.model, value: name })
    if (b.voice && choice.voices.length && !choice.voices.includes(b.voice.value)) edits.push({ ...b.voice, value: choice.voices[0] })
  }
  return edits.sort((a, b) => b.s - a.s).reduce((s, e) => s.slice(0, e.s) + `"${e.value}"` + s.slice(e.e), src)
}

/** `text` with every secret blanked, so a provider that echoes a key in an error cannot print it. */
export const scrub = (text: string, secrets: string[]): string =>
  secrets.filter((s) => s.length >= 8).reduce((t, s) => t.split(s).join('[key]'), text)

// ── the page ──────────────────────────────────────────────────────────────

type Keys = { openai?: string; gemini?: string }
const STORE = (p: string) => `tin.voice.key.${p}`
const session = {
  get: (p: string) => { try { return sessionStorage.getItem(STORE(p)) } catch { return null } },
  set: (p: string, v: string | null) => { try { v === null ? sessionStorage.removeItem(STORE(p)) : sessionStorage.setItem(STORE(p), v) } catch {} },
}

/** Wire the voice section of /play. `src` reads the editor, `rewrite` replaces its text, `stop` ends a running call. */
export function voicePanel(o: { src: () => string; rewrite: (src: string) => void; stop: () => void }) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
  const box = $('voice'), provider = $<HTMLSelectElement>('v-provider'), model = $<HTMLInputElement>('v-model')
  const key = $<HTMLInputElement>('v-key'), keep = $<HTMLInputElement>('v-keep'), log = $('v-log'), state = $('v-state')
  const keys: Keys = {}
  for (const p of ['openai', 'gemini'] as const) { const v = session.get(p); if (v) keys[p] = v }
  let shown: VoiceProvider | 'other' | undefined

  const sync = () => {
    const named = voiceNamed(o.src())
    // a server's voice socket carries a client's audio: not something the page's request box does
    box.hidden = !named || /^server\s+\w+/m.test(o.src())
    if (!named || box.hidden) return
    const p = named.provider
    if (p !== 'other') provider.value = p
    else provider.selectedIndex = -1
    const real = p === 'openai' || p === 'gemini'
    for (const el of box.querySelectorAll<HTMLElement>('[data-real]')) el.hidden = !real
    if (!real) return void (shown = p)
    const c = VOICE_CHOICES[p]
    if (document.activeElement !== model) model.value = named.model
    if (shown !== p) {
      $('v-models').replaceChildren(...c.models.map((m) => new Option(m, m)))
      key.value = keys[p] ?? ''
      keep.checked = session.get(p) !== null
      $('v-where').textContent = `Your key stays in this tab and goes only to ${c.host}.`
      shown = p
    }
  }
  const current = () => (provider.value === 'openai' || provider.value === 'gemini' ? provider.value : undefined)
  const save = () => {
    const p = current()
    if (!p) return
    keys[p] = key.value.trim() || undefined
    session.set(p, keep.checked && keys[p] ? keys[p]! : null)
  }
  provider.addEventListener('change', () => o.rewrite(retargetVoice(o.src(), provider.value as VoiceProvider)))
  model.addEventListener('change', () => { const p = current(); if (p && model.value.trim()) o.rewrite(retargetVoice(o.src(), p, model.value.trim())) })
  // a datalist only offers what matches the field: empty it on focus so every id shows, put it back if nothing is picked
  model.addEventListener('focus', () => { model.placeholder = model.value; model.value = '' })
  model.addEventListener('blur', () => { if (!model.value.trim()) model.value = model.placeholder })
  key.addEventListener('input', save)
  keep.addEventListener('change', save)
  $('v-forget').addEventListener('click', () => {
    o.stop()
    key.value = ''
    keep.checked = false
    save()
    state.textContent = 'key forgotten'
  })

  let mic = false, connected = ''
  const status = () => (state.textContent = [connected, mic ? 'microphone on' : ''].filter(Boolean).join(' · '))

  // one line per turn; a partial transcript grows its line until the final one replaces it
  const open: Partial<Record<'user' | 'assistant', HTMLElement>> = {}
  const line = (who: string, text: string, cls = '') => {
    const li = document.createElement('li')
    if (cls) li.className = cls
    const b = document.createElement('b')
    b.textContent = who
    const span = document.createElement('span')
    span.textContent = text
    li.append(b, ' ', span)
    log.append(li)
    li.scrollIntoView({ block: 'nearest' })
    return span
  }
  const turn = (role: 'user' | 'assistant') => (open[role] ??= line(role === 'user' ? 'you' : 'agent', ''))

  return {
    sync,
    /** The keys the code's providers need, or undefined with a message on screen and the field focused. */
    keysFor(src: string): Keys | undefined {
      const out: Keys = {}
      for (const p of voiceKeysNeeded(src)) {
        if (!keys[p]) {
          sync()
          state.textContent = `enter your ${VOICE_CHOICES[p].label} key first`
          key.focus()
          return undefined
        }
        out[p] = keys[p]
      }
      return out
    },
    start() {
      log.replaceChildren()
      delete open.user
      delete open.assistant
      mic = false
      connected = ''
      status()
    },
    listening() { mic = true; status() },
    /** The run ended or was stopped: the microphone is released and the connection gone. */
    end() { if (mic || connected) { mic = false; connected = 'call ended'; status(); connected = '' } },
    event(e: { type: string; [k: string]: any }) {
      if (e.type === 'partial') turn(e.role).textContent += e.text
      else if (e.type === 'transcript') { turn(e.role).textContent = e.text; delete open[e.role as 'user'] }
      else if (e.type === 'text') line('agent', e.text)
      else if (e.type === 'toolUse') line('tool', `${e.name}(${e.input})`, 'v-tool')
      else if (e.type === 'toolResult') line(e.ok ? 'result' : 'not run', e.output, 'v-tool')
      // the cut-off reply's final transcript still lands on its own line, which stays open until the turn is done
      else if (e.type === 'bargeIn') line('', 'you interrupted', 'v-note')
      else if (e.type === 'started') { connected = `connected: ${e.model}`; status() }
      else if (e.type === 'restart') line('', 'reconnecting', 'v-note')
      else if (e.type === 'done') delete open.assistant
      else if (e.type === 'closed') { connected = 'call ended'; status() }
    },
  }
}
