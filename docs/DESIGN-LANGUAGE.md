# Wind-up: Tin's design language

Tin is a box of tin toys: lithographed tin, flat colours printed on aged metal (a warm charcoal box by default, worn
cream by choice), tabs and rivets, a wind-up key.
A program is a toy you wind up. It only runs along the tracks the compiler checked, and a guarded call waits, key
unturned, until a person says yes. The language's real ideas stay the story (agents as syntax, robots and their
policies, the mesh, approvals the compiler enforces); the toy box is how they look and sound.

This is a living document: change it in the same commit as the pixels, and add a component here when a page gets one.

## Principles

1. **Tomato still means it waits.** The language's core idea keeps its colour: `guarded`, `approve`, questions that wait
   for a person, refusals, the mark's can. Never links, charts, hover states or decoration.
2. **The program is the picture.** Every program, error and output on a page is made by this repository's compiler and
   checked by the build. No fake terminals, no screenshots where markup will do.
3. **Printed, not rendered.** Flat colour, 2 px outlines, hard offset shadows. No gradients, no blur, no glow. The
   outline is its own colour (`--ink-line`): the ink by day, a softer line than the text at night.
4. **Toys decorate, words mean.** A toy fill is never the only signal: a sticker has a word, a status has its text.
5. **Nothing moves the page.** No layout shift; fonts are optional and preloaded; motion is transform and opacity only,
   once, and only for readers who have not asked for less.
6. **Dark by default, light by choice; works without JavaScript (dark), at 320 px, with a keyboard, in both themes**
   (WCAG 2.2 AA, axe clean). A visitor's system setting does not pick the theme; the footer's switch does.

## Metaphors

Pictures and a few words, never renamed features.

| Tin idea | the toy |
|---|---|
| a guarded call waits for your yes | the can holds up a "y/N?" sign; your yes turns its key |
| the compiler refuses | the toy bonks into the gate (a little dent, stars) and stays in its box |
| robots and policies | a wind-up tin robot |
| the mesh | tin-can telephones: two cans and a taut string between peers |
| agents | cans that talk (speech bubbles) |
| packages | cans on a pantry shelf |
| 404, nothing here | an empty, open can |

## Tokens

One source: `docs/public/m.css`. Never write a colour anywhere else. `site/build.mjs` copies its two token blocks
(`:root`, dark, and `:root[data-theme="light"]`), the fonts block and the chrome block into the tin.ad stylesheet; `cloud/design.mjs` cuts tokens, fonts, base, skip link
and chrome into `cloud/design.ts` (/pkg, the sign-in pages, the fallback landing page); `cloud/build.mjs` serves the
whole file to the console. `site/brand.mjs` COLORS mirrors the colours the share images, icons and README art need
(`tests/brand.test.ts` holds it to m.css). The one known exception is `docs/redirect/`, which cannot load the stylesheet
and repeats the dark ground, panel, ink and line.

### Colour: aged tin

Calm, warm, still printed: a warm charcoal box or worn cream tin, with muted mustard, sage, dusty blue and dusty rose.

| token | dark (the default) | light (by choice) | use |
|---|---|---|---|
| `--bg` | `#1c1a21` | `#efe8da` | the ground: a charcoal toy box, or worn cream tin |
| `--panel` | `#24222a` | `#f8f4ec` | code, tables, plates |
| `--wash` | `#2d2a34` | `#e6ddcb` | inline code, output, quiet fills |
| `--fg` | `#e8e1d2` | `#2a2834` | ink: text, the mark's lid and eyes, Canny's lines |
| `--ink-line` | `#9a94a3` | `var(--fg)` | outlines, hard shadows, tracks, connectors: softer than the text at night |
| `--mute` | `#b2abb9` | `#5a5664` | secondary text; the ring of a field |
| `--rule` | `#3b3743` | `#d8cbb1` | hairlines inside a plate, the quiet pills' rings |
| `--heat` | `#e2654b` | `#c7462b` | tomato: the shape of what waits for a person, refusals |
| `--on-heat` | `#16141b` | `#fffbf3` | text on `--heat`: deep ink at night, cream by day |
| `--acc` | `#f0a28c` | `#9b3119` | tomato as text |
| `--on-acc` | `#16141b` | `#fffbf3` | text on `--acc` |
| `--ok` | `#7ae6bd` | `#0a6e4c` | allowed, builds |
| `--flux` | `#a6b8ff` | `#2f55b5` | cobalt: link hover, the focus ring, what moves in a diagram |
| `--sun` | `#d8b052` | `#e5b955` | mustard toy fill (robots; the primary button, where you are) |
| `--mint` | `#80b896` | `#9fcbab` | sage toy fill (the mesh) |
| `--sky` | `#82a6c7` | `#9dbad4` | dusty blue toy fill (agents) |
| `--bubble` | `#cc929e` | `#e0adb5` | dusty rose toy fill (packages, the registry) |
| `--tin` | `#3a3842` | `#cfcfd4` | the metal: neutral fills, rivets (text on it is `--fg`) |
| `--on-fill` | `#16141b` | `#2a2834` | the ink printed on a toy fill |

Code tones (dark / light): `--c-t` types and holes `#a6b8ff` / `#2f55b5`, `--c-s` literals `#bfe383` / `#3d6b0f`, `--c-n`
`#d9b5ff` / `#7b35b8`, `--c-i` `#7ddfe0` / `#0b6670`, `--c-m` member names `#d8d2ea` / `#3b3752`. `--metal` (= `--mute`)
is the robot console's second series.

Checked by `tests/highlight.test.ts`, in both themes: every text colour (`--fg`, `--mute`, `--acc`, `--ok`, `--flux`, the
code tones) is 4.5:1 or more on `--bg`, `--panel` and `--wash`; `--on-fill` is 7:1 or more on the four toy fills (the
muted fills put it between 7.1 and 8.9; the bright palette held 8:1); `--on-heat` is 4.5:1 on `--heat`, `--on-acc` on
`--acc`; `--heat` as a shape is 3:1 on `--bg`; `--ink-line` and `--mute`, the outlines of controls and fields, are 3:1 on
`--bg`, `--panel` and `--wash`. The numbers that bind: dark `--on-fill` on `--bubble` 7.11 and on `--sky` 7.16, dark
`--ink-line` on `--wash` 4.78; light `--on-fill` on `--sky` 7.17, light `--ok` on `--wash` 4.65, light `--c-s` on
`--wash` 4.71, light `--on-heat` on `--heat` 4.69, light `--heat` on `--bg` 3.97.

Tomato by day: no ink reaches 4.5:1 on a tomato that keeps 3:1 against the cream ground (the ink would need a tomato
lighter than the ground allows). So the light `--heat` is the approved `#d65a40` darkened in lightness only (same hue and
saturation) until cream text reads on it, and text on tomato is `--on-heat`: cream by day, deep ink at night.

Rules:

1. Toy fills are decoration and never carry meaning alone. A toy fill always sits inside a 2 px outline (on the light
   ground they are under 3:1 by themselves) and text on one is `--on-fill`, never `--fg` (cream on mustard is 1.6:1);
   text on tomato is `--on-heat`.
2. Section colours: agents `--sky`, robots `--sun`, mesh `--mint`, packages and the registry `--bubble`, approvals and
   safety `--heat`. Used for a section's sticker, its illustration fill and its index dot (`--dot`), nothing else.
3. Texture, one form only: a faint halftone dot pattern (printed tin), at most 8% contrast, behind a hero or an
   illustration, never behind text.
4. Lines are not text: every outline, hard shadow, track, connector and drawn rail (the robots flow's lid) is
   `--ink-line`; text, the mark itself, Canny's lines, the drawn devices of the mesh scene, a toggle's lit knob and data
   in charts stay `--fg`.
5. Quiet pills (Search, Menu, More, "How it looks in Tin") are named by their words; their `--rule` ring is a hairline,
   not what identifies them. A field has no words inside to find it by, so its ring is `--mute` (over 3:1).

### Theme: dark by default, light by choice

- `docs/public/m.css` draws dark on `:root` (`color-scheme: dark`) and light under `:root[data-theme="light"]`
  (`color-scheme: light`). No page asks `prefers-color-scheme`; only the favicon (the browser's own chrome) and the README
  art (GitHub picks it) still do. `tin doc` output (`src/doc.ts`) is its own page with its own palette.
- `site/theme.mjs` is the one source of the theme script (`THEME_JS`): it reads `localStorage["tin-theme"]`, sets
  `data-theme` on `<html>` ("dark" or "light"), keeps `<meta name="color-scheme">` and `<meta name="theme-color">` (the
  dark ground by default) in step, switches on a click of the switch, and follows a change made in another tab or in
  the page around the demo frame. Every page loads it in `<head>`, after those metas and without `defer`, so a light
  chooser never sees a dark first paint. The policies allow no inline script, so each surface serves it as a file of its
  own origin: tin.ad writes `theme.<hash>.js` (`site/build.mjs`), the docs `/docs/theme.js` (`docs/src/pages/theme.js.ts`,
  also loaded by `/docs/live/`), the Worker `/pkg/theme.js` on tin.ad (/pkg and the fallback landing, which shows when
  the site is down) and `/console/theme.js` on api.tin.ad (the console and the sign-in pages). The choice is per origin:
  tin.ad and its docs share one, api.tin.ad keeps its own.
- **Theme switch** (`.theme`, `THEME_SWITCH` in `site/chrome.mjs`, last on the footer line): a quiet pill (a 2 px ring
  in the muted text colour, no fill, no shadow) that reads what it switches to, "Light" or "Dark". m.css shows the
  right word from `data-theme`, so it is right at first paint and its width never changes; its name is the word and
  " theme". Its words change with its state, so it carries no `aria-pressed`: the name says what pressing does. It
  keeps its space but stays hidden until the script has set `data-theme`, so without JavaScript the page is dark, the
  switch is not shown, and nothing moves when it appears. Focus is the cobalt ring.
- Pictures follow the theme, not the system: the home page's console picture is two lazy `<picture>`s, one per theme,
  and the one not shown has no box, so a visitor fetches only the one they see. The share images are drawn dark.

### Shape, space and motion

| token | value | use |
|---|---|---|
| `--r` | 12 px | plates, panels, code, tables, menus |
| `--r-s` | 6 px | small labels: stickers, status, inline code, keys |
| `--r2` | 12 px | the older name of `--r` (still read by `docs/public/run.css`) |
| `--edge` | `2px solid var(--ink-line)` | the outline |
| `--line` | 4 px | the heavy edge: a refusal's tomato band and what waits for a person; never an ink cap on a plate |
| `--lift` | `4px 4px 0 var(--ink-line)` | the hard shadow of plates, cards, menus and primary buttons |
| `--lift-s` | `2px 2px 0 var(--ink-line)` | the hard shadow of small things (keys) |
| `--track` | an inline SVG wave, 24 × 8 px | the mask that draws a track (see Components) |
| `--spring` | `cubic-bezier(.34, 1.56, .64, 1)` | every press and pop |
| `--wide`, `--col` | 72rem, 44rem | page width, reading column |
| `--s1`..`--s6` | see Type | the type scale |

## Type: one family

**Recursive** (Arrow Type, SIL OFL 1.1): one family for prose and code, because Tin is one language for the whole stack.
Self-hosted in `docs/public/fonts/` with its licence, cut by `docs/design/subset-fonts.py` from the Fontsource package
(Latin plus the punctuation and arrows the pages use; slnt 0, CRSV 0.5; no ligatures) into two files, both preloaded,
`font-display: optional`, so a page never shifts and a visit that misses them shows the system face:

| file | family | axes kept | size |
|---|---|---|---|
| `recursive.woff2` | `Recursive` (`--sans`) | CASL 0 to 1, wght 400 to 800 (MONO 0) | 60.6 KB |
| `recursive-mono.woff2` | `Recursive Mono` (`--mono`) | wght 400 to 700 (MONO 1, CASL 0.5 pinned) | 34.3 KB |

Together 94.9 KB, under the 110 KB budget. The weights stop at 800: Recursive's weight masters are 300, 800 and 1000, so
any range past 800 carries a second set of deltas (a sans to 900 alone is 104 KB). A heading or the wordmark asking
for 900 gets 800.

- Headings and the wordmark: `font-variation-settings: "CASL" 1` (casual), weight 800, tracking -0.02em.
- Text: CASL 0 (the default), weight 400, bold 700.
- Code: `Recursive Mono`, semi-casual and strictly monospaced, weight 400, bold 700; `font-variant-ligatures: none`, and
  the cut carries none anyway: `=>` is two characters. (m.css also sets `"MONO" 1, "CASL" .5` on code, so a page that
  points `--mono` at a full Recursive gets the same face.)

| step | size | use |
|---|---|---|
| display | `clamp(2.25rem, 3vw + 1.25rem, 3.5rem)` / 1.04 | home headline |
| `--s6` | 34 to 44 px / 1.06 | page title |
| h2 | 24 px docs, 26 to 34 px home | section |
| `--s3` | 20 px | lede, card title |
| `--s2` | 17 px / 1.6 | text |
| `--s1` | 14 px / 1.65 | code, tables, notes |

## Grid and spacing

8 pt grid: every margin, padding and gap is a multiple of 4 px, or 2 px for hairline nudges
(`docs/scripts/check-spacing.mjs`). Page `--wide` 72rem, gutters 32 px (16 px on phones). Reading column `--col` 44rem,
prose no wider than 36em, code as wide as its column: one left edge. Snippets sit two abreast only from 80rem, hold at
most 38 characters a line, and no code block is wider than its box (`site/check.mjs`).

## Shape: pressed tin

- Corners: `--r` 12 px for plates, panels, code and tables; `--r-s` 6 px for small labels; buttons and nav markers are
  pills (999 px).
- Outline: 2 px `--ink-line` (`--edge`) on code, tables, plates, buttons, stickers and toy shapes. Hairlines stay
  `--rule`.
- Hard shadow, never a blur: `--lift` on plates, cards, menus and primary buttons; `--lift-s` on small things. No
  other shadows. Ordinary code blocks and tables have none: on a page full of code it would be noise, and it would cost
  phones 4 px of width.
- Rivets: a plate may carry small `--tin` dots ringed in `--ink-line` in two corners (CSS only, decorative,
  `aria-hidden`).
- Stickers turn a little (-2deg; +1.5deg for the second of a pair). Never turn running text, code or controls.
- Tracks replace the heavy line: a section head rides a 3 px `--ink-line` wave. Code, tables and plates keep a straight
  top edge inside their outline.

## Components

The generic ones live in `docs/public/m.css`; the chrome block (header, footer, status, sticker, button) reaches every
surface, the base elements reach the docs, /pkg and the console.

- **Code** (`pre`): `--panel` in a 2 px ink outline, 12 px corners, no shadow. Keywords bold ink, types and holes
  `--c-t`, literals `--c-s`, member names `--c-m`, comments `--mute`, `guarded` and `approve` `--acc` and bold. No other
  hues. Name the file; show the command if it is not `tin run`; 44 characters a line at most on the home page.
- **Output** (`pre.out`): `--wash` in the same outline. Straight under its program it hangs from it: the program's
  bottom corners square off and the two share one edge, drawn as a dashed cut.
- **Refusal** (`pre.err`, `pre.out.err`): the outline, plus a 4 px tomato top edge inside it (an inset `--heat` band).
  The compiler's words are never rewritten; carets are `--acc`.
- **Inline code**: `--wash`, 6 px corners. **Keys** (`kbd`): a key cap, ink outline, `--lift-s`.
- **Tables**: a `--panel` plate in the ink outline, 12 px corners; an ink rule under the head, hairlines between rows.
- **Quotes** (`blockquote`): a `--wash` plate, muted text.
- **Links**: ink, a thin muted underline; on hover cobalt with a wavy underline.
- **Focus**: a 3 px `--flux` ring, 2 px outside (inside, -3 px, on the header's links, so the nav never clips it).
- **Track** (`.col h2`, `hr`, the footer's top): a 3 px wave, `background: var(--ink-line); mask: var(--track)`, crisp
  at any zoom: a drawn line, so at night it is the softer line, not the text's cream. A section head adds a 16 px dot at
  the track's left end, `--ink-line` by default; set `--dot` to the section's
  toy colour (`--sky`, `--sun`, `--mint`, `--bubble`). Pages that show it allow `data:` images in their CSP.
- **Sticker** (`.sticker`): a short label (a word or two) on a toy fill (`--tone`, default `--sun`), outlined, 6 px
  corners, the tone's ink (`--tone-ink`: `--on-fill`, `--on-heat` on tomato, `--fg` on the metal), CASL 1 weight 800,
  turned -2deg; the second of a pair +1.5deg.
- **Status** (`.truth[data-s]`, from `docs/src/data/truth.json` and the console): a small sticker without a fill: the
  word in `--ok` (works), `--acc` (partial, estimate, sampled) or `--mute` (planned), with an outline in the same colour.
  The word says it; the colour agrees.
- **Primary button** (`a.go`, `button.go`): a `--sun` pill, ink outline, `--on-fill` text, CASL 1 weight 800, 44 px
  tall, `--lift`. Hover lifts it 1 px (shadow 5 px), a press pushes it in (3 px, shadow 1 px). One per screen. Buttons
  are verbs.
- **Label** (`.label`): a small bold muted caption above a program or a panel. Not a sticker: it may be a sentence.
- **Lede** (`.lede`): the first paragraph, 19 to 22 px, muted.
- **Header** (`site/chrome.mjs`, the chrome block): sticky, `--bg` ground, a 2 px ink edge under it, 64 px. The lock-up,
  then the doors as pills; the current one is a `--sun` sticker (ink outline) behind the word, inside its 44 px target.
  Hover is cobalt with a wavy underline. Search and the menu are quiet pills (2 px `--rule`, ink on hover); the menu
  opens as a plate with `--lift`. A section name after the lock-up (/pkg: "Packages") is a `--bubble` sticker. Below
  860 px the wide doors move into the menu; at 320 px everything fits.
- **Footer**: a track along its top, then one muted line of links, 2 lines tall each so every link is an easy target,
  and last the theme switch (see Theme).

### Page components

Each surface's own components are described under its heading below: tin.ad home, console and packages, docs.

## Components: tin.ad home

`site/site.css`, `site/pages/index.html` and `site/pages/404.html`, with the mesh drawing in `site/mesh.mjs`. Canny comes
in through the build's `{{canny:pose:size}}` (one source, `site/canny.mjs`), hidden from assistive technology because
the words beside it say the same. The page names no colour and defines no custom property of its own
(`tests/site.test.ts`), so a section's colour is written as a rule, not as `--dot`. Text on tomato is `--on-heat`.

- **Section heads**: every section after the first screen rides a track along its top with a 16 px dot at its left end:
  robots `--sun`, the running agent and the agents that hear, watch, talk and draw `--sky`, the mesh `--mint`, the rest
  `--ink-line`. A heading's link ends in a muted
  arrow
  that is not read aloud.
- **Hero**: the display headline and the muted lede; Get started is the sun pill (`a.go`), Playground a bold underlined
  link, the install line a small pressed plate (`pre.install`: panel, ink outline, `--lift-s`, a muted `$`).
- **The gate plate** (`.gate`, the hero's and the arm's): `--panel` in the ink outline, 12 px corners, `--lift`, two
  rivets in its top corners; the heading, the choice, the program and the verdict, with ink rules between them.
- **Toggles** (`.sw label`, CSS radios, no script): outlined pills on `--bg` that stand up from the plate
  (`--lift-s`) with a round knob. The chosen one is pushed in (2 px, no shadow), on `--wash`, bold, its knob lit (an
  `--fg` dot in a `--sun` ring: the state, so the text's ink, not the softer line). Hover lifts it 1 px; focus is the cobalt ring around the label.
- **The marked line** (`.flag`): a 16% tomato wash with a 4 px tomato tab: the line is refused, or it waits for a yes.
- **Setup prompt** (`details.setup`, under the install line): a toggle's pill with its knob (lit when open, pushed in);
  open, the prompt for a coding agent wraps on the wash, ready to select and paste. No script, no copy button.
- **In the box** (`.box`, a gate plate with `.tabs`): five toggles (HTTP, WebSocket, MCP, SQLite, Payments), one pane
  each in one grid cell, so nothing moves. Each pane is a program from `site/snippets/box-*.tin` and, joined by the
  dashed cut, what it answers: run at build through tin serve's handler (`ASKED` in `site/build.mjs`) or as `tin run`.
  On a wide screen the answer stands beside the program; on a phone it hangs under it.
- **Tiles** (`.tiles`): pressed plates, two to a row from 30 rem; the runtime's numbers from its recorded runs, then the
  benchmarks' from `bench/` (`{{bench:…}}`), each group with its fine print of machine and date.
- **Verdict**: hangs under the program on `--wash`, a refusal under a 4 px tomato edge, a build under the dashed cut. Its
  first line is a sticker: tomato "This one doesn't build." (`--on-heat`) or mint "It builds…" (`--on-fill`), outlined,
  CASL 1 at 800, turned -2deg, `--lift-s`. The compiler's words follow it unchanged.
- **Canny reacts** (`.vhead .pic`): beside the sticker, at the same spot in both panes, which share one grid cell, so
  nothing shifts: `no` (bonked) beside a refusal, `wait` (y/N?) beside the hero's build, `robot` beside the arm's; 96 px,
  64 on a phone. Behind it a halftone spot: ink dots at 8%, a masked SVG dot (no gradient), never behind text.
- **Gate motion** (no-preference only, once per choice): the sticker pops (scale .9 to 1 on the spring, 320 ms); `no`
  bonks in two frames (`steps(1)`, 240 ms); `wait` and `robot` hop in, then their key turns through edge-on (320 ms).
  The toggles slide when pressed. With reduced motion nothing moves and every state is drawn.
- **The flow** (robots): sources are small plates holding a line of `site/snippets/moves.tin` and what it is; the gate
  is the mark's lid, a 16 px rounded `--ink-line` bar (a drawn shape where the connectors meet, so at night it is the
  softer line, not a 16 px cream rail; the tomato sticker carries the emphasis) with a tomato "the gate" sticker
  (`--on-heat`) on its top end; bodies are `--sun` stickers turned a little (-1.5deg, +1deg); 2 px `--ink-line`
  connectors join each to the lid. On a phone the three stack and
  the lid lies across, tipped -2deg like the mark's.
- **Hear, watch, talk and draw** (`.media`, `site/media.mjs`): four toy toggles (the gate's, as tiles with the sense
  under the name, `--sky` knob) pick a pane; each pane is a riveted plate, the program on its left and the replay of its
  live run on its right: the model on a `--sky` sticker turned a little, the clock (mono, tabular figures), the track (a
  `--bg` rail in the outline; waits on the model `--sky`, a call's speech `--mint` and its reply `--sky`; the replay's
  progress a 3 px cobalt line, the one moving thing; a long wait shortened shows two ink slashes and says so), the rows
  of what happened when, a sound as rounded bars (dim, then lit as it went), the clip and the frames the model read in
  outlined thumbs, the picture in a pressed plate, what it printed on `--wash`, and the split with a swatch per colour.
  Motion (no-preference only): rows and lines pop in at the times the run had, the bars light, the picture pops; with
  reduced motion or no script every pane is still and complete. Sound only on "With sound", never by itself; the clip
  plays muted. Pause, Replay and With sound are the mesh scene's toy buttons; the pressed "With sound" is `--sky`.
- **The runtime** (`.tiles`): four small pressed plates (`--lift-s`), a number in CASL at `--s5` with tabular figures over
  its words in muted text; every number is one the live runs recorded (`site/data/media-scene.json`).
- **Plates elsewhere**: the running agent's frame and the console picture are framed in the outline with `--lift`
  (the frame inherits the page's `color-scheme`, and the demo inside follows the same stored choice);
  "Example data" is a `--tin` sticker on the picture's top corner. Built with Tin gives each claim a rivet for a bullet.
- **The mesh scene** (`.mesh`, `site/mesh.mjs`): the stage is a riveted plate and Canny `phone` stands on its top edge.
  Devices are small pressed plates (`--bg`, outlined, a hard shadow, a `--mint` band along the top, the device drawn in
  `--fg`); the stranger is dashed tomato with a tomato band and no shadow. Messages are capsules with their own hard
  shadow: a question on `--panel`, an answer `--mint`, a refused ask `--heat` (`--on-heat` words); the lines are
  `--ink-line` strings, a refusal a dashed tomato line and a tomato cross. The controls are toy buttons (outlined pills,
  `--lift-s`, pressed in when current, the current step `--mint`), the step numbers mint discs, "How it looks in Tin" a
  quiet pill. The page has two scripts of its own: `site/mesh.js` (the scene's steps, deferred) and the theme script
  (`site/theme.mjs`, in `<head>`, tiny).
- **404**: Canny `empty` on a halftone spot beside "This can is empty.", the lede, and Home (the sun pill), Docs,
  Playground.

## Diagrams

`docs/src/components/diagrams/Figure.astro`: boxes are small plates, calls and messages are capsules, lines are ink or
muted, a refusal is tomato and dashed, only motion is cobalt. Two hand-laid drawings (wide, narrow), a title and
description, and a still frame that tells the whole story (`tests/diagrams.test.ts`).

## Components: console and packages

The working surfaces the Worker renders: the console (`cloud/console.ts`, `cloud/robots.ts`), the registry's pages
(`cloud/pkg-pages.ts`), the sign-in pages (`cloud/platform.ts`) and the fallback landing (`cloud/landing.ts`). Calm and
dense where people work (tables, logs, spans, charts); they play in headings, empty states, status stickers and the one
sun button.

- **Plate** (`.hero`, `.empty`, `dl.kv`; /pkg `.plate` and `aside dl`; the sign-in `main`): `--panel` in the ink
  outline, 12 px corners, `--lift`. It holds a summary or a message, never rows. The signed-out console and the sign-in
  pages are a plate with two rivets and the mark on its sun tile (`.tile`, the app icon's look). Inside a table cell
  (a span's attributes) a `dl.kv` drops its plate.
- **Data** (tables, `.chart`, a robot run's timeline, joints and latency): the base table, outline and 12 px corners,
  an ink rule under the head, hairlines between rows, no shadow; a chart sits on the same outlined panel. Headers are
  muted, numbers tabular and right-aligned.
- **Section head**: the track with its 16 px dot, as `.col h2`. The dot takes the section's toy colour: `--sun` on the
  robots pages, `--sky` on a deployment's Agents tab, `--bubble` on /pkg, ink elsewhere.
- **Navigation**: the console's sections (`nav.cn`) are pills, the one you are in outlined in ink; a deployment's tabs
  (`.tabs`) are words, the current one riding a short track. Both wrap on phones rather than scroll sideways.
- **Status** (`truth()`, the shared status sticker): a deployment is `live` (`--ok`), `expired` (muted) or
  `taken down` (`--acc`: tin.ad refused it), next to its name in the list and under its title; costs carry `estimate`.
  The word is always written. Below 480 px a long one wraps.
- **Buttons**: the sun pill (`.go`) once per screen: Sign in with GitHub, Filter (Requests, Logs), Create token
  (Account), Search (/pkg), Get started (landing). Other form buttons are outlined pills that lift `--lift-s` on
  hover; Sign out in the header is the quiet chrome pill and Sign in there the ink-filled one. A change that waits for
  your typed yes (Delete deployment, Take down) is the tomato pill with `--on-heat` words; Remove and Revoke are tomato
  words. Live tail, when on, is cobalt: it moves.
- **Fields**: inputs and selects in a 2 px `--mute` outline (over 3:1 on the ground, so the field is findable), 12 px
  corners, 40 px tall, the label muted above. The docs' fields (the playground's, the live frame's) wear the same ring
  and turn cobalt on hover.
- **Messages** (`p.ok`, `p.err`): a plate without the shadow. Done is green words in a green outline. An error keeps
  the platform's own words, in ink, under the refusal's 4 px tomato band: each is a change tin.ad refused.
- **Charts**: ink, mute and cobalt, never tomato. Requests and tokens are muted bars with errors as ink bars over them
  (a swatch, `.k`, names them in the caption); p95 is a cobalt line; the deployments sparkline is cobalt with ink error
  ticks. A robot run: ticks muted, missed ticks ink, clipped targets cobalt, refusals a faint ink band (a swatch legend
  under it), joints cobalt lines (they are motion), the latency histogram muted. Error counts, failed spans, error log
  lines and a denied approval stay `--acc` words: text, never a fill.
- **Empty states** (`.empty`): a plate with Canny beside the words and the real commands. No deployments: `sleep`,
  "Nothing running yet. Wind one up:"; no robot runs: `robot`; nothing published: `empty`. The small ones inside a
  working view (no traces, no agent calls) are the plate alone.
- **Packages** (/pkg): the index sets Canny `shelf` beside the title; no search results and a 404 are a plate with Canny
  `empty` and the registry's own words. A package page: the add command, capabilities as sun stickers in the code face
  (`.chip.cap`), the targets it builds for as green status stickers with a check (`.chip.ok`, "pure" alike), turned
  -2deg and +1.5deg in turn; the aside is a plate.
- **Fallback landing**: the shared header and its lock-up, the claim beside Canny `wait` (the question a guarded call
  asks), the install command, one sun link (Get started), then deploying and reporting abuse under track heads.
- **Home page pictures** (`site/console-shot.mjs`): one per theme, chosen as a visitor chooses it; the deployments
  table from console-check's example data, its rows
  without its own outline (the home page frames the picture), cut to the 552 × 187 and 358 × 187 px the page reserves;
  the script stops if the table outgrows them. Below 48rem the list shows a deployment's version, not its host, so a
  row stays two lines.

## Components: docs

The docs' own parts, on top of the generic ones: `docs/public/docs.css` on every docs page (after m.css, from
`docs/src/layouts/Base.astro`), then one sheet per kind of page (`start.css`, `book.css`, `chapter.css`, `run.css`,
`topic.css`, `play.css`, `live.css`, `bench.css`, `compare.css`); search brings its own rules in `search.js`. Canny is
drawn at build by `docs/src/components/Canny.astro`. The toys go in the doors, the indexes, the buttons, the empty states
and the playground; reading pages stay code-first, and their code and tables never get a shadow.

- **Pill** (`a.pill`, `button.pill`): the second button. An outlined pill on `--panel`, CASL 1 weight 800,
  44 px, `--lift-s`; it presses like the sun one. The sun `.go` stays the one primary of a screen: Get started on the
  docs home, Learn at the end of Start, Run in the playground and the race, Allow once in the approval dialog.
- **Pager**: previous and next as two pills under a track.
- **Fold sticker** (`details.fold`, the whole file, a task's solution, the race's sources): the summary is a small
  `--wash` sticker in an ink outline; its tab turns a quarter when the fold is open.
- **Rivets** (`.riv`) on the doors of the docs home. **Halftone** (`.dots`): the printed-tin dots, 8% `--fg`, behind
  Canny only.
- **Tones** (`.t-sky`, `.t-sun`, `.t-mint`, `.t-bubble`, `.t-heat`, `.t-tin`): set `--tone` and the ink printed on it
  (`--tone-ink`: `--on-fill`, `--on-heat` on tomato, or `--fg` on the metal), for stickers and dots only.
- **Docs home**: a wide page whose words keep the reading column. The claim; Get started (sun) with How it works and
  Playground (pills) beside Canny `wait` on the halftone; one line of what Tin is. Then **What you can build**: ten
  cards, two across (one below 860 px), each a plate with `--lift` whose top is a scene on the wash behind a hairline (a
  toy in its box's window, `docs/src/components/cards/`), then the section's sticker, the name (a link), one muted line,
  the whole program and what it printed hanging under it, labelled where it came from ("mock output", "after a yes",
  "recorded from gpt-6.3-astra"), and a link to the chapter. One Stop motion at the head stops every scene. Then the
  one program and its three outcomes, each under a sticker (Yes on sun, No on tin, Skip the person on tomato); Run it
  is a pill; the doors are riveted plates with `--lift` and a round arrow key.
- **Card scene** (`components/cards/*.astro`): a bare diagram (Figure `bare`: one drawing, no plate, no caption), 320 ×
  132, in the diagrams' vocabulary; a toy fill (robots sun, the mesh sage, servers rose) sits inside its ink outline. It
  tells one small story in five seconds or so, then rests; its still frame tells the whole story.
- **Book index** (`ol.chapters`: Learn, Reference, Examples): one plate with `--lift` per part, rows split by
  hairlines. A row's number sits in a 32 px dot in the chapter's colour (`docs/src/components/learn-tones.ts`: agents
  sky, robots sun, the mesh mint, shipping bubble, approvals tomato, the rest tin) that tips on hover; a part's section
  head takes the part's colour. Learn's head has Canny `yes`.
- **Chapter**: a "Chapter N" sticker in the chapter's colour over the title; its section heads' dots in that colour. It
  opens with its idea in one picture (a diagram: Hello, Ask, AgentLoop, Ships, Coder, Policy, Mesh, Tasks, Talk), before
  the first program.
- **Snippet** (`figure.ex`, `figure.tin`): the file (bold) and the command (muted), then Run (a small sun pill), Edit
  (an outlined pill) and Playground (a link). The output hangs past the dashed cut; a label over it ("mock output",
  "recorded from …") is the top of the output's own plate, and a reply streams inside the same plate; a refusal keeps
  its tomato band.
- **Question** (`.learn-ask` in a page, `.ask` in the live frame): what waits for a person, in the flow of the page.
  A plate under a tomato band, Canny `wait` (56 px) beside the question, No (outlined, first, in focus) and Yes (sun).
- **Task** (`section.task`): a pressed plate (`--lift`); Check is a sun pill; the open solution is pressed into the
  plate on the wash; tried and solved are stickers.
- **Reference index**: the links are pills; where you are is a sun pill in an ink ring, as in the top line, and a
  sub-page's parent is an outlined pill; the page's sections hang from a dashed rule. Below 1100 px the index is a
  quiet pill that opens a plate.
- **Reference tables** (`EntryTable`, `ApiTable`, every table of a reference page): the m.css plate with its head on
  the wash; code in a cell has no chip. **Symbol tags** (`ul.sym-index`): each name a small tag in a `--rule` outline.
- **Anchor sticker** (`a.anchor`): a small `#` sticker after the heading, shown on hover and focus (faint on touch
  screens), not read out.
- **Playground**: a workbench. The sun Run (outlined while it says Stop), the example picker (a field, ringed in
  `--mute`) and More (a quiet pill),
  a status dot in an ink ring (tin while idle, green when it compiles, tomato when it does not; the words say which).
  The program and what it did are plates with `--lift`; the output's tabs are pills and the one shown is a sun sticker,
  like the top line's door; the output sits on the wash and takes the tomato band when a run ends in an error; Canny
  `sleep` naps in its corner until the first run. Hover cards and completions are small plates.
- **Approval dialog** (`#approve-dialog`; the input dialog the same, without Canny): a plate with `--lift`. A tomato
  band holds the question in `--on-heat`, the tool's name as a small ink-ringed tag and Canny `wait` in a round badge; the call's
  arguments sit on the wash; Deny (outlined, in focus) and Allow once (sun). It pops in with the spring.
- **Live frame** (/docs/live/): the program and the run as two plates with `--lift`; the message and the model choice
  are quiet controls, Run is sun, the trace sits on the wash in its own plate; a yes/no question is the Question above.
- **Search**: a plate with `--lift`, the query in CASL 1, results as rows (the kind as a small outlined tag, the title,
  one line with the matches underlined); the best one carries an `Enter` key cap. Nothing found is Canny `empty`
  (64 px, a template in `Base.astro`) and one line.
- **Empty states**: the 404 is Canny `empty` on the halftone over "This can is empty."; search and the playground as
  above.
- **Diagrams** (`Figure.astro`, `Box.astro`): the figure is a plate on the wash; a box is a small plate (`--panel`,
  2 px ink, 12 px corners, no ink cap); an agent or a model sits on the sky fill with ink text; what waits for a person
  has a tomato outline, a refusal a dashed one, an allowed outcome a green title; lines are muted, 2 px; capsules are
  pills in an ink ring; only motion is cobalt.
- **Bench, compare, race**: the m.css table plate with Tin's column on the wash and the quickest in bold. The race's
  lanes sit on a plate and each bar grows on an ink-ringed track: Tin cobalt, JavaScript ink, Python mute. Never
  tomato.

## Motion: wind-up

- Springy and short: `--spring`, 180 to 320 ms, once.
- Diagrams loop, and what travels eases: a capsule starts gently, speeds up and settles (cubic in and out, `motion.ts`
  travel()), then rests at the end before it fades. One story per diagram, told in order, then a rest with the end in
  view; nothing travels over a word.
- Buttons and stickers press: hover lifts 1 px (shadow grows to 5 px), active presses in (3 px, shadow 1 px).
- The gate: the verdict sticker pops in (scale .9 to 1 with the spring); on "builds" Canny hops in and its key flips
  round; on "doesn't build" a 2-frame bonk.
- Canny does not blink: a blink that runs only while visible would need a script, and the home page keeps its two
  small ones (the mesh scene's steps, the theme).
- All of it inside `prefers-reduced-motion: no-preference`; the still state says everything. Transform and opacity
  only: nothing moves the page.

## Identity

- **Mark**: the T kept from the first mark, now a character: a lid (rounded ink bar) lifted and tipped about 10 degrees
  over a tomato can with two ink eyes. On a 32 × 32 grid, it reads at 16 px; a one-colour version cuts the eyes out. The
  tomato can is the call that waits for a yes. Its paths and colours live in `site/brand.mjs`; after a change there,
  run `node site/og.mjs` and `node scripts/readme-assets.mjs`.
- **Wordmark**: "tin", lowercase, Recursive CASL 1 at the heaviest weight the cut has. In running text write "Tin".
  Lock-up: mark, 8 px, wordmark; clear space one mark width. `.logo` styles whatever markup `logo()` writes.
- **Favicon and app icon**: the mark on a `--sun` rounded tile with a 2 px ink outline. The tab icon is the one thing
  on a page that still asks `prefers-color-scheme` (it sits in the browser's own chrome): only the tile's mustard
  follows it.
- **Canny**, the mascot (`site/canny.mjs`): the mark's can grown up, with a lid, two eyes, small arms when needed and a
  wind-up key on its back. Ink outlines 2 px at 64 px, flat fills from the palette, every colour a CSS variable so it
  is right in both themes (the fallbacks are the light values, for a picture lifted out of a page). Poses: `wait` (a "y/N?" sign: approvals), `yes` (key turning: builds, allowed), `no`
  (bonked, two stars: refused), `robot` (wound up as a tin robot with an arm), `phone` (two cans and a string: the
  mesh), `talk` (speech bubble: agents), `shelf` (cans on a shelf: packages), `empty` (an open, empty can: 404 and
  empty states), `sleep` (zzz: nothing running in the console). A text alternative, or `aria-hidden` when the words
  beside it say the same. Canny is in pictures, never a narrator: pages do not speak as Canny.
- Never recolour the mark, outline the wordmark or tilt the lock-up as a whole.
- Share images (`site/og.mjs`): the lock-up, the claim, and the question a guarded call asks, in Recursive, drawn in
  the dark theme the pages open in.

## Voice

Friendly, warm, concrete, a little funny. Short sentences. Still honest: say what it does and what it does not, never
claim what a test has not shown. At most one light joke per page, never in errors or legal text; at most one
exclamation mark per page; no emoji. Buttons stay verbs: Get started, Run, Allow once. Microcopy may play (the 404:
"This can is empty."; empty states, loading, footers may wink). Compiler errors, outputs and claims are never
rewritten: they are the real thing.

## Do and don't

| do | don't |
|---|---|
| keep tomato for what waits and what is refused | colour links, charts, hovers or ornaments tomato |
| put a toy fill inside a 2 px outline, with `--on-fill` text (`--on-heat` on tomato) | put text in `--fg` on a toy fill, or let a fill alone mean something |
| draw outlines, shadows and tracks in `--ink-line` | draw a line in `--fg`, or ask `prefers-color-scheme` on a page |
| use a hard offset shadow (`--lift`) on plates and primary buttons | blur a shadow, add a glow or a gradient |
| turn a sticker a little | turn running text, code or controls |
| use real output, made by the compiler | draw a fake terminal |
| one primary button per screen | rows of equal sun pills |
| let code share the text's left edge | indent or widen code past its prose |
| draw new pictures from the can, the lid, the track and the palette | add icon sets or stock art |

## Surfaces and how to check them

| surface | styles | check |
|---|---|---|
| tokens, faces, base, chrome | `docs/public/m.css`, `docs/public/fonts/` (`docs/design/subset-fonts.py`) | `node --test tests/highlight.test.ts`; `node docs/scripts/check-spacing.mjs`; then every row below |
| the theme | `site/theme.mjs` (the script; `themed()` for browser checks), the switch in `site/chrome.mjs` | `node --test tests/site.test.ts tests/cloud-console.test.ts`; the theme checks of `docs/scripts/check-ui.mjs` and `cloud/console-check.mjs` |
| tin.ad home, 404 | `site/site.css`, the mesh drawing in `site/mesh.mjs`, Canny by `{{canny:pose:size}}` | `node --test tests/site.test.ts`; `node site/mesh-check.mjs`; `DEPS=… node site/check.mjs` (axe, overflow, Lighthouse) |
| docs, learn, reference, playground, live frame, search, 404 | `docs/public/docs.css` (every docs page), `docs/public/*.css`, `docs/public/search.js`, `docs/src/components/Canny.astro` | `npm run docs:build` (spacing, highlight, links, browser checks with axe, voice, every learn snippet) |
| diagrams | `docs/src/components/diagrams/Figure.astro`, `Box.astro` | `node --test tests/diagrams.test.ts` |
| console | `cloud/console.ts`, `cloud/robots.ts` | `node --test tests/cloud-console.test.ts tests/cloud-robots.test.ts`; `node cloud/console-check.mjs` (axe, overflow, weight; every page at 375, 768 and 1440 px, both themes, the empty states included); then `node site/console-shot.mjs` |
| packages, sign-in, fallback landing | `cloud/pkg-pages.ts`, `cloud/platform.ts` (the sign-in `page()`), `cloud/landing.ts` | `node cloud/design.mjs --check`; `node --test tests/cloud-pkg-pages.test.ts tests/cloud-platform.test.ts tests/cloud-site.test.ts`; `node cloud/console-check.mjs` (/pkg, a package, no results, a 404, a sign-in error and the landing at 320, 390, 768 and 1440 px, both themes) |
| share images, icons, README pictures | `site/og.mjs`, `site/brand.mjs`, `scripts/readme-assets.mjs` | rerun both after a change; the console pictures: `node site/console-shot.mjs` |
| old GitHub Pages redirects | `docs/redirect/` (system face; the dark ground, panel, ink and line) | by eye |

Size limits: `docs/public/m.css` plus the console's own rules stay under 20 KB, the rules alone under 10 KB
(`tests/cloud-console.test.ts`). That is why m.css is written compactly with few comments: this file explains it. The
font files the pages preload stay under 110 KB together.
