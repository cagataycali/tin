// The home page's "hear, watch, talk and draw": four programs on today's models (site/snippets/hear.tin, watch.tin,
// talk.tin, draw.tin), each beside a replay of its live, native run (site/data/media-scene.json, from site/media-run.mjs):
// what it sent and got back at the times it happened, what it printed and when, the sound, clip and picture it heard,
// saw and made, and how the time split between waiting on the model and Tin's own work. Drawn at build time (HTML, SVG,
// CSS): four radio toggles pick the pane with no script, as the gates do. site/media.js starts a pane's replay when the
// scene is on screen (its timings are CSS animation delays written here), keeps its clock and plays its sound when asked;
// without it, or with reduced motion, every pane is still and complete. A wait over LONG ms is replayed in LONG ms and
// the page says how much was skipped (the clock keeps the real time). No inline style and no outside file: the media are this
// site's own (site/public/media).
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The four panes, in order: the words on each toggle, and the model on its chip. */
export const PANES = [
  { id: 'hear', name: 'Hear', what: 'audio in' },
  { id: 'watch', name: 'Watch', what: 'video in' },
  { id: 'talk', name: 'Talk', what: 'voice in and out' },
  { id: 'draw', name: 'Draw', what: 'pictures out' },
]
/** A wait longer than this is drawn this long (ms of the replay), and says what was skipped. */
export const LONG = 3000

/** Seconds as the page writes them: 0.08 s, 2.55 s, 21.7 s; under a second of Tin's work, in ms. */
// a number and its unit never part (a no-break space)
export const sec = (ms) => (ms >= 10000 ? (ms / 1000).toFixed(1) : (ms / 1000).toFixed(2)) + '\u00a0s'
export const msec = (ms) => (ms >= 100 ? String(Math.round(ms)) : ms.toFixed(1)) + '\u00a0ms'
export const mb = (bytes) => (bytes / 1e6 >= 10 ? Math.round(bytes / 1e6) : (bytes / 1e6).toFixed(bytes >= 1e6 ? 1 : 2)) + '\u00a0MB'
const kb = (bytes) => Math.round(bytes / 1000) + '\u00a0KB'

/** The replay's own time for a moment of the run: long waits shortened to LONG. */
export function timeline(demo) {
  const marks = [...new Set([0, ...demo.events.filter((e) => e.kind !== 'text').map((e) => e.t), demo.wall])].sort((a, b) => a - b)
  // only a wait on a model is shortened (a call keeps its real time: you speak, it answers)
  const waits = []
  let from
  for (const e of demo.events) {
    if (e.kind === 'send') from = e.t
    if (e.kind === 'answered' && from !== undefined) { waits.push([from, e.t]); from = undefined }
  }
  const cuts = []
  for (let i = 1; i < marks.length; i++) {
    const [a, b] = [marks[i - 1], marks[i]]
    if (b - a > LONG && waits.some(([x, y]) => x <= a && b <= y)) cuts.push([a, b])
  }
  // inside a long wait the replay runs faster, so the wait still shows as one stretch (site/media.js undoes it for the clock)
  const shown = (t) => {
    let d = t
    for (const [a, b] of cuts) if (t > a) d -= (Math.min(t, b) - a) * (1 - LONG / (b - a))
    return d
  }
  return { shown, cuts, total: shown(demo.wall) }
}

/** What the run did, one row each, in plain words: every request, call and answer but the text streaming in. */
export function rows(demo, id) {
  const out = []
  const ev = demo.events
  let lastDone = 0
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i]
    if (e.kind === 'send') {
      if (ev[i - 1]?.kind === 'result') continue
      if (e.path === '/files') out.push({ t: e.t, html: `uploads the clip, ${kb(e.bytes)}` })
      else if (e.path === '/images/generations') out.push({ t: e.t, html: `asks gpt-image-2.6-flare to draw it` })
      else if (e.kinds?.includes('input_audio')) out.push({ t: e.t, html: `sends the question, ${kb(e.bytes)} of sound` })
      else if (e.kinds?.includes('input_video_reference')) out.push({ t: e.t, html: 'asks about the clip' })
      else out.push({ t: e.t, html: `asks ${esc(demo.model)}` })
    } else if (e.kind === 'answered') lastDone = e.t
    else if (e.kind === 'tool') {
      const input = JSON.parse(e.input)
      const args = Object.entries(input).map(([k, v]) => `${k}: ${JSON.stringify(v).length > 34 ? JSON.stringify(v).slice(0, 31) + '…"' : JSON.stringify(v)}`).join(', ')
      out.push({ t: e.t, html: `the model calls <code>${esc(e.name)}(${esc(args)})</code>` })
    } else if (e.kind === 'result') {
      out.push({ t: e.t, html: `Tin runs it and sends back <code>${esc(JSON.stringify(e.output))}</code>, ${msec(e.t - lastDone)} later` })
    } else if (e.kind === 'video_read_call_output') out.push({ t: e.t, html: `the model reads ${e.frames} frames of it`, frames: true })
    else if (e.kind === 'image') out.push({ t: e.t, html: `the picture comes back, ${mb(e.bytes)}`, image: true })
    else if (e.kind === 'text' && ev.slice(0, i).every((x) => x.kind !== 'text' || x.t < lastDone)) out.push({ t: e.t, html: 'the answer streams in' })
    else if (e.kind === 'sound') out.push({ t: e.t, html: 'its voice starts coming back', sound: true })
    else if (e.kind === 'print' && id === 'talk' && /^\s+\w+ \{/.test(e.text)) {
      const [, name, input] = /^\s+(\w+) (\{.*\})$/.exec(e.text)
      out.push({ t: e.t, html: `the model calls <code>${esc(name)}(${esc(Object.entries(JSON.parse(input)).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', '))})</code>, Tin answers` })
    } else if (e.kind === 'print' && id === 'talk' && e.text.startsWith('you:')) out.push({ t: e.t, html: 'it has heard you' })
  }
  if (id === 'talk') out.unshift({ t: 0, html: `you speak, ${sec(demo.input.seconds * 1000)}, sent as you say it` })
  return out.sort((a, b) => a.t - b.t)
}

/** The bars of a sound, drawn as small rounded marks, one per peak: once dim, and once lit on top of it (a replay lights
 *  it as the sound went: sent at once, spoken, or coming back). */
function wave(peaks, cls) {
  const n = peaks.length, w = 4, gap = 2, h = 40
  const bars = peaks.map((p, i) => { const bh = Math.max(2, Math.round(p * h)); return `<rect x="${i * (w + gap)}" y="${(h - bh) / 2}" width="${w}" height="${bh}" rx="2"/>` }).join('')
  const svg = (c) => `<svg class="wave ${c}" viewBox="0 0 ${n * (w + gap) - gap} ${h}" preserveAspectRatio="none" aria-hidden="true" focusable="false">${bars}</svg>`
  return `<div class="wv ${cls}">${svg('dim')}${svg('lit')}</div>`
}

/** The track: the replay's time from start to exit, the stretches spent waiting on the model (or speaking, for a call),
 *  and a fill that grows as the replay plays. */
function track(demo, id, tl) {
  const W = 1000, x = (t) => ((tl.shown(t) / tl.total) * W).toFixed(1)
  const spans = []
  if (id === 'talk') {
    spans.push(['you', 0, demo.input.seconds * 1000])
    // the reply's sound as it came: from its first bytes in the speaker's file to its last
    if (demo.growth.length) spans.push(['reply', demo.growth[0][0], demo.growth.at(-1)[0]])
  } else {
    let from
    for (const e of demo.events) {
      if (e.kind === 'send') from = e.t
      if (e.kind === 'answered' && from !== undefined) { spans.push(['wait', from, e.t]); from = undefined }
    }
  }
  const rects = spans.map(([k, a, b]) => `<rect class="${k}" x="${x(a)}" y="${k === 'reply' ? 13 : 1}" width="${Math.max(2, x(b) - x(a)).toFixed(1)}" height="${id === 'talk' ? 10 : 22}" rx="3"/>`).join('')
  const cuts = tl.cuts.map(([a, b]) => `<path class="cut" d="M${(Number(x(a)) + Number(x(b))) / 2 - 6} 26 l6 -28 M${(Number(x(a)) + Number(x(b))) / 2 + 2} 26 l6 -28"/>`).join('')
  return `<div class="track"><svg viewBox="0 0 ${W} 24" preserveAspectRatio="none" aria-hidden="true" focusable="false"><rect class="rail" x="0" y="1" width="${W}" height="22" rx="4"/>${rects}${cuts}</svg><span class="fill"></span></div>`
}

/** One pane: the program, then its run. */
function pane(p, k, demo, code, source) {
  const tl = timeline(demo)
  const at = (t) => tl.shown(t)
  const log = rows(demo, p.id)
  const lines = demo.printed.split('\n')
  const out = lines.map((l, i) => `<span class="ln l${i}">${esc(l)}\n</span>`).join('')
  const skipped = tl.cuts.reduce((n, [a, b]) => n + (b - a - LONG), 0)
  const audio = (file, t, label) => `<audio src="/media/${file}" preload="none" controls data-at="${Math.round(at(t))}" aria-label="${esc(label)}"></audio>`
  let media = ''
  if (p.id === 'hear') {
    const sent = demo.events.find((e) => e.kind === 'send').t
    media = `<div class="in"><p class="lab">ask.wav, ${sec(demo.input.seconds * 1000)}</p>${wave(demo.input.peaks, 'ask')}${audio(demo.input.audio, sent, 'The spoken question')}</div>`
  } else if (p.id === 'watch') {
    media = `<div class="row2"><div class="in"><p class="lab">arm.mp4, ${demo.input.seconds}\u00a0s: the simulated arm, filmed by Tin</p><video src="/media/${demo.input.video}" poster="/media/${demo.input.poster}" width="480" height="360" muted playsinline loop preload="metadata" controls aria-label="The clip: a simulated robot arm lifts and waves"></video></div>
<div class="read"><p class="lab">The ${demo.input.read.length} frames the model read</p><div class="frames">${demo.input.read.map((f) => `<img src="/media/${f.image}" width="267" height="200" loading="lazy" alt="">`).join('')}</div></div></div>`
  } else if (p.id === 'talk') {
    const sound = demo.events.find((e) => e.kind === 'sound')
    media = `<div class="in"><p class="lab">you, ${sec(demo.input.seconds * 1000)}</p>${wave(demo.input.peaks, 'ask')}${audio(demo.input.audio, 0, 'What you say')}</div>
<div class="in reply"><p class="lab">its reply, ${sec(demo.output.seconds * 1000)}</p>${wave(demo.output.peaks, 'said')}${audio(demo.output.audio, sound.t, 'The spoken reply')}</div>`
  } else if (p.id === 'draw') {
    media = `<figure class="drawn"><img src="/media/${demo.output.image}" width="426" height="640" loading="lazy" alt="A wind-up tin robot with a key in its back: the picture the program drew"><figcaption>drawn.png, shown smaller</figcaption></figure>`
  }
  const stat = p.id === 'talk'
    ? `<p class="split"><span class="key you"></span>you speak, <span class="key wait"></span>its voice comes back. <b>${sec(demo.wall)}</b> start to exit, in <b>${msec(demo.cpu)}</b> of processor time and <b>${mb(demo.rss)}</b> of memory.</p>`
    : `<p class="split"><b>${sec(demo.wall)}</b> start to exit: <span class="key wait"></span><b>${sec(demo.waiting)}</b> waiting on OpenAI, <span class="key own"></span><b>${msec(demo.own)}</b> Tin’s own.</p>`
  return `<div class="mp p${k} m-${p.id}" data-pane="${p.id}" data-total="${Math.round(tl.total)}" data-wall="${Math.round(demo.wall)}" data-cuts="${tl.cuts.map(([a, b]) => `${Math.round(a)}-${Math.round(b)}`).join(',')}">
<figure class="prog"><figcaption>${p.id}.tin</figcaption><pre class="code" aria-label="${p.id}.tin"><code>${code(source(p.id).trimEnd())}</code></pre></figure>
<div class="run">
<p class="who"><span class="chip">${esc(p.id === 'draw' ? `${demo.model} + ${demo.painter}` : demo.model)}</span><span class="clock" aria-hidden="true">${sec(demo.wall)}</span></p>
${track(demo, p.id, tl)}${skipped ? `<p class="fine skipped">The replay skips ${sec(skipped)} of waiting; the clock does not.</p>` : ''}
<ol class="log">${log.map((r, i) => `<li class="r${i}"><span class="at">${sec(r.t)}</span> ${r.html}</li>`).join('')}</ol>
${p.id === 'draw' ? `<div class="row2">${media}<div class="said"><pre class="out wrapped" aria-label="what ${p.id}.tin printed"><code>${out}</code></pre>
${stat}</div></div>` : `${media}
<pre class="out wrapped" aria-label="what ${p.id}.tin printed"><code>${out}</code></pre>
${stat}`}
</div>
</div>`
}

/** The scene: the toggles, the four panes, the controls. */
export function mediaHtml(scene, code, source) {
  const toggles = PANES.map((p, k) => `<label for="m${k}"><span>${p.name}</span> <small>${p.what}</small></label>`).join('')
  return `<div class="media" data-panes="${PANES.length}">
${PANES.map((p, k) => `<input type="radio" name="media" id="m${k}"${k ? '' : ' checked'}>`).join('')}
<div class="sw" role="group" aria-label="Pick a program">${toggles}</div>
<div class="mpanes">${PANES.map((p, k) => pane(p, k, scene[p.id], code, source)).join('\n')}</div>
<div class="ctl" role="group" aria-label="Replay"><button type="button" data-act="pause">Pause</button><button type="button" data-act="play">Replay</button><button type="button" data-act="sound" aria-pressed="false">With sound</button></div>
<p class="fine">Run live on ${esc(scene.recorded)}, built with <code>tin build --native</code>, on ${esc(scene.machine.replace(/, darwin$/, ', macOS'))}. The replay keeps the times it ran at.</p>
</div>`
}

/** When each thing shows in a replay: a CSS animation delay per row, printed line, picture and frame, and the fill's
 *  length. Only for readers who have not asked for less motion. */
export function mediaCss(scene) {
  const rules = []
  for (const p of PANES) {
    const demo = scene[p.id], tl = timeline(demo), sel = `.media.js .mp.m-${p.id}.go`
    const d = (t) => `${(tl.shown(t) / 1000).toFixed(3)}s`
    rows(demo, p.id).forEach((r, i) => rules.push(`${sel} .r${i}{animation:media-in .3s var(--spring) ${d(r.t)} both}`))
    demo.events.filter((e) => e.kind === 'print').forEach((e, i) => rules.push(`${sel} .l${i}{animation:media-in .3s ease-out ${d(e.t)} both}`))
    rules.push(`${sel} .fill{animation:media-fill ${(tl.total / 1000).toFixed(3)}s linear both}`)
    const read = demo.events.find((e) => e.kind === 'video_read_call_output')
    if (read) rules.push(`${sel} .frames img{animation:media-in .3s ease-out ${d(read.t)} both}`, ...demo.input.read.map((_, i) => `${sel} .frames img:nth-child(${i + 1}){animation-delay:${((tl.shown(read.t) + i * 60) / 1000).toFixed(3)}s}`))
    const image = demo.events.find((e) => e.kind === 'image')
    if (image) rules.push(`${sel} .drawn img{animation:media-pop .45s var(--spring) ${d(image.t)} both}`)
    // a sound lights as it went: hear's question all at once when sent, a call's words as they were said, its reply
    // as its bytes came
    const wipe = (cls, from, to) => rules.push(`${sel} .wv.${cls} .lit{animation:media-wipe ${(Math.max(250, tl.shown(to) - tl.shown(from)) / 1000).toFixed(3)}s linear ${d(from)} both}`)
    if (p.id === 'hear') { const sent = demo.events.find((e) => e.kind === 'send').t; wipe('ask', sent, sent) }
    if (p.id === 'talk') {
      wipe('ask', 0, demo.input.seconds * 1000)
      if (demo.growth.length) wipe('said', demo.growth[0][0], demo.growth.at(-1)[0])
    }
  }
  return `/* the hear, watch, talk and draw replays (site/media.mjs) */
@media (prefers-reduced-motion: no-preference){
${rules.join('\n')}
}
@keyframes media-in{from{opacity:0;transform:translateY(4px)}}
@keyframes media-pop{from{opacity:0;transform:scale(.92)}}
@keyframes media-fill{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@keyframes media-wipe{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}
`
}
