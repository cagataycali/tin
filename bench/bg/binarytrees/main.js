// Binary trees: allocate and free many small trees (the benchmarks-game shape).

function make(depth) {
  // null is the empty tree
  if (depth === 0) return { left: null, right: null }
  return { left: make(depth - 1), right: make(depth - 1) }
}

function check(t) {
  if (t === null) return 0
  return 1 + check(t.left) + check(t.right)
}

const maxDepth = Math.max(6, +(process.argv[2] ?? 10))
const stretch = maxDepth + 1
console.log(`stretch tree of depth ${stretch}\t check: ${check(make(stretch))}`)
const longLived = make(maxDepth)
for (let depth = 4; depth <= maxDepth; depth += 2) {
  const iterations = 1 << (maxDepth - depth + 4)
  let total = 0
  for (let i = 0; i < iterations; i++) total += check(make(depth))
  console.log(`${iterations}\t trees of depth ${depth}\t check: ${total}`)
}
console.log(`long lived tree of depth ${maxDepth}\t check: ${check(longLived)}`)
