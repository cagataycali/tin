// ⌘K search. Loaded on first use (from the header button, ⌘K / Ctrl+K or "/"); fetches search.json once.
// Everything runs in the page: no service, works offline once loaded.
let dlg, input, list, status, index, results = []
// the dialog brings its own few rules (pages that never search pay nothing); tokens come from m.css. Wind-up: a plate with
// a hard shadow, results as rows, the best one marked for Enter; nothing found is the empty can (Base.astro's template)
const css = `dialog.find{width:min(40rem,calc(100vw - 32px));max-height:min(36rem,calc(100vh - 96px));margin:10vh auto auto;padding:0;border:var(--edge);border-radius:var(--r);background:var(--panel);color:var(--fg);box-shadow:var(--lift)}
dialog.find::backdrop{background:rgb(0 0 0/40%)}
dialog.find form{margin:0;border-bottom:var(--edge)}
dialog.find form:focus-within{box-shadow:inset 0 -3px 0 var(--flux)}
dialog.find input{width:100%;border:0;background:none;padding:16px 20px;outline:none;font-size:var(--s3);font-weight:700;font-variation-settings:"CASL" 1}
dialog.find input::placeholder{color:var(--mute);font-weight:400;font-variation-settings:"CASL" 0}
dialog.find .sr-head{display:flex;align-items:center;gap:16px;padding:8px 20px}
dialog.find .sr-head .canny{display:none;flex:none}
dialog.find.none .sr-head{padding:20px}
dialog.find.none .sr-head .canny{display:block}
dialog.find .m{margin:0}
#search-results{list-style:none;margin:0;padding:0 8px 8px}
#search-results li{margin:0}
#search-results li+li{border-top:1px solid var(--rule)}
#search-results a{position:relative;display:block;padding:8px 12px;border-radius:var(--r-s);color:var(--fg);text-decoration:none}
#search-results a:hover,#search-results a:focus-visible,#search-results .top-hit a{background:var(--wash)}
#search-results a:focus-visible{outline:3px solid var(--flux);outline-offset:-3px}
#search-results .top-hit a{padding-right:56px}
#search-results .top-hit a::after{content:"Enter"/"";position:absolute;top:8px;right:12px;padding:0 4px;border:2px solid var(--ink-line);border-radius:var(--r-s);background:var(--panel);box-shadow:var(--lift-s);font:700 .75rem/1.5 var(--mono)}
.sr-where{display:block;font-weight:700}
.sr-kind{display:inline-block;margin-right:8px;padding:0 4px;border:2px solid var(--rule);border-radius:var(--r-s);font-size:.75rem;font-weight:700;line-height:1.5;color:var(--mute);vertical-align:1px}
.sr-sep{color:var(--mute);font-weight:400}
.sr-text{display:block;font-size:var(--s1);color:var(--mute)}
.sr-text mark{background:none;color:var(--fg);font-weight:700;text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:.15em}`
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

function build(base) {
  dlg = document.createElement('dialog')
  dlg.className = 'find'
  dlg.setAttribute('aria-label', 'Search the Tin docs')
  dlg.innerHTML = `<style>${css}</style><form method="dialog" role="search">
      <input type="search" placeholder="Search  (/ or ⌘K opens this anywhere)" aria-label="Search the docs" aria-describedby="search-status" autocomplete="off" spellcheck="false">
    </form>
    <div class="sr-head">${document.getElementById('canny-empty')?.innerHTML ?? ''}<p class="m" id="search-status" role="status" aria-live="polite"></p></div>
    <ul id="search-results" aria-label="Results"></ul>`
  document.body.append(dlg)
  input = dlg.querySelector('input'); list = dlg.querySelector('ul'); status = dlg.querySelector('#search-status')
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

function score(q, page) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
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

function snippet(text, terms) {
  const low = text.toLowerCase()
  const at = Math.max(0, Math.min(...terms.map((t) => { const i = low.indexOf(t); return i < 0 ? Infinity : i })))
  const start = Number.isFinite(at) ? Math.max(0, at - 50) : 0
  let s = esc(text.slice(start, start + 150)) + (text.length > start + 150 ? '…' : '')
  if (start > 0) s = '…' + s
  for (const t of terms) s = s.replace(new RegExp(`(${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'), '<mark>$1</mark>')
  return s
}

function render(base) {
  const q = input.value.trim()
  if (!q) { dlg.classList.remove('none'); list.innerHTML = ''; status.textContent = `${index.pages.length} pages. Try “guarded”, “match”, “sortBy” or “Bedrock”.`; return }
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
  results = index.pages.flatMap((p) => score(q, p)).sort((a, b) => b.v - a.v)
  // at most 3 sections per page, 24 in all, so one long page cannot fill the list
  const per = new Map(), shown = []
  for (const r of results) { const n = per.get(r.page.u) ?? 0; if (n < 3 && shown.length < 24) { per.set(r.page.u, n + 1); shown.push(r) } }
  status.textContent = shown.length ? `${results.length} matching sections` : `Nothing matches “${q}”. Try fewer words.`
  dlg.classList.toggle('none', !shown.length)
  list.innerHTML = shown.map((r, i) => `<li${i === 0 ? ' class="top-hit"' : ''}><a href="${base}/${r.page.u}${r.s.a ? '#' + r.s.a : ''}">
      <span class="sr-where"><span class="sr-kind">${esc(r.page.k)}</span>${esc(r.page.t)}${r.s.h ? ` <span class="sr-sep">›</span> ${esc(r.s.h)}` : ''}</span>
      <span class="sr-text">${snippet(r.s.x, terms)}</span></a></li>`).join('')
}

export async function open(base, initial = '') {
  if (!dlg) build(base)
  dlg.showModal()
  if (initial) input.value = initial
  input.focus(); input.select()
  if (!index) {
    status.textContent = 'Loading the index…'
    try { index = await (await fetch(`${base}/search.json`)).json() } catch { status.textContent = 'Could not load the search index.'; return }
  }
  render(base)
}

globalThis.tinSearch = { open }
