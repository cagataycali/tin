// ⌘K search. Loaded on first use (from the header button, ⌘K / Ctrl+K or "/"); fetches search.json once.
// Everything runs in the page: no service, works offline once loaded.
let dlg, input, list, status, suggest, more, index
// A single search field stays in place while the list scrolls. Results and suggestions use the same keyboard model.
const css = `
dialog.find { width: min(42rem, calc(100vw - 32px)); max-height: min(40rem, 80dvh); margin: 9vh auto auto; padding: 0; border: 1px solid var(--ink-line); border-radius: var(--r); background: var(--panel); color: var(--fg); overflow: hidden; }
dialog.find[open] { display: grid; grid-template-rows: auto auto minmax(0, 1fr); }
dialog.find::backdrop { background: rgb(0 0 0 / 48%); }
dialog.find form { display: flex; align-items: center; gap: 12px; margin: 0; padding: 12px 20px; border-bottom: 1px solid var(--rule); }
dialog.find form:focus-within { box-shadow: inset 0 -2px 0 var(--flux); }
dialog.find form svg { width: 20px; height: 20px; flex: none; color: var(--mute); }
dialog.find input { min-width: 0; flex: 1; border: 0; padding: 4px 0; background: none; outline: none; font-size: 1.125rem; }
dialog.find input::placeholder { color: var(--mute); }
dialog.find .sr-dismiss { padding-inline: 8px; min-height: 36px; border: 1px solid var(--rule); border-radius: var(--r-s); font: var(--s1) var(--mono); color: var(--mute); }
dialog.find .sr-dismiss:hover { color: var(--flux); border-color: var(--flux); }
dialog.find .sr-head { display: flex; align-items: center; gap: 16px; padding: 16px 20px; }
dialog.find .sr-more { margin-left: auto; color: var(--flux); font-size: var(--s1); min-height: 32px; text-decoration: underline; text-underline-offset: .25em; white-space: nowrap; }
dialog.find .sr-head .canny { display: none; flex: none; }
dialog.find.none .sr-head .canny { display: block; }
dialog.find .m { margin: 0; overflow-wrap: anywhere; }
dialog.find .suggest { display: flex; flex-wrap: wrap; gap: 8px 20px; padding: 0 20px 20px; }
dialog.find .suggest[hidden] { display: none; }
dialog.find .suggest button { font: 500 var(--s1) var(--mono); min-height: 32px; color: var(--flux); text-decoration: underline; text-underline-offset: .25em; }
#search-results { list-style: none; margin: 0; padding: 0 8px 8px; overflow-y: auto; overscroll-behavior: contain; }
#search-results:empty { display: none; }
#search-results li { margin: 0; }
#search-results li+li { border-top: 1px solid var(--rule); }
#search-results a { position: relative; display: block; padding: 12px; border-radius: var(--r-s); color: var(--fg); text-decoration: none; overflow-wrap: anywhere; }
#search-results a:hover, #search-results a:focus-visible, #search-results:not(:focus-within) .top-hit a { background: var(--wash); }
#search-results a:focus-visible { outline-offset: -3px; }
#search-results .top-hit .sr-where { padding-right: 56px; }
#search-results .top-hit a::after { content: "Enter" / ""; position: absolute; top: 12px; right: 12px; padding: 0 4px; border: 1px solid var(--ink-line); border-radius: var(--r-s); background: var(--panel); font: 500 .75rem/1.5 var(--mono); }
.sr-where { display: block; font-weight: 700; line-height: 1.4; }
.sr-kind { display: block; margin-bottom: 4px; font: 600 .6875rem/1.5 var(--mono); color: var(--mute); text-transform: uppercase; letter-spacing: .08em; }
.sr-sep { color: var(--mute); font-weight: 400; }
.sr-text { display: block; font-size: var(--s1); color: var(--mute); margin-top: 4px; }
.sr-text mark { background: none; color: var(--fg); font-weight: 650; text-decoration: underline; text-decoration-color: var(--flux); text-underline-offset: .2em; }
@media (max-width: 480px) { dialog.find form { padding-inline: 12px; gap: 8px; } dialog.find input { font-size: 1rem; } dialog.find form svg { display: none; } }`
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

function build(base) {
  dlg = document.createElement('dialog')
  dlg.className = 'find'
  dlg.setAttribute('aria-label', 'Search the Tin docs')
  dlg.innerHTML = `<style>${css}</style><form method="dialog" role="search">
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="m13 13 5 5"/></svg>
      <input type="search" placeholder="Search the manual" aria-label="Search the docs" aria-describedby="search-status" autocomplete="off" spellcheck="false">
      <button class="sr-dismiss" type="button" aria-label="Close search" aria-keyshortcuts="Escape">Close</button>
    </form>
    <div class="sr-head">${document.getElementById('canny-empty')?.innerHTML ?? ''}<p class="m" id="search-status" role="status" aria-live="polite"></p>
      <button type="button" class="sr-more" hidden>Show all</button>
    </div>
    <div class="suggest" hidden>${['guarded', 'match', 'sortBy', 'Bedrock'].map(t => `<button type="button">${t}</button>`).join('')}</div>
    <ul id="search-results" aria-label="Results"></ul>`
  document.body.append(dlg)
  input = dlg.querySelector('input'); list = dlg.querySelector('ul'); status = dlg.querySelector('#search-status')
  dlg.querySelector('.sr-dismiss').onclick = () => dlg.close()
  more = dlg.querySelector('.sr-more')
  more.onclick = () => {
    render(base, true)
    focusAt(0)
  }
  suggest = dlg.querySelector('.suggest')
  suggest.addEventListener('click', (e) => {
    if (!e.target.matches('button')) return
    input.value = e.target.textContent
    input.focus()
    input.select()
    render(base)
  })
  input.addEventListener('input', () => render(base))
  // Enter in the box opens the top result; ↓/↑ move real focus through the result links (Enter follows natively)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); dlg.close() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); focusAt(0) }
    else if (e.key === 'Enter') { e.preventDefault(); const a = list.querySelector('a'); if (a) { dlg.close(); location.href = a.href } }
  })
  list.addEventListener('keydown', (e) => {
    const links = [...list.querySelectorAll('a')], i = links.indexOf(document.activeElement)
    if (e.key === 'ArrowDown') { e.preventDefault(); focusAt(i + 1) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); i <= 0 ? input.focus() : focusAt(i - 1) }
  })
  list.addEventListener('click', (e) => { if (e.target.closest('a')) dlg.close() })
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close() })   // click on the backdrop
}

function focusAt(i) {
  const links = [...list.querySelectorAll('a')]
  if (!links.length) return
  links[Math.min(i, links.length - 1)].focus()
}

function score(terms, page) {
  const out = []
  const title = page.t.toLowerCase()
  for (const s of page.s) {
    const h = s.h.toLowerCase(), x = s.x.toLowerCase()
    let total = 0, ok = true
    for (const t of terms) {
      let v = 0
      if (title.includes(t)) v += title.startsWith(t) || title.includes(' ' + t) ? 10 : 6
      if (h.includes(t)) v += h.startsWith(t) || h.includes(' ' + t) ? 8 : 5
      let i = x.indexOf(t), n = 0
      while (i >= 0 && n < 4) { v += /\w/.test(x[i - 1] ?? ' ') ? 0.5 : 1.5; n++; i = x.indexOf(t, i + t.length) }
      if (!v) { ok = false; break }
      total += v
    }
    if (ok) out.push({ page, s, v: total + (s.h ? 0 : 2) + (page.k === 'Learn' || page.k === 'Reference' ? 1 : 0) })
  }
  return out
}

function snippet(text, terms, match) {
  const low = text.toLowerCase()
  const at = Math.max(0, Math.min(...terms.map((t) => { const i = low.indexOf(t); return i < 0 ? Infinity : i })))
  const start = Number.isFinite(at) ? Math.max(0, at - 50) : 0
  // Split the original text once. A second term like "a" must never highlight the markup around the first.
  const parts = text.slice(start, start + 150).split(match)
  const s = parts.map((t, i) => i % 2 ? `<mark>${esc(t)}</mark>` : esc(t)).join('')
  return (start > 0 ? '…' : '') + s + (text.length > start + 150 ? '…' : '')
}

function render(base, all = false) {
  // A person can start typing while the index is still travelling. open() renders that query on arrival.
  if (!index) return
  const q = input.value.trim()
  suggest.hidden = !!q
  more.hidden = true
  list.scrollTop = 0
  if (!q) { dlg.classList.remove('none'); list.innerHTML = ''; status.textContent = `${index.pages.length} pages. Try a topic or type a word.`; return }
  const terms = [...new Set(q.toLowerCase().split(/\s+/))].sort((a, b) => b.length - a.length)
  const match = new RegExp('(' + terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'i')
  const results = index.pages.flatMap((p) => score(terms, p)).sort((a, b) => b.v - a.v)
  // Start with a mix of pages. Let readers reach every match in score order on request.
  const per = new Map(), shown = []
  for (const r of results) {
    const n = per.get(r.page.u) ?? 0
    if (all || (n < 3 && shown.length < 24)) { per.set(r.page.u, n + 1); shown.push(r) }
  }
  more.hidden = shown.length === results.length
  const count = results.length === 1 ? '1 matching section' : `${results.length} matching sections`
  status.textContent = !shown.length ? `Nothing matches “${q}”. Try fewer words.` : more.hidden ? count : `${shown.length} of ${count}`
  dlg.classList.toggle('none', !shown.length)
  list.innerHTML = shown.map((r, i) => `<li${i === 0 ? ' class="top-hit"' : ''}><a href="${base}/${r.page.u}${r.s.a ? '#' + r.s.a : ''}">
      <span class="sr-where"><span class="sr-kind">${esc(r.page.k)}</span>${esc(r.page.t)}${r.s.h ? ` <span class="sr-sep">›</span> ${esc(r.s.h)}` : ''}</span>
      <span class="sr-text">${snippet(r.s.x, terms, match)}</span></a></li>`).join('')
}

export async function open(base, initial = '') {
  if (!dlg) build(base)
  if (!dlg.open) dlg.showModal()
  if (initial) input.value = initial
  input.focus(); input.select()
  if (!index) {
    status.textContent = 'Loading the index…'
    try { index = await (await fetch(`${base}/search.json`)).json() } catch { status.textContent = 'Could not load the search index.'; return }
  }
  render(base)
}

globalThis.tinSearch = { open }
