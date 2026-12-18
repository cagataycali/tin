// The home page's mesh scene (site/mesh.mjs): says which step shows (data-step) and moves on while the scene is on
// screen. Without this file the scene is its still overview. Nothing runs, and its animations are paused, while it is off
// screen, the tab is hidden, or Pause was pressed; with reduced motion it never moves on by itself.
for (const mesh of document.querySelectorAll('.mesh')) {
  const last = Number(mesh.dataset.steps), still = matchMedia('(prefers-reduced-motion: reduce)')
  const play = mesh.querySelector('[data-act="play"]'), words = mesh.querySelector('.steps')
  let seen = false, auto = true, frozen = false, timer = 0
  const show = (k) => {
    mesh.dataset.step = k
    for (const b of mesh.querySelectorAll('[data-go]')) b.setAttribute('aria-current', Number(b.dataset.go) === k ? 'step' : 'false')
  }
  const run = () => {
    clearTimeout(timer)
    const moving = seen && auto && !still.matches && !document.hidden
    mesh.classList.toggle('paused', !seen || frozen || document.hidden)
    mesh.classList.toggle('calm', still.matches)
    play.textContent = auto ? 'Pause' : 'Play'
    words.setAttribute('aria-live', moving ? 'off' : 'polite')
    if (moving && Number(mesh.dataset.step) === 0) show(1)
    if (moving) timer = setTimeout(() => { show((Number(mesh.dataset.step) % last) + 1); run() }, 5200)
  }
  mesh.addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (!b) return
    const at = Number(mesh.dataset.step)
    if (b === play) {
      auto = !auto
      frozen = !auto
    } else {
      auto = frozen = false
      show(b.dataset.go ? Number(b.dataset.go) : b.dataset.act === 'next' ? (at % last) + 1 : at > 1 ? at - 1 : last)
    }
    run()
  })
  new IntersectionObserver(([entry]) => { seen = entry.isIntersecting; run() }, { threshold: 0.3 }).observe(mesh.querySelector('.stage'))
  document.addEventListener('visibilitychange', run)
  still.addEventListener('change', run)
  mesh.classList.add('js')
  run()
}
