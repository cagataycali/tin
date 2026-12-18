// The JavaScript side of the chapter's examples.
export function hypot(a, b) {
  return Math.hypot(a, b)
}

export function corners(sides, radius) {
  const points = []
  for (let i = 0; i < sides; i++) {
    const t = (2 * Math.PI * i) / sides
    points.push({ x: Math.round(radius * Math.cos(t) * 100) / 100, y: Math.round(radius * Math.sin(t) * 100) / 100 })
  }
  return points
}

export async function slowUpper(s) {
  await new Promise((r) => setTimeout(r, 5))
  return s.toUpperCase()
}

export function root(n) {
  if (n < 0) throw new Error(`no real square root of ${n}`)
  return Math.sqrt(n)
}

export function sides(name) {
  return { triangle: 3, square: 4 }[name] ?? 'many'
}
