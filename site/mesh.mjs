// The home page's mesh section, for someone who has never heard "mesh": a workshop (your laptop, a sensor, a simulated
// robot arm, a stranger) in four steps, drawn at build time (HTML, SVG, CSS) in a wide and a phone drawing. Plain words
// above, the Tin under "How it looks in Tin". site/mesh.js only says which step shows; without it, or with reduced motion,
// the scene is still and complete. Truth, from std/mesh.tin, src/mesh-zenoh.ts and docs/design/mesh.md: programs find
// each other on the same local network with no router or server (Zenoh peers, multicast); each is set up once with an
// identity from your authority; a program answers asks only after serve(); an ask without your identity is refused before
// the program sees it; messages are signed, not secret; the arm is simulated and picks among moves it wrote. Every answer
// shown is what site/snippets/mesh-*.tin said on the real mesh code (site/data/mesh-scene.json, from site/mesh-run.mjs;
// tests/site.test.ts holds both). The separate Bluetooth inbox runs in the test with an offline host.
// No script, style attribute or outside file.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const STEPS = [
  { name: 'They find each other', say: 'Programs on your network spot each other. No server in the middle.' },
  { name: 'Ask, get an answer', say: 'Your laptop asks the sensor how warm it is.' },
  { name: 'Ask a machine to act', say: 'The arm does only the moves its own program allows.' },
  { name: 'A stranger asks', say: 'This arm answers only programs you invited.' },
]
/** The overview (step 0): the still frame. */
export const OVERVIEW = { name: 'Ask a sensor. Tell a robot.', say: 'No server to run or pay for. A stranger’s request is refused.' }
const ALL = [0, 1, 2, 3, 4]

/** Places in each drawing's own units: the middle of each device and of each message at its two ends. A question rests
 *  above its answer. `above` names the devices whose name sits over them. */
const LAYOUT = {
  w: {
    size: [900, 480], r: 58, hw: 72, above: ['sensor'],
    laptop: [140, 220], sensor: [740, 124], arm: [740, 330], stranger: [300, 390],
    // read left to right and down, the question comes before its answer
    ask: [[262, 190], [430, 130]], answer: [[660, 150], [500, 206]],
    wave: [[262, 230], [570, 262]], waved: [[590, 320], [320, 300]],
    bad: [[420, 402], [540, 386]], cross: [610, 348], no: [560, 440],
  },
  n: {
    size: [360, 540], r: 46, hw: 68, above: ['laptop'],
    laptop: [180, 86], sensor: [72, 270], arm: [288, 270], stranger: [112, 440],
    ask: [[176, 120], [96, 162]], answer: [[84, 214], [130, 204]],
    wave: [[196, 120], [276, 162]], waved: [[286, 232], [246, 204]],
    bad: [[150, 424], [232, 404]], cross: [186, 369], no: [262, 450],
  },
}

const cls = (steps) => steps.map((k) => `s${k}`).join(' ')
const text = (x, y, s, c = '') => `<text x="${x}" y="${y}"${c ? ` class="${c}"` : ''}>${esc(s)}</text>`
// the pictures, drawn around 0,0
const ICON = {
  laptop: '<rect class="i" x="-28" y="-24" width="56" height="36" rx="4"/><path class="i" d="M-38 22 H38"/>',
  sensor: '<path class="i" d="M-7 -24 a7 7 0 0 1 14 0 V4 a14 14 0 1 1 -14 0 Z"/><circle class="hot" cx="0" cy="16" r="7"/><path class="i" d="M0 12 V-10 M16 -18 h8 M16 -6 h8"/>',
  arm: '<path class="i" d="M-30 28 h36 M-14 28 L-8 -2"/><g transform="translate(-8 -2)"><g class="forearm"><path class="i" d="M0 0 L26 -14 M26 -14 l12 -8 M26 -14 l14 3"/><circle class="hot" cx="26" cy="-14" r="4"/></g><circle class="hot" r="5"/></g>',
  stranger: '<circle class="i" cx="0" cy="-12" r="12"/><path class="i" d="M-24 26 a24 20 0 0 1 48 0"/>',
}
// a rounded box as a path (the hard shadows), and the top of one: the printed band along a device's top edge
const box = (x, y, w, h, r) => `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}z`
const band = (x, y, w, h, r) => `M${x} ${y + h}v${r - h}a${r} ${r} 0 0 1 ${r} ${-r}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - r}z`
// a device is a small pressed plate: an ink outline, a hard shadow, a band printed along its top (the stranger's is
// dashed and has no shadow: it is not one of yours)
const device = (L, key, name, steps, sub = '', tone = '') => {
  const [x, y] = L[key], x0 = x - L.hw, y0 = y - L.r, w = 2 * L.hw, h = 2 * L.r
  // a name sits where no line crosses it: above the circle for the ones listed in the layout
  const over = L.above.includes(key)
  const ny = over ? y - L.r - (sub ? 31 : 12) : y + L.r + 24, subY = over ? y - L.r - 11 : y + L.r + 43
  return `<g class="v ${cls(steps)} dev ${key} ${tone}"><rect class="halo" x="${x0 - 7}" y="${y0 - 7}" width="${w + 14}" height="${h + 14}" rx="16"/><path class="sh" d="${box(x0 + 5, y0 + 5, w, h, 10)}"/><rect class="b" x="${x0}" y="${y0}" width="${w}" height="${h}" rx="10"/><path class="band" d="${band(x0 + 1.5, y0 + 1.5, w - 3, 13, 8.5)}"/><path class="seam" d="M${x0} ${y0 + 15}h${w}"/><g transform="translate(${x} ${y})">${ICON[key]}</g>${text(x, ny, name, 'name')}${sub ? text(x, subY, sub, 'm') : ''}</g>`
}
/** A message: a speech pill drawn around 0,0, moved by the stylesheet. */
const message = (name, steps, words, tone = '') => {
  const w = words.length * 9.4 + 28
  return `<g class="v msg to-${name} ${cls(steps)} ${tone}"><path class="sh" d="${box(3 - w / 2, -16, w, 38, 19)}"/><rect x="${-w / 2}" y="-19" width="${w}" height="38" rx="19"/><text x="0" y="6">${esc(words)}</text></g>`
}

function drawing(id, L, said) {
  const [W, H] = L.size, [cx, cy] = L.cross, [nx, ny] = L.no
  const line = (a, b, steps, tone = '') => `<path class="v ln ${cls(steps)} ${tone}" d="M${L[a].join(' ')} L${L[b].join(' ')}"/>`
  return `<svg class="mesh-${id}" viewBox="0 0 ${W} ${H}" aria-hidden="true" focusable="false">
${line('laptop', 'sensor', [0, 1, 2], 'direct')}${line('laptop', 'arm', [0, 1, 3], 'direct')}${line('sensor', 'arm', [0, 1], 'direct')}${line('stranger', 'arm', [0, 4], 'no')}
${device(L, 'laptop', 'Your laptop', ALL)}
${device(L, 'sensor', 'Sensor', ALL, '(simulated)')}
${device(L, 'arm', 'Robot arm', ALL, '(simulated)')}
${device(L, 'stranger', 'Stranger', [0, 4], '', 'no')}
${message('ask', [0, 2], 'How warm is it?')}
${message('answer', [0, 2], said.laptop[2], 'reply')}
${message('wave', [0, 3], 'Wave.')}
${message('waved', [3], said.laptop[3], 'reply')}
${message('bad', [4], 'Wave.', 'no')}
<g class="v s0 s4 late cross"><circle cx="${cx}" cy="${cy}" r="17"/><path d="M${cx - 7} ${cy - 7} l14 14 M${cx + 7} ${cy - 7} l-14 14"/></g>
<g class="v s0 s4 late">${text(nx, ny, 'Not invited', 'warm')}</g>
</svg>`
}

/** The setup and the three runs, as typed in the folder that holds the programs. */
export const COMMANDS = `tin mesh ca
tin mesh cert laptop --out id/laptop
tin mesh cert sensor --out id/sensor
tin mesh cert arm --out id/arm
# each in its own terminal
TIN_MESH_IDENTITY=id/sensor tin run sensor.tin
TIN_MESH_IDENTITY=id/arm tin run arm.tin
# then
TIN_MESH_IDENTITY=id/laptop tin run laptop.tin`

/** The section's inside: the two drawings, the controls, each step's words, and the Tin behind it all. */
export function meshHtml(said, code, source) {
  const panel = (s, k) => `<div class="step p${k}"><h3>${k ? `<span class="num">${k}</span> ` : ''}${esc(s.name)}</h3><p>${esc(s.say)}</p></div>`
  const file = (name) => `<figure><figcaption>${name}.tin</figcaption><pre class="code wrapped" aria-label="${name}.tin"><code>${code(source('mesh-' + name).trimEnd())}</code></pre></figure>`
  const out = (label, lines) => `<figure><figcaption>${label}</figcaption><pre class="out wrapped" aria-label="${label}"><code>${esc(lines.join('\n'))}</code></pre></figure>`
  return `<div class="mesh" data-step="0" data-steps="${STEPS.length}">
<div class="stage" role="img" aria-label="A workshop: your laptop, a sensor and a simulated robot arm talk to each other directly, with no server between them. The laptop asks the sensor how warm it is and asks the arm to wave. A stranger who asks the arm to wave is not invited and is turned away.">${drawing('w', LAYOUT.w, said)}${drawing('n', LAYOUT.n, said)}</div>
<p class="fine under">Requests and answers are signed, not secret: others on the network can read them.</p>
<div class="steps">${[OVERVIEW, ...STEPS].map(panel).join('')}</div>
<div class="ctl" role="group" aria-label="Mesh story"><button type="button" data-act="prev" aria-label="Previous step">‹</button><button type="button" data-act="play">Pause</button><button type="button" data-act="next" aria-label="Next step">›</button><span class="dots">${STEPS.map((s, i) => `<button type="button" data-go="${i + 1}" aria-label="Step ${i + 1}: ${esc(s.name)}" aria-current="false">${i + 1}</button>`).join('')}</span></div>
<div class="mesh-examples">
<details class="tin"><summary>How it looks in Tin</summary>
<div class="files"><figure><figcaption>Invite each program once, then run</figcaption><pre class="code wrapped" aria-label="commands"><code>${esc(COMMANDS)}</code></pre></figure>${out('laptop.tin prints', said.laptop)}${file('sensor')}${file('arm')}${file('laptop')}${out('A stranger who asks gets', said.stranger)}</div>
</details>
<details class="tin"><summary>Bluetooth inbox on macOS</summary>
<div class="files">
<div><h3>Is the lab open?</h3>
<p>A nearby agent can ask a question or leave a note. This program answers questions and prints notes. It stops after a minute of silence.</p>
<p>Build it with Bluetooth enabled and choose which devices may write to the inbox. The same program can still use Zenoh on your network.</p>
<p><a href="/docs/ref/mesh/#inbox">Build and try the inbox</a></p>
<p>Open Programs in Mesh to watch a Tin agent answer over Bluetooth, even through relays.
<a href="/docs/ref/mesh/#programs">Run the streaming example</a></p></div>
${file('inbox')}
</div>
</details>
</div>
</div>`
}

/** The rules that depend on the places above: which step shows what, and how each message travels. */
export function meshCss() {
  const rules = ALL.map((k) => `.mesh[data-step="${k}"] .v.s${k}{opacity:1;visibility:visible}.mesh[data-step="${k}"] .step.p${k}{visibility:visible}`)
  const moves = []
  // [step, seconds before it leaves]
  const travel = { ask: [2, 0.4], answer: [2, 2.4], wave: [3, 0.4], waved: [3, 2.6], bad: [4, 0.6] }
  for (const [id, L] of Object.entries(LAYOUT)) {
    for (const [name, [step, wait]] of Object.entries(travel)) {
      const [a, b] = L[name]
      const at = ([x, y]) => `translate(${x}px,${y}px)`
      // the still frame has the message where it ends up
      rules.push(`.mesh-${id} .to-${name}{transform:${at(b)}}`)
      moves.push(`@keyframes ${id}-${name}{0%{transform:${at(a)};opacity:0}12%{opacity:1}100%{transform:${at(b)};opacity:1}}.mesh[data-step="${step}"] .mesh-${id} .to-${name}{animation:${id}-${name} 1.6s cubic-bezier(.45,0,.2,1) ${wait}s both}`)
    }
  }
  return `/* the mesh story (site/mesh.mjs) */\n${rules.join('\n')}\n@media (prefers-reduced-motion: no-preference){\n${moves.join('\n')}
.mesh .v{transition:opacity .5s,visibility .5s}
.mesh[data-step="1"] .ln.direct{stroke-dasharray:900;animation:mesh-draw 1.6s ease-out .7s both}
.mesh[data-step="1"] .halo,.mesh[data-step="1"] .dev:not(.no) .halo{animation:mesh-found 1.8s ease-out 2}
.mesh[data-step="3"] .forearm{animation:mesh-wave .5s ease-in-out 2.1s 4 alternate}
.mesh[data-step="4"] .late{animation:mesh-in .4s ease-out 2.2s both}
}
@keyframes mesh-draw{from{stroke-dashoffset:900}to{stroke-dashoffset:0}}
@keyframes mesh-found{0%{opacity:.9;stroke-width:3}100%{opacity:0;stroke-width:22}}
@keyframes mesh-wave{from{transform:rotate(-8deg)}to{transform:rotate(-52deg)}}
@keyframes mesh-in{from{opacity:0}to{opacity:1}}
`
}
