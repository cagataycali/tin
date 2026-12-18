// plain objects; the shape is a convention (or a TypeScript type)
function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

const a = { x: 0.0, y: 0.0 }
const b = { x: 3.0, y: 4.0 }
console.log(`distance ${dist(a, b).toFixed(1)}`)
