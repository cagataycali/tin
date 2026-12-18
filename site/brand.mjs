// The Tin mark, one source for tin.ad (site/build.mjs), the docs and /pkg, /console (site/chrome.mjs), the favicon and
// app icon, the logo files in assets/logo/ (both written by site/og.mjs), the share images (site/og.mjs) and the README
// art (scripts/readme-assets.mjs). Imports nothing, so every host can use it. Its character is Canny (site/canny.mjs).
// The mark (the Wind-up design language, docs/DESIGN-LANGUAGE.md) is still a T in two pieces, the lid over the can,
// and now a character: the ink lid is lifted and tipped 10 degrees, as if the can just popped it, and the tomato can
// (the call that waits for a yes) has two ink eyes. Three paths on a 32 × 32 grid, made to read at 16 px:
//   MARK_INK     the lid, a rounded bar 28 × 7.5 rotated -10° about (16.4, 6.3)
//   MARK_ACCENT  the can, 16 × 18.5 with 5.5 corners, at (8, 13)
//   MARK_EYES    two ellipses 4.1 × 5.7, 2.5 apart, on the can
// In colour the lid and the eyes take the ink (currentColor) and the can --heat; drawn over a solid can, so the eyes
// are ink on both grounds (charcoal by day, cream at night). In one colour all three go in one path with
// fill-rule="evenodd", which cuts the eyes out of the can. Never recolour the mark or tilt the lock-up as a whole.
export const MARK_INK = 'M5.65 4.39L25.84.83A3.75 3.75 0 0 1 27.15 8.21L6.96 11.77A3.75 3.75 0 0 1 5.65 4.39Z'
export const MARK_ACCENT = 'M13.5 13H18.5A5.5 5.5 0 0 1 24 18.5V26A5.5 5.5 0 0 1 18.5 31.5H13.5A5.5 5.5 0 0 1 8 26V18.5A5.5 5.5 0 0 1 13.5 13Z'
export const MARK_EYES = 'M10.65 21.2a2.05 2.85 0 1 0 4.1 0a2.05 2.85 0 1 0-4.1 0ZM17.25 21.2a2.05 2.85 0 1 0 4.1 0a2.05 2.85 0 1 0-4.1 0Z'
/** The wordmark "tin" as outlines: Recursive (SIL OFL 1.1) at CASL 1, wght 900, MONO 0, tracking -0.02em; 32 units to
 *  the em, baseline at y 0, x-height 17.5, WORD_WIDTH wide. For files that cannot load the web font (assets/logo/). */
export const WORD = 'm.47-17.49h12.3q1.34 0 1.84.77 .49.77.49 2.86 0 .4-.02.85-.02.46-.07.87-.04.42-.13.73h-8.8q-1.65 0-2.74-.25-1.09-.24-1.73-.84-.64-.6-.91-1.64-.26-1.05-.26-2.66 0-.14 0-.26 .01-.11.01-.23 .01-.11.02-.2zm14.38 10.93q.13.58.17 1.02 .04.44.04.94 0 1.42-.27 2.45-.27 1.03-.71 1.51-.22.25-.55.43-.32.19-.79.32-.47.12-1.11.18-.63.05-1.52.05-1.28 0-2.47-.44-1.19-.44-2.13-1.31-.93-.87-1.49-2.11-.55-1.24-.55-2.81 0-1.57 0-3.14 0-1.57 0-3.14 0-1.57 0-3.14 0-1.58 0-3.15 0-.88-.03-1.77-.03-.9-.11-1.77 .62-.14 1.28-.2 .67-.06 1.32-.06 1.58 0 2.43.27 .86.26 1.18.88 .33.61.33 1.71 0 1.6 0 3.19 0 1.58 0 3.17 0 1.58 0 3.17 0 1.58 0 3.18 0 .37.03.7 .03.33.07.62 .19.04.34.05 .15.02.37.02 .8 0 1.45-.08 .66-.09 1.28-.27 .62-.17 1.25-.47zm3.57 2.81q0-.66 0-1.39 0-.73 0-1.51 0-.77 0-1.56 0-.79 0-1.56 0-.78 0-1.49h-.19q-.05.07-.11.13-.06.07-.15.1-.08.02-.17.04-.08.02-.2.02-.6 0-1.04-1.05-.44-1.06-.44-2.85 0-.9.09-1.54 .09-.64.24-1.21 .23-.04.48-.08 .25-.04.51-.06 .26-.02.51-.04 .25-.02.51-.03 .25 0 .45 0 2.32 0 3.6.33 1.28.34 1.77.96 .5.62.5 1.44 0 1.14 0 2.38 0 1.24 0 2.52 0 1.28 0 2.54 0 1.26 0 2.44 0 1.02.04 1.91 .03.89.17 1.7 .13.81.36 1.61-.73.14-1.36.21-.62.07-1.45.07-2.24 0-3.18-.96-.94-.96-.94-3.07zm-1.26-20.96q.4-.09.86-.16 .45-.08.91-.14 .46-.06.93-.08 .47-.02.89-.02 1.88 0 3.14.53 1.25.53 1.25 1.92v2.44q-.39.12-.84.23-.44.11-.88.19-.44.08-.89.11-.44.03-.84.03-1.92 0-3.23-.62-1.3-.62-1.3-2zm27.04 24.71q-.73.14-1.4.21-.67.07-1.5.07-1.49 0-2.49-.43-1.01-.44-1.51-1.36-.51-.92-.51-2.38 0-.74.15-1.9 .15-1.16.43-2.6 .27-1.44.62-3.03-.16-.12-.42-.18-.27-.06-.55-.06-.5 0-1.02.21-.52.21-1.02.7-.49.5-.92 1.34-.42.83-.76 2.09l-.28-5.85h.84q.53-1.42 1.43-2.48 .9-1.06 2.03-1.67 1.13-.6 2.3-.6 .74 0 1.45.55 .71.56 1.29 1.48 .57.91.91 2.01 .35 1.09.35 2.19 0 1.16 0 2.33 0 1.17 0 2.34 0 1.16 0 2.34 0 1.4.13 2.51 .13 1.1.45 2.17zm-10.54 0q-.37.05-.74.11-.38.05-.76.06-.38.01-.78.01-1.14 0-1.91-.17-.78-.18-1.24-.56-.45-.38-.66-.96-.2-.58-.2-1.41 0-1.3 0-2.6 0-1.31 0-2.62 0-1.31 0-2.64 0-1.33 0-2.67 0-1.18-.14-2.22-.15-1.03-.46-1.82 .47-.11.92-.16 .44-.06.88-.09 .44-.03.88-.03 1.39 0 2.32.44 .93.45 1.41 1.42 .48.96.48 2.51 0 2.25 0 4.52 0 2.28 0 4.51 0 2.24 0 4.37z'
export const WORD_WIDTH = 45.12

/** The palette the pictures need, mirroring docs/public/m.css (Aged tin; tests/brand.test.ts holds them equal): accent is
 *  --heat, ground --bg, ink --fg, line --ink-line (outlines and hard shadows), warm --acc (tomato as text). Dark is the
 *  pages' default; light is the reader's choice. */
export const COLORS = {
  light: { ink: '#2a2834', accent: '#c7462b', ground: '#efe8da', mute: '#5a5664', panel: '#f8f4ec', sun: '#e5b955', mint: '#9fcbab', sky: '#9dbad4', bubble: '#e0adb5', tin: '#cfcfd4', line: '#2a2834', warm: '#9b3119' },
  dark: { ink: '#e8e1d2', accent: '#e2654b', ground: '#1c1a21', mute: '#b2abb9', panel: '#24222a', sun: '#d8b052', mint: '#80b896', sky: '#82a6c7', bubble: '#cc929e', tin: '#3a3842', line: '#9a94a3', warm: '#f0a28c' },
}
const L = COLORS.light, D = COLORS.dark

/** The mark as inline SVG: the lid and the eyes take the text colour, the can takes --heat. */
export const mark = (size, cls = 'mark') =>
  `<svg class="${cls}" viewBox="0 0 32 32" width="${size}" height="${size}" aria-hidden="true" focusable="false"><path fill="var(--heat, ${L.accent})" d="${MARK_ACCENT}"/><path fill="currentColor" d="${MARK_INK}${MARK_EYES}"/></svg>`

/** The lock-up of the top line: the mark at 24 px, 8 px (the CSS gap), then the lowercase word. The link is named
 *  "Tin home" (it starts with the visible word, so speech input that says "tin" still finds it). */
export const logo = (href) => `<a class="logo" href="${href}" aria-label="Tin home">${mark(24)}<span>tin</span></a>`

// the mark at scale k, centred on (16, 16) in a 32 grid (its own box is 27.7 × 30.8 about (16.6, 16.1))
const placed = (k, body) => `<g transform="translate(16 16) scale(${k}) translate(-16.6 -16.1)">${body}</g>`
const colour = (ink, heat) => `<path fill="${heat}" d="${MARK_ACCENT}"/><path fill="${ink}" d="${MARK_INK}${MARK_EYES}"/>`

/** The tab icon: the mark on a sun tile with a 2-unit ink outline (1 px at 16 px). Same tile in both schemes; only the
 *  sun follows the scheme. The mark on it keeps the light colours, because the tile is light in both. */
export const favicon = () =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>.s{fill:${L.sun}}@media (prefers-color-scheme:dark){.s{fill:${D.sun}}}</style><rect class="s" x="1" y="1" width="30" height="30" rx="7" stroke="${L.ink}" stroke-width="2"/>${placed(0.86, colour(L.ink, L.accent))}</svg>\n`

/** The app icon (apple-touch-icon.png): the same mark on a full-bleed sun square; the phone rounds the corners itself. */
export const appIcon = () =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${L.sun}"/>${placed(0.66, colour(L.ink, L.accent))}</svg>\n`

// The lock-up as a file, measured from the top line as Chromium draws it (mark 24 px, gap 8 px, the word at 21 px in
// Recursive 900, centred): in the mark's units the word is 28 to the em, starts 10.67 past the mark's box and sits on a
// baseline at y 26. One lock-up: the file and the page match.
const WK = 28 / 32, WX = 32 + 8 * 32 / 24, WY = 26
const lockup = (ink, heat) => {
  const w = Math.ceil(WX + WORD_WIDTH * WK)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} 32" width="${w * 4}" height="128">${colour(ink, heat)}<path fill="${ink}" transform="translate(${Math.round(WX * 100) / 100} ${WY}) scale(${WK})" d="${WORD}"/></svg>\n`
}

/** The files of assets/logo/ (written by site/og.mjs, held to this by tests/brand.test.ts). */
export const logoFiles = () => ({
  // colour, following the reader's scheme
  'mark.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>.i{fill:${L.ink}}.a{fill:${L.accent}}@media (prefers-color-scheme:dark){.i{fill:${D.ink}}.a{fill:${D.accent}}}</style><path class="a" d="${MARK_ACCENT}"/><path class="i" d="${MARK_INK}${MARK_EYES}"/></svg>\n`,
  // one colour: lid, can and cut-out eyes in ink
  'mark-ink.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="${L.ink}" fill-rule="evenodd" d="${MARK_INK}${MARK_ACCENT}${MARK_EYES}"/></svg>\n`,
  // one colour, knocked out of an ink tile: the lid and the can are holes, the eyes stay ink
  'mark-knockout.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><mask id="k"><rect width="32" height="32" rx="7" fill="#fff"/>${placed(0.86, `<path fill="#000" fill-rule="evenodd" d="${MARK_INK}${MARK_ACCENT}${MARK_EYES}"/>`)}</mask><rect width="32" height="32" rx="7" fill="${L.ink}" mask="url(#k)"/></svg>\n`,
  'lockup-light.svg': lockup(L.ink, L.accent),
  'lockup-dark.svg': lockup(D.ink, D.accent),
  'app-icon.svg': appIcon(),
})
