// Canny, Tin's mascot, as inline SVG pictures (the Wind-up design language, docs/DESIGN-LANGUAGE.md). Canny is the
// mark's can grown up: a tomato can with tin rims, the mark's ink lid tipped on top, two ink eyes, a brass wind-up key on its back
// and rivets on its bottom rim. Canny is a character in pictures, never a narrator.
//   canny('wait', { size: 96, title: 'Canny holds up a y/N? sign' })   → '<svg …>'
// Every colour is a page variable with the light value as its fallback (fill="var(--heat, #c7462b)"), so a picture is
// right in light and dark and still draws where the variables are missing (a picture lifted out of the page most likely
// lands on a light ground, so the fallbacks are the light values: site/brand.mjs COLORS.light, tests/brand.test.ts). Flat fills, ink outlines, no gradients, no blur, no web font: the sign's "y/N?" is drawn strokes.
// The outline is 2 px at 96 px and grows gently with the size (thinner in units when small, so 48 px stays clean).
// With a title the picture is role="img" with that name; without one it is aria-hidden (the words beside it say it).
// No <style> (the pages' CSP allows none inline), no ids (two pictures on a page never collide). Imports nothing.

const v = (name, hex) => `var(--${name}, ${hex})`
const INK = v('fg', '#2a2834'), HEAT = v('heat', '#c7462b'), TIN = v('tin', '#cfcfd4'), SUN = v('sun', '#e5b955')
const MINT = v('mint', '#9fcbab'), SKY = v('sky', '#9dbad4'), BUBBLE = v('bubble', '#e0adb5'), PANEL = v('panel', '#f8f4ec')

// One can, drawn around its own top centre (0, 0): body 36 wide and 42 tall, tin rims, a tomato label whose edges curve
// like a cylinder's, eyes on the label, two rivets on the bottom rim, the brass key on its back (seen at the side).
// o: { label, eyes: 'open'|'happy'|'shut'|'ouch'|'side'|false, mouth: 'smile'|'grin'|'o'|'wave'|'flat'|false,
//      lid: [dx, dy, deg] | false, key: 1 (right) | -1 (left) | 0, feet, open (no lid: the empty inside shows) }
function can(w, o = {}) {
  const { label = HEAT, eyes = 'open', mouth = 'smile', lid = [1, -6, -9], key = 1, feet = true, open = false } = o
  let s = ''
  if (key) s += `<g transform="scale(${key} 1)"><path fill="${TIN}" d="M17 18h9v4h-9z"/><g fill="${SUN}"><circle cx="30.5" cy="13.5" r="5.5"/><circle cx="30.5" cy="26.5" r="5.5"/><rect x="27" y="16" width="7" height="8" rx="2"/></g></g>`
  if (feet) s += `<path fill="${INK}" d="M-13 38h8v8h-8zM5 38h8v8h-8z"/>`
  s += open
    ? `<path fill="${TIN}" d="M-18 0v34a8 8 0 0 0 8 8h20a8 8 0 0 0 8-8V0z"/><path fill="${label}" d="M-18 8q18 5 36 0v26q-18 5-36 0z"/><ellipse fill="${TIN}" cx="0" cy="0" rx="18" ry="5"/><path d="M-14 1.5q14 6 28 0"/>`
    : `<rect fill="${TIN}" x="-18" y="0" width="36" height="42" rx="8"/><path fill="${label}" d="M-18 8q18 5 36 0v26q-18 5-36 0z"/>`
  s += `<g fill="${TIN}" stroke-width="${w(.7)}"><circle cx="-10" cy="39" r="1.8"/><circle cx="10" cy="39" r="1.8"/></g>`
  if (eyes) s += EYES[eyes](w)
  if (mouth) s += MOUTHS[mouth](w)
  if (lid) s += bar(...lid)
  return s
}
const EYES = {
  open: () => `<g fill="${INK}" stroke="none"><ellipse cx="-7.5" cy="19.5" rx="4" ry="5.2"/><ellipse cx="7.5" cy="19.5" rx="4" ry="5.2"/></g>`,
  side: () => `<g fill="${INK}" stroke="none"><ellipse cx="-10" cy="21" rx="3.6" ry="4.8"/><ellipse cx="3.5" cy="21" rx="3.6" ry="4.8"/></g>`,
  happy: (w) => `<path stroke-width="${w(1.6)}" d="M-11 21q3.5-6 7 0M4 21q3.5-6 7 0"/>`,
  shut: (w) => `<path stroke-width="${w(1.6)}" d="M-11 19q3.5 4 7 0M4 19q3.5 4 7 0"/>`,
  ouch: (w) => `<path stroke-width="${w(1.6)}" d="M-11 15.5l6 4-6 4M11 15.5l-6 4 6 4"/>`,
}
const MOUTHS = {
  smile: () => `<path d="M-3 28.5q3 3 6 0"/>`,
  grin: () => `<path fill="${INK}" d="M-5 27.5h10a5 5 0 0 1-10 0z"/>`,
  o: () => `<ellipse fill="${INK}" stroke="none" cx="0" cy="29.5" rx="2.2" ry="2.6"/>`,
  wave: () => `<path d="M-5 29.5q1.25-2 2.5 0t2.5 0 2.5 0 2.5 0"/>`,
  flat: () => `<path d="M-3 29.5h6"/>`,
}
const at = (x, y, body, deg = 0) => `<g transform="translate(${x} ${y})${deg ? ` rotate(${deg})` : ''}">${body}</g>`
const star = (x, y, r = 6) => {
  const p = []
  for (let i = 0; i < 10; i++) { const a = Math.PI / 5 * i - Math.PI / 2, d = i % 2 ? r * .45 : r; p.push(`${Math.round((x + d * Math.cos(a)) * 10) / 10} ${Math.round((y + d * Math.sin(a)) * 10) / 10}`) }
  return `<path fill="${SUN}" d="M${p.join('L')}z"/>`
}
// the lid: the mark's ink bar, centred on (x, y), turned deg
const bar = (x, y, deg, len = 44) => `<rect fill="${INK}" transform="translate(${x} ${y}) rotate(${deg})" x="${-len / 2}" y="-4" width="${len}" height="8" rx="4"/>`

// each pose: [width of the viewBox, the drawing]; every pose is 96 units tall
const DRAW = {
  // an approval waits: Canny holds up a sign that asks y/N? (the letters are strokes, not a font)
  wait: [96, (w) => `<path fill="${PANEL}" d="M6 5h42a4 4 0 0 1 4 4v20a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4z"/><path d="M27 33v21"/>` +
    `<path stroke-width="${w(1.5)}" d="M9 16l3.5 7.5M16 16l-6 13.5M19.5 26l5-14M29 26V12l7 14V12M40 15a3.2 3.2 0 1 1 3.6 3.4q-1.6.6-1.6 3.1M42 26v0"/>` +
    at(58, 40, can(w, { mouth: 'o' })) + `<path stroke-width="${w(1.5)}" d="M40 62q-9-1-13-8"/>`],
  // allowed: the key turns, the lid pops
  yes: [96, (w) => at(44, 40, can(w, { eyes: 'happy', mouth: 'grin', lid: [3, -11, -14] })) +
    `<path d="M87 42a10 10 0 0 1 0 14M91 38a16 16 0 0 1 0 22"/><path d="M14 58h-6M16 66h-9M14 74h-6"/>`],
  // refused: Canny bonks into the line, a dent where it hit, two stars
  no: [96, (w) => `<rect fill="${INK}" x="78" y="10" width="7" height="80" rx="3.5"/>` +
    at(44, 44, can(w, { eyes: 'ouch', mouth: 'wave', key: 0, lid: [-3, -8, -20] }) + `<path d="M18 14l-3 3 3 3"/>`, -10) +
    star(72, 18) + star(58, 10, 4.5) + `<path d="M73 36l-4-2M74 46h-5M73 56l-4 2"/>`],
  // robots: Canny wound up as a tin robot, antenna, legs and one arm with a gripper
  robot: [96, (w) => `<path d="M58 22V12"/><circle fill="${SUN}" cx="58" cy="10" r="3.5"/>` +
    `<path stroke-width="${w(5.5)}" d="M42 56L22 46 16 26"/><path stroke="${SUN}" stroke-width="${w(3.5)}" d="M42 56L22 46 16 26"/>` +
    `<path stroke-width="${w(1.5)}" d="M10 22l-2-9M20 20l3-9"/><path fill="${TIN}" d="M10 22h12l-2 6h-8z"/><circle fill="${TIN}" cx="22" cy="46" r="3.5"/>` +
    at(56, 30, can(w, { mouth: 'flat', lid: [0, -5, 0], feet: false }) + `<path fill="${TIN}" d="M-12 42h8v10h-8zM4 42h8v10h-8z"/><path fill="${INK}" d="M-15 52h12v4h-12zM3 52h12v4h-12z"/><circle fill="${TIN}" cx="-18" cy="26" r="3.5"/>`)],
  // the mesh: tin-can telephones, two cans and a taut string between them
  phone: [144, (w) => `<path d="M56 58H88"/>` +
    at(38, 38, can(w, { key: -1 })) + at(106, 38, can(w, { label: MINT, mouth: 'o', lid: [-1, -6, 9] })) +
    `<path d="M68 44q3 3 0 6M73 41q5 6 0 12"/>`],
  // agents: a can that talks
  talk: [96, (w) => `<path fill="${SKY}" d="M52 6h32a8 8 0 0 1 8 8v12a8 8 0 0 1-8 8H66l-8 8 1-8h-7a8 8 0 0 1-8-8V14a8 8 0 0 1 8-8z"/>` +
    `<g fill="${INK}" stroke="none"><circle cx="58" cy="20" r="3"/><circle cx="68" cy="20" r="3"/><circle cx="78" cy="20" r="3"/></g>` +
    at(34, 44, can(w, { mouth: 'o' }))],
  // packages: cans on a pantry shelf
  shelf: [144, (w) => `<path fill="${TIN}" d="M24 82l10 12V82zM120 82l-10 12V82z"/><rect fill="${TIN}" x="6" y="76" width="132" height="7" rx="2"/>` +
    `<rect fill="${BUBBLE}" x="10" y="28" width="28" height="48" rx="6"/><path fill="${PANEL}" d="M10 44h28v14H10z"/>` +
    at(70, 34, can(w, { eyes: 'side', feet: false })) +
    `<rect fill="${BUBBLE}" x="110" y="52" width="28" height="24" rx="6"/><path fill="${PANEL}" d="M110 60h28v8h-28z"/>`],
  // nothing here: an open, empty can, its lid on the ground beside it
  empty: [96, (w) => bar(19, 84, -6, 30) + at(54, 38, can(w, { eyes: 'side', mouth: 'flat', lid: false, open: true }))],
  // A little arm winds Canny up on the edge of the home page's code sample.
  wind: [206, (w) => {
    const arm = 'M172 76 149 20 97 48'
    return `<g transform="scale(.96)" stroke-width="${w(1.1)}">
    <path d="M200 96C211 81 181 76 178 53S171 4 151 5Q132 4 108 31" stroke="${INK}"/>
    <path stroke-width="13" d="${arm}"/><path stroke="${SUN}" stroke-width="9" d="${arm}"/>
    <path d="M116 35l3 5m2-8 3 5m2-8 3 5m35 16 6-2m-4 7 6-2" stroke="${INK}" stroke-width="1.5"/>
    <circle cx="149" cy="20" r="10" fill="${TIN}"/><circle cx="149" cy="20" r="4" fill="${PANEL}"/>
    <path fill="${TIN}" d="M144 98v-4q0-5 6-5h4l6-18h24l6 18h4q6 0 6 5v4z"/>
    <path d="M152 89h40m-33 5h1m5 0h1m5 0h1"/><circle cx="172" cy="73" r="12" fill="${SKY}"/>
    <circle cx="172" cy="73" r="6" fill="${PANEL}"/><path d="M169 76l6-6"/>
    <path stroke-width="6" d="M97 48 88 62"/><path d="M97 48 88 62" stroke="${TIN}"/>
    <path d="M89 60 83 49 74 49M88 62 94 72 87 79" stroke-width="3"/><circle cx="89" cy="61" r="5" fill="${TIN}"/>
    <g transform="translate(34 40) scale(1.25)">${can(w, { eyes: 'open', lid: [2, -9, -9] })}</g>
    <path d="M60 15l6-9m3 15 10-7m-6 17 8-1" stroke="${SUN}" stroke-width="3"/>
    </g>`
  }],
  // nothing running: Canny asleep
  sleep: [96, (w) => at(42, 42, can(w, { eyes: 'shut', mouth: 'o', lid: [-1, -5, 6] })) +
    `<path stroke-width="${w(1.4)}" d="M64 30h6l-6 7h6M74 18h8l-8 9h8M84 4h9l-9 11h9"/>`],
}

/** The poses, in the order of the brief. */
export const POSES = Object.freeze(Object.keys(DRAW))

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

/**
 * Canny in one pose, as an inline SVG string. size is the height in px (phone and shelf are 1.5 times as wide).
 * @param {string} pose one of POSES
 * @param {{ size?: number, title?: string }} [o]
 */
export function canny(pose, { size = 96, title } = {}) {
  const d = DRAW[pose]
  if (!d) throw new Error(`canny: no pose "${pose}" (poses: ${POSES.join(', ')})`)
  const [width, draw] = d
  // 2 px at 96 px, growing with the square root of the size: in viewBox units, thicker when small
  const sw = Math.round(2 * Math.sqrt(96 / size) * 100) / 100
  const k = (m) => Math.round(sw * m * 100) / 100
  const name = title ? `role="img" aria-label="${esc(title)}"` : 'aria-hidden="true" focusable="false"'
  return `<svg xmlns="http://www.w3.org/2000/svg" class="canny canny-${pose}" viewBox="0 0 ${width} 96" width="${Math.round(size * width / 96)}" height="${size}" ${name}>` +
    (title ? `<title>${esc(title)}</title>` : '') +
    `<g fill="none" stroke="${INK}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${draw(k)}</g></svg>`
}
