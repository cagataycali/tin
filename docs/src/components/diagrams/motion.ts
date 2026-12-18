// The motion of one diagram, as a timeline: when each thing is lit, greyed, shown, or travelling. It makes CSS keyframes
// and nothing else, all inside prefers-reduced-motion: no-preference, so without it the drawing is the complete still
// (tests/diagrams.test.ts). Each method returns the class to put on an element; times are seconds into the loop.

/** [from, to] in seconds. */
export type Win = [from: number, to: number]

const FADE = 0.25
/** How a token moves: cubic in and out. */
const EASE = 'cubic-bezier(.65,0,.35,1)'
/** The time (0..1) at which a cubic in-out run has covered the share `s` of its way: the inverse of the curve. */
const unease = (s: number) => (s < 0.5 ? Math.cbrt(s / 4) : 1 - Math.cbrt(2 * (1 - s)) / 2)

export function motion(id: string, seconds: number) {
  const rules: string[] = []
  let n = 0
  const pct = (t: number) => +((Math.max(0, Math.min(seconds, t)) / seconds) * 100).toFixed(2)
  const add = (frames: [t: number, css: string][]) => {
    const name = `dg-${id}-${n++}`
    const by = new Map<number, string>()
    for (const [t, css] of frames) by.set(pct(t), css)
    const body = [...by].sort((a, b) => a[0] - b[0]).map(([p, css]) => `${p}%{${css}}`).join('')
    rules.push(`@keyframes ${name}{${body}}.dg .${name}{animation:${name} ${seconds}s linear infinite}`)
    return name
  }
  /** Opacity `on` inside the windows and `off` outside, with a short fade at each edge. */
  const opacity = (off: number, on: number, wins: Win[]) => {
    const value = (t: number) => {
      const d = Math.min(...wins.map(([a, b]) => (t < a ? a - t : t > b ? t - b : 0)))
      return +(d >= FADE ? off : on - ((on - off) * d) / FADE).toFixed(3)
    }
    const at = [0, seconds, ...wins.flatMap(([a, b]) => [a - FADE, a, b, b + FADE])]
    return add(at.map((t) => Math.max(0, Math.min(seconds, t))).map((t) => [t, `opacity:${value(t)}`]))
  }
  return {
    seconds,
    /** Seen only inside the windows (a box's fill, an arrow's colour, an answer that appears). */
    show: (...wins: Win[]) => opacity(0, 1, wins),
    /** Gone inside the windows: a label a token passes over hands its place to the token. */
    hide: (...wins: Win[]) => opacity(1, 0, wins),
    /** Greyed except inside the windows. */
    dim: (...wins: Win[]) => opacity(0.28, 1, wins),
    /**
     * A token that runs along `points` from `from` to `to`, then rests at the end until `until`. It eases over the
     * whole way (starts gently, speeds up, settles): a straight run gets the curve as its timing function, a bent or
     * curved one has its corners timed along the same curve (long legs split so the speed changes smoothly).
     */
    travel(points: [x: number, y: number][], from: number, to: number, until = to + 0.3) {
      const move = ([x, y]: [number, number]) => `transform:translate(${x}px,${y}px)`
      const last = points[points.length - 1]
      const path: [number, number][] = points.length > 2 ? points.flatMap((p, i) => {
        if (!i) return [p]
        const q = points[i - 1], n = Math.max(1, Math.ceil(Math.hypot(p[0] - q[0], p[1] - q[1]) / 40))
        return Array.from({ length: n }, (_, k): [number, number] => [+(q[0] + ((p[0] - q[0]) * (k + 1)) / n).toFixed(1), +(q[1] + ((p[1] - q[1]) * (k + 1)) / n).toFixed(1)])
      }) : points
      const lengths = path.slice(1).map((p, i) => Math.hypot(p[0] - path[i][0], p[1] - path[i][1]))
      const total = lengths.reduce((a, b) => a + b, 0) || 1
      let run = 0
      const stops = path.map((p, i) => {
        if (i) run += lengths[i - 1]
        const at = from + (to - from) * (path.length > 2 ? unease(run / total) : i)
        return [at, p, i === 0 && path.length === 2] as const
      })
      return add([
        [0, `opacity:0;${move(points[0])}`],
        [from - FADE, `opacity:0;${move(points[0])}`],
        ...stops.map(([t, p, eased]): [number, string] => [t, `opacity:1;${move(p)}${eased ? `;animation-timing-function:${EASE}` : ''}`]),
        [until, `opacity:1;${move(last)}`],
        [until + FADE, `opacity:0;${move(last)}`],
        [seconds, `opacity:0;${move(last)}`],
      ])
    },
    /** A line (pathLength 100) that is drawn from `from` to `to`, stays until `until`, and is greyed before. */
    draw: (from: number, to: number, until: number) =>
      add([
        [0, 'opacity:0;stroke-dashoffset:100'],
        [from - 0.05, 'opacity:0;stroke-dashoffset:100'],
        [from, 'opacity:1;stroke-dashoffset:100'],
        [to, 'opacity:1;stroke-dashoffset:0'],
        [until, 'opacity:1;stroke-dashoffset:0'],
        [until + FADE, 'opacity:0;stroke-dashoffset:0'],
        [seconds, 'opacity:0;stroke-dashoffset:0'],
      ]),
    /** Every rule of this timeline, only where motion is welcome and not stopped. */
    css: () => `@media (prefers-reduced-motion: no-preference){${rules.join('')}.dg:has(.dg-stop input:checked) svg *{animation:none}}`,
  }
}

export type Motion = ReturnType<typeof motion>

/** Points along a cubic Bézier curve (SVG "M p0 C p1 p2 p3"), for a token to travel it. */
export function curve(p0: [number, number], p1: [number, number], p2: [number, number], p3: [number, number], steps = 8): [number, number][] {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps, u = 1 - t
    const at = (k: 0 | 1) => +(u * u * u * p0[k] + 3 * u * u * t * p1[k] + 3 * u * t * t * p2[k] + t * t * t * p3[k]).toFixed(1)
    return [at(0), at(1)]
  })
}

/** The part of the straight line a → b that a token (26 high) can travel without touching what is above or below. */
export function between(a: [number, number], b: [number, number], clear = 15): [number, number][] {
  const dy = Math.sign(b[1] - a[1]) * clear
  return [a[1] + dy, b[1] - dy].map((y) => [+(a[0] + ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1])).toFixed(1), y])
}
