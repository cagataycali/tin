// The hear, watch, talk and draw scene (site/media.mjs): replays the chosen pane on screen (CSS animations of .go), keeps
// its clock in the run's time and moves on; "With sound" adds what was heard and said. Without it all is still.
const sec = (ms) => (ms >= 1e4 ? (ms / 1e3).toFixed(1) : (ms / 1e3).toFixed(2)) + ' s'
for (const m of document.querySelectorAll('.media')) {
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const radios = [...m.querySelectorAll('input')]
  const btn = (a) => m.querySelector(`[data-act="${a}"]`)
  const [pause, loud] = [btn('pause'), btn('sound')]
  let seen = false, auto = true, frozen = false, sound = false, at = 0, last = 0, raf = 0, rest = 0, cur
  const k = () => radios.findIndex((r) => r.checked)
  const run = () => seen && !frozen && !document.hidden
  const media = (p) => [...p.querySelectorAll('audio,video')]
  const quiet = () => m.querySelectorAll('audio,video').forEach((x) => x.pause())
  const real = (p, s) => {
    let t = s
    for (const c of p.dataset.cuts.split(',').filter(Boolean)) {
      const [a, b] = c.split('-').map(Number), from = a - (t - s)
      if (s <= from) break
      t += Math.min(s - from, 3e3) * ((b - a) / 3e3 - 1)
    }
    return t
  }
  const tick = (now) => {
    if (!cur || !run()) return
    at += now - last
    last = now
    const total = +cur.dataset.total
    cur.querySelector('.clock').textContent = sec(Math.min(+cur.dataset.wall, real(cur, Math.min(at, total))))
    if (sound) for (const a of cur.querySelectorAll('audio')) if (!a.dataset.on && at >= +a.dataset.at) { a.dataset.on = 1; a.currentTime = 0; a.play().catch(() => {}) }
    if (at < total) raf = requestAnimationFrame(tick)
    else if (auto && !sound) rest = setTimeout(() => { if (run()) { radios[(k() + 1) % radios.length].checked = true; start() } }, 2600)
  }
  const sync = () => {
    m.classList.toggle('paused', !run())
    pause.textContent = frozen ? 'Play' : 'Pause'
    loud.setAttribute('aria-pressed', sound)
    cancelAnimationFrame(raf)
    if (!cur) return
    if (!run()) return quiet()
    last = performance.now()
    raf = requestAnimationFrame(tick)
    for (const x of media(cur)) if (x.tagName === 'VIDEO' || (x.dataset.on && !x.ended)) x.play().catch(() => {})
  }
  const start = () => {
    clearTimeout(rest)
    quiet()
    m.querySelectorAll('.go').forEach((p) => p.classList.remove('go'))
    cur = still.matches && !sound ? undefined : m.querySelector(`.mp.p${k()}`)
    if (cur) {
      void cur.offsetWidth
      cur.classList.add('go')
      for (const x of media(cur)) { delete x.dataset.on; x.currentTime = 0 }
      at = 0
    }
    sync()
  }
  m.classList.add('js')
  const calm = () => m.classList.toggle('calm', still.matches)
  calm()
  btn('play').onclick = () => { frozen = false; start() }
  pause.onclick = () => { frozen = !frozen; cur ? sync() : start() }
  loud.onclick = () => { sound = !sound; frozen = false; auto &&= !sound; start() }
  for (const r of radios) r.onchange = () => { auto = frozen = false; start() }
  new IntersectionObserver(([e]) => { const was = seen; seen = e.isIntersecting; seen && !was && !cur ? start() : sync() }, { threshold: 0.25 }).observe(m)
  document.addEventListener('visibilitychange', sync)
  still.onchange = () => { calm(); sound = false; start() }
}
