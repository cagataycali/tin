// tin.ad console: robot runs. A Tin robot run is a `robot.run <kind>` span with one
// `robot.window` child per second of run time (src/robot-prelude.ts __rt_*). Runs reach the console two ways:
// - from a tin.ad deployment, like every tenant span (cloud/spans.ts over TIN_SPANS);
// - from `tin run` / a WASI or native build on the owner's own machine (where robots actually are): OTLP/HTTP JSON to
//   POST https://api.tin.ad/v1/traces with the owner's `tin login` session (or a read+deploy CI token) as the bearer.
//   Those are stored under the source name `local:<owner id>` (a deployment name never has a ':'), with the same
//   checks, redaction and daily cap as tenant spans.
// Pages: /console/robots (runs) and /console/robots/<source>/<trace>/<span> (one run: timeline, joint plot, policy
// latency histogram, events). JSON: GET /v1/robots, GET /v1/robots/<source>/<trace>/<span>. No script: server SVG.

import { normalize, type SpanRow, type WireSpan } from './spans.ts'
import { canny } from '../site/canny.mjs'

export const LOCAL = 'local'
/** where a signed-in owner's own runs are stored */
export const localName = (owner: string) => `local:${owner}`
/** the largest OTLP body accepted (a batch of 256 spans with events fits well under it) */
export const MAX_OTLP_BYTES = 1 << 20

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

// ---- OTLP/JSON in -------------------------------------------------------------------------------------------

function anyValue(v: any): unknown {
  if (!v || typeof v !== 'object') return undefined
  if ('stringValue' in v) return String(v.stringValue)
  if ('intValue' in v) return Number(v.intValue)
  if ('doubleValue' in v) return Number(v.doubleValue)
  if ('boolValue' in v) return !!v.boolValue
  if ('arrayValue' in v) return (v.arrayValue?.values ?? []).map(anyValue)
  return undefined
}
function attrsOf(kvs: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (Array.isArray(kvs)) for (const kv of kvs) if (kv && typeof kv.key === 'string') { const v = anyValue(kv.value); if (v !== undefined) out[kv.key] = v }
  return out
}
// OTLP times are decimal-string nanoseconds; the store keeps microseconds
const us = (ns: unknown) => { try { return Number(BigInt(String(ns ?? '0')) / 1000n) } catch { return 0 } }

/** ExportTraceServiceRequest (OTLP/JSON) → the compact spans cloud/spans.ts normalizes. Malformed parts are skipped. */
export function otlpToWire(body: any): WireSpan[] {
  const out: WireSpan[] = []
  for (const rs of Array.isArray(body?.resourceSpans) ? body.resourceSpans : []) {
    for (const ss of Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : []) {
      for (const s of Array.isArray(ss?.spans) ? ss.spans : []) {
        const st = us(s.startTimeUnixNano), en = us(s.endTimeUnixNano)
        out.push({
          t: String(s.traceId ?? '').toLowerCase(), s: String(s.spanId ?? '').toLowerCase(), p: String(s.parentSpanId ?? '').toLowerCase(),
          n: String(s.name ?? ''), k: Number(s.kind ?? 1), st, d: Math.max(0, en - st), c: Number(s.status?.code ?? 0), m: String(s.status?.message ?? ''),
          a: attrsOf(s.attributes), e: (Array.isArray(s.events) ? s.events : []).map((e: any) => ({ n: String(e?.name ?? ''), t: us(e?.timeUnixNano), a: attrsOf(e?.attributes) })),
        })
      }
    }
  }
  return out
}

/** the rows to store for one OTLP body, under `name` (normalize caps a batch at 256 spans; the rest are dropped) */
export function ingestRows(name: string, body: unknown): { rows: SpanRow[]; got: number } {
  const wire = otlpToWire(body)
  return { rows: normalize(name, wire), got: wire.length }
}

// ---- runs -----------------------------------------------------------------------------------------------------

export interface RunSummary {
  source: string; traceId: string; spanId: string; startUs: number; durUs: number
  kind: string; model: string; world: string; policy: string; hz: number; ticks: number; planned: number
  misses: number; clips: number; stoppedBy: string; fault: string; error: boolean; paced: boolean
}
/** the source shown and used in URLs: a deployment's name, or "local" */
export const sourceOf = (name: string) => (name.startsWith('local:') ? LOCAL : name)
const n = (v: unknown) => (typeof v === 'number' ? v : Number(v ?? 0) || 0)
export function runSummary(r: SpanRow): RunSummary {
  const a = r.attrs
  return {
    source: sourceOf(r.name), traceId: r.traceId, spanId: r.spanId, startUs: r.startUs, durUs: r.durUs,
    kind: String(a['tin.robot.kind'] ?? r.sname.replace(/^robot\.run /, '')), model: String(a['tin.robot.model'] ?? ''), world: String(a['tin.robot.world'] ?? ''),
    policy: String(a['tin.robot.policy'] ?? ''), hz: n(a['tin.robot.hz']), ticks: n(a['tin.robot.ticks']), planned: n(a['tin.robot.ticks.planned']),
    misses: n(a['tin.robot.misses']), clips: n(a['tin.robot.clips']), stoppedBy: String(a['tin.robot.stopped_by'] ?? ''), fault: String(a['tin.robot.fault'] ?? ''),
    error: r.status === 2, paced: a['tin.robot.paced'] === true || a['tin.robot.paced'] === 'true',
  }
}

export interface Hist { bounds: number[]; counts: number[]; n: number; p50: number | null; p95: number | null; max: number; avg: number }
const nums = (v: unknown) => String(v ?? '').split(',').filter((x) => x !== '').map(Number)
/** a run's histogram (bucket counts over bounds; the last bucket is above them all); p50/p95 = the bucket's upper bound */
export function histOf(a: Record<string, unknown>, key: 'tick' | 'policy'): Hist | null {
  const bounds = nums(a['tin.robot.hist.bounds_ms']), counts = nums(a[`tin.robot.${key}.hist`])
  if (!bounds.length || counts.length !== bounds.length + 1) return null
  const total = counts.reduce((x, y) => x + y, 0)
  const at = (q: number) => { let c = 0; for (let i = 0; i < counts.length; i++) { c += counts[i]; if (c >= q * total) return i < bounds.length ? bounds[i] : Infinity } return null }
  return { bounds, counts, n: total, p50: total ? at(0.5) : null, p95: total ? at(0.95) : null, max: n(a[`tin.robot.${key}.max_ms`]), avg: n(a[`tin.robot.${key}.avg_ms`]) }
}

export interface Window { first: number; ticks: number; holds: number; misses: number; clips: number; startUs: number; durUs: number; polMax: number; every: number; q: number[][]; events: SpanRow['events'] }
export interface RunDetail extends RunSummary {
  joints: string[]; attrs: Record<string, unknown>; windows: Window[]; events: (SpanRow['events'][number] & { window: number })[]
  /** histograms of tick work and policy time over the whole run */
  latency: { tick: Hist | null; policy: Hist | null }; open: { name: string; durUs: number; attrs: Record<string, unknown> } | null; remoteCalls: number; truncated: boolean
}

/** One run from its trace's spans (cloud/spans.ts trace(), ≤ 500 rows: a run over ~8 minutes shows its first windows). */
export function runDetail(run: SpanRow, spans: SpanRow[]): RunDetail {
  const kids = spans.filter((s) => s.parentId === run.spanId)
  const wins = kids.filter((s) => s.sname === 'robot.window').sort((a, b) => a.startUs - b.startUs)
  const windows = wins.map((w): Window => ({
    first: n(w.attrs['tin.robot.tick.first']), ticks: n(w.attrs['tin.robot.ticks']), holds: n(w.attrs['tin.robot.holds']), misses: n(w.attrs['tin.robot.misses']),
    clips: n(w.attrs['tin.robot.clips']), startUs: w.startUs, durUs: w.durUs, polMax: n(w.attrs['tin.robot.policy.max_ms']), every: n(w.attrs['tin.robot.q.every']) || 1,
    q: String(w.attrs['tin.robot.q'] ?? '').split(';').filter(Boolean).map((row) => row.split(',').map(Number)), events: w.events,
  }))
  const winIds = new Set(wins.map((w) => w.spanId))
  const open = kids.find((s) => s.sname.startsWith('robot.policy.open'))
  const sum = runSummary(run)
  return {
    ...sum, joints: String(run.attrs['tin.robot.joints'] ?? '').split(',').filter(Boolean), attrs: run.attrs, windows,
    events: windows.flatMap((w, i) => w.events.map((e) => ({ ...e, window: i }))),
    latency: { tick: histOf(run.attrs, 'tick'), policy: histOf(run.attrs, 'policy') },
    open: open ? { name: open.sname, durUs: open.durUs, attrs: open.attrs } : null,
    remoteCalls: spans.filter((s) => s.kind === 3 && winIds.has(s.parentId)).length,
    truncated: sum.ticks > windows.reduce((a, w) => a + w.ticks, 0),
  }
}

// ---- HTML -----------------------------------------------------------------------------------------------------

const utc = (us: number) => new Date(us / 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
const ms = (us: number) => (us >= 10_000_000 ? `${(us / 1e6).toFixed(1)} s` : us >= 1000 ? `${Math.round(us / 1000)} ms` : `${us} µs`)
const runHref = (r: RunSummary) => `/console/robots/${encodeURIComponent(r.source)}/${r.traceId}/${r.spanId}`

export function robotsPage(runs: RunSummary[]): string {
  const intro = '<h1>Robots</h1>'
  // no runs: Canny wound up as a tin robot, waiting for the first one
  if (!runs.length) return `${intro}<div class="empty">${canny('robot')}<div><p><strong>No robot runs yet.</strong> Run one on your machine and it reports here:</p><pre tabindex="0"><code>tin run --console robot.tin</code></pre><p><a href="https://tin.ad/docs/ref/robot/#observe">Observe a run</a></p></div></div>`
  const rows = runs.map((r) => `<tr><td>${utc(r.startUs)}</td><td><a href="${runHref(r)}">${esc(r.kind)}</a><span class="m">${esc(r.model)} · ${esc(r.world)}</span></td>
<td class="hide-s"><code>${esc(r.policy)}</code></td><td class="n">${r.hz} Hz</td><td class="n">${r.ticks}${r.planned && r.planned !== r.ticks ? `/${r.planned}` : ''}</td>
<td class="n${r.misses ? ' bad' : ''}">${r.misses || '—'}</td><td class="n hide-s">${r.clips || '—'}</td><td${r.error ? ' class="bad"' : ''}>${esc(r.stoppedBy)}</td><td class="hide-s">${esc(r.source)}</td></tr>`).join('\n')
  return `${intro}<table><thead><tr><th scope="col">Time</th><th scope="col">Robot</th><th scope="col" class="hide-s">Policy</th><th scope="col" class="n">Rate</th><th scope="col" class="n">Ticks</th><th scope="col" class="n">Missed</th><th scope="col" class="n hide-s">Clips</th><th scope="col">Ended by</th><th scope="col" class="hide-s">Source</th></tr></thead><tbody>${rows}</tbody></table>`
}

/** windows as bars (ticks run, holds shaded), with missed ticks, clips, refusals and faults marked above */
export function timelineSvg(d: RunDetail): string {
  const W = 720, H = 72, n0 = Math.max(1, d.windows.length), bw = W / n0
  const tall = Math.max(1, ...d.windows.map((w) => w.ticks))
  const bars = d.windows.map((w, i) => {
    const h = Math.round((w.ticks / tall) * 40), x = (i * bw).toFixed(1), wd = Math.max(1, bw - 1).toFixed(1)
    const marks = [w.misses ? `<rect class="miss" x="${x}" y="4" width="${wd}" height="6"><title>${w.misses} missed</title></rect>` : '', w.clips ? `<rect class="clip" x="${x}" y="12" width="${wd}" height="4"><title>${w.clips} clipped</title></rect>` : '',
      w.events.some((e) => e.name === 'robot.refusal' || e.name === 'robot.watchdog' || e.name === 'robot.estop') ? `<rect class="bad" x="${x}" y="0" width="${wd}" height="18"><title>${esc(w.events.filter((e) => /refusal|watchdog|estop/.test(e.name)).map((e) => e.name).join(', '))}</title></rect>` : ''].join('')
    return `<rect class="tick" x="${x}" y="${H - 8 - h}" width="${wd}" height="${h}"><title>second ${i}: ticks ${w.first}–${w.first + w.ticks - 1}, ${w.holds} holds, ${w.misses} missed, ${w.clips} clipped</title></rect>${marks}`
  }).join('')
  return `<svg class="tl" viewBox="0 0 ${W} ${H}" role="img" aria-label="Timeline: one bar per second of run time"><g>${bars}</g><text x="0" y="${H}" class="ax">0 s</text><text x="${W}" y="${H}" text-anchor="end" class="ax">${d.windows.length} s</text></svg><p class="m jt tlx" aria-hidden="true"><span>0 s</span><span>${d.windows.length} s</span></p>`
}

/** every joint's sampled position over the run (about 10 samples a second), one line each */
export function jointsSvg(d: RunDetail): string {
  const pts: { t: number; q: number[] }[] = []
  for (const w of d.windows) w.q.forEach((q, i) => pts.push({ t: (w.first + i * w.every) / (d.hz || 1), q }))
  if (!pts.length || !d.joints.length) return '<p class="m">No joint samples.</p>'
  // small multiples (TASTE C11): one row per joint with its name written next to its own line, one ink colour, and the
  // row's own range in words, so no line hides behind another and phones get real 12 px+ text instead of scaled SVG text
  const W = 300, H = 24, t1 = Math.max(1e-9, pts[pts.length - 1].t)
  const rows = d.joints.map((j, k) => {
    const v = pts.map((p) => p.q[k] ?? 0), lo = Math.min(...v), hi = Math.max(...v), span = hi - lo
    const y = (x: number) => (span < 1e-6 ? H / 2 : H - 2 - ((x - lo) / span) * (H - 4)).toFixed(1)
    const line = `<polyline class="j" points="${pts.map((p, i) => `${((p.t / t1) * W).toFixed(1)},${y(v[i])}`).join(' ')}"/>`
    const range = span < 1e-6 ? `${lo.toFixed(2)} rad, did not move` : `${lo.toFixed(2)} to ${hi.toFixed(2)} rad`
    return `<li><span class="jn">${esc(j)}</span><svg class="jl" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${line}</svg><span class="m jr">${range}</span></li>`
  }).join('')
  return `<ul class="jm" aria-label="Joint positions over the run, one row per joint">${rows}</ul><p class="m jt"><span>0 s</span><span>${t1.toFixed(1)} s</span></p>`
}

/** a latency histogram: one bar per bucket, labelled with its upper bound */
export function histSvg(h: Hist, label: string): string {
  const W = 720, H = 130, bw = W / h.counts.length, top = Math.max(1, ...h.counts)
  const bars = h.counts.map((c, i) => {
    const bh = Math.round((c / top) * (H - 40)), x = (i * bw).toFixed(1), le = i < h.bounds.length ? `≤ ${h.bounds[i]} ms` : `> ${h.bounds[h.bounds.length - 1]} ms`
    return `<rect class="hb" x="${x}" y="${H - 28 - bh}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${bh}"><title>${le}: ${c}</title></rect><text x="${(i * bw + bw / 2).toFixed(1)}" y="${H - 4}" text-anchor="middle" class="ax${i % 2 ? ' odd' : ''}">${i < h.bounds.length ? h.bounds[i] : '∞'}</text>`
  }).join('')
  return `<svg class="hg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}: calls per latency bucket (ms)">${bars}</svg>`
}

export function runPage(d: RunDetail, traceHref: string | null): string {
  const p = (h: Hist | null) => (h ? `${h.p50 === null ? '—' : `≤ ${h.p50}`} / ${h.p95 === null ? '—' : `≤ ${h.p95}`} / ${h.max} ms` : '—')
  const kv: [string, string][] = [
    ['Robot', `${esc(d.kind)} <span class="m">${esc(d.model)} in ${esc(d.world)}</span>`], ['Policy', `<code>${esc(d.policy)}</code>`],
    ['Rate', `${d.hz} Hz${d.paced ? ' · paced on the wall clock' : ' · virtual clock'}`], ['Ticks', `${d.ticks}${d.planned !== d.ticks ? ` of ${d.planned}` : ''} <span class="m">(${(d.ticks / (d.hz || 1)).toFixed(2)} s of run time; ${ms(d.durUs)} on the wall clock)</span>`],
    ['Missed ticks', String(d.misses)], ['Clipped targets', String(d.clips)], ['Ended by', `<span${d.error ? ' class="bad"' : ''}>${esc(d.stoppedBy)}${d.fault ? `: ${esc(d.fault)}` : ''}</span>`],
    ['Policy time p50 / p95 / max', p(d.latency.policy)], ['Tick work p50 / p95 / max', p(d.latency.tick)],
  ]
  if (d.open) kv.push(['Policy loaded', `${esc(String(d.open.attrs['tin.robot.policy.name'] ?? d.open.name))} in ${ms(d.open.durUs)}${d.open.attrs['tin.robot.policy.sha256'] ? ` <span class="m">sha256 ${esc(String(d.open.attrs['tin.robot.policy.sha256']).slice(0, 16))}…</span>` : ''}`])
  if (d.remoteCalls) kv.push(['Remote calls kept', `${d.remoteCalls} <span class="m">(8 per second, plus every one slower than a tick)</span>`])
  const at = (e: RunDetail['events'][number]) => (e.attrs.tick !== undefined ? `${(Number(e.attrs.tick) / (d.hz || 1)).toFixed(2)} s` : `${e.window} s`)
  const row = (e: RunDetail['events'][number]) => `<tr><td class="n">${at(e)}</td><td class="n">${esc(e.attrs.tick ?? '')}</td><td>${esc(e.name.replace(/^robot\./, ''))}</td><td>${esc(Object.entries(e.attrs).filter(([k, v]) => k !== 'tick' && v !== '' && v !== undefined).map(([k, v]) => `${k}=${v}`).join(' '))}</td></tr>`
  const head = '<table><thead><tr><th scope="col" class="n">At</th><th scope="col" class="n">Tick</th><th scope="col">Event</th><th scope="col">Details</th></tr></thead><tbody>'
  // refusals, misses, watchdog trips, estop first and in full; clips (the most frequent) folded
  const main = d.events.filter((e) => e.name !== 'robot.clip').slice(0, 200), clips = d.events.filter((e) => e.name === 'robot.clip')
  const evs = (main.length ? `${head}${main.map(row).join('\n')}</tbody></table>` : '') +
    (clips.length ? `<details><summary>${clips.length} clip event${clips.length > 1 ? 's' : ''} kept (of ${d.clips} clipped targets)</summary>${head}${clips.slice(0, 400).map(row).join('\n')}</tbody></table></details>` : '')
  return `<p class="m"><a href="/console/robots">Robots</a> / ${esc(d.source)}</p><h1>${esc(d.kind)} · ${utc(d.startUs)}</h1>
<dl class="kv">${kv.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
${d.truncated ? '<p class="m">Long run: the charts show its first part; the totals are the whole run.</p>' : ''}
<h2>Timeline</h2><div class="chart">${timelineSvg(d)}<p class="m">Ticks per second. Marks along the top: <span class="k">missed</span>, <span class="k c">clipped</span>, <span class="k r">refused</span>.</p></div>
<h2>Joints</h2><div class="chart">${jointsSvg(d)}</div>
<h2>Policy latency (ms)</h2>${d.latency.policy ? `<div class="chart">${histSvg(d.latency.policy, 'Policy latency')}</div>` : '<p class="m">No histogram.</p>'}
<h2>Events</h2>${evs || '<p>None.</p>'}
${traceHref ? `<p><a href="${traceHref}">The whole trace</a></p>` : ''}`
}

export const ROBOTS_CSS = `svg.tl,svg.hg{width:100%;height:auto;display:block;margin:8px 0}svg .tick{fill:var(--mute)}svg .miss{fill:var(--fg)}svg .clip{fill:var(--flux)}svg .bad{fill:var(--fg);opacity:.2}
svg .ax{font:11px var(--mono);fill:var(--mute)}svg .hb{fill:var(--metal)}svg polyline.j{fill:none;stroke-width:1.5;stroke:var(--flux);vector-effect:non-scaling-stroke}ul.jm{list-style:none;padding:0;margin:0}ul.jm li{display:grid;grid-template-columns:minmax(8em,auto) 1fr minmax(9em,auto);gap:4px 16px;align-items:center;padding:4px 0;border-top:1px solid var(--rule)}ul.jm li:first-child{border:0}ul.jm .jn{font:var(--s1) var(--mono)}svg.jl{width:100%;height:24px}p.jt{display:flex;justify-content:space-between;margin:4px 0 0}p.jt.tlx{display:none}@media (max-width:480px){ul.jm li{grid-template-columns:1fr auto}svg.hg .ax{font-size:24px}svg.hg .ax.odd{display:none}svg.tl .ax{display:none}p.jt.tlx{display:flex}ul.jm svg.jl{grid-column:1/-1;grid-row:2}}
`
