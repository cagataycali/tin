// Sorting two million random integers with a comparison function passed to the sort.

/** Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits). */
function nextRand(s) {
  const t = 16807 * (s % 127773) - 2836 * Math.floor(s / 127773)
  return t <= 0 ? t + 2147483647 : t
}

let seed = 7
const xs = []
for (let i = 0; i < 2000000; i++) {
  seed = nextRand(seed)
  xs.push(seed)
}
const s = [...xs].sort((a, b) => a - b)
for (let i = 1; i < s.length; i++) {
  if (s[i - 1] > s[i]) throw new Error(`not sorted at ${i}`)
}
let check = 0
for (let i = 0; i < s.length; i += 1000) check = (check + s[i] % 1000) % 1000000
console.log(`${s.length} sorted: first ${s[0]}, median ${s[Math.floor(s.length / 2)]}, last ${s[s.length - 1]}, check ${check}`)
