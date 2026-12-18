// The theme of every Tin surface: dark by default, light by choice (docs/DESIGN-LANGUAGE.md). docs/public/m.css draws
// dark on :root and light under :root[data-theme="light"]; a visitor's system setting does not decide. THEME_JS is the
// one script that applies a choice: each surface serves it as a file of its own origin, because the pages' policies
// allow no inline script (tin.ad: site/build.mjs writes theme.<hash>.js; the docs: docs/src/pages/theme.js.ts; the Worker:
// /pkg/theme.js on tin.ad for /pkg and the fallback landing, /console/theme.js on api.tin.ad for the console and the
// sign-in pages). Each page loads it in <head>, after the color-scheme and theme-color metas and without defer, so a
// light chooser never sees a dark first paint. It sets data-theme on <html> ("dark" or "light": the attribute is also
// what shows the footer's switch, site/chrome.mjs, which stays hidden without JavaScript), keeps the two metas in step,
// switches on a click of the switch and remembers it in localStorage under THEME_KEY (per origin: tin.ad and its docs
// share one choice, api.tin.ad keeps its own), and follows a change made in another tab or in the frame around it.
// Imports only the palette, so every host can use it.
import { COLORS } from './brand.mjs'

export const THEME_KEY = 'tin-theme'

export const THEME_JS = `// dark unless this browser chose light (docs/DESIGN-LANGUAGE.md); the footer's switch changes it
(() => {
  const d = document.documentElement, k = '${THEME_KEY}'
  const get = () => { try { return localStorage.getItem(k) === 'light' ? 'light' : 'dark' } catch { return 'dark' } }
  const set = (t) => {
    d.dataset.theme = t
    const c = document.querySelector('meta[name=color-scheme]'), m = document.querySelector('meta[name=theme-color]')
    if (c) c.content = t
    if (m) m.content = t === 'light' ? '${COLORS.light.ground}' : '${COLORS.dark.ground}'
  }
  set(get())
  addEventListener('storage', (e) => { if (e.key === k) set(get()) })
  addEventListener('click', (e) => {
    if (!e.target.closest?.('.theme')) return
    const t = d.dataset.theme === 'light' ? 'dark' : 'light'
    set(t)
    try { localStorage.setItem(k, t) } catch {}
  })
})()
`

/** The head tags every page carries before its title: the dark ground for the browser's own chrome, then the script. */
export const themeHead = (src) => `<meta name="color-scheme" content="dark"><meta name="theme-color" content="${COLORS.dark.ground}"><script src="${src}"></script>`

/** For browser checks: a context that has chosen `theme`, with the system set to the other one, so a page that still
 *  followed the system would fail. Playwright: themed(browser, { viewport }, 'light'). */
export async function themed(browser, options, theme) {
  const ctx = await browser.newContext({ ...options, colorScheme: theme === 'light' ? 'dark' : 'light' })
  await ctx.addInitScript(([k, t]) => { try { localStorage.setItem(k, t) } catch {} }, [THEME_KEY, theme])
  return ctx
}
