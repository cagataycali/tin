const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function brew(drink, wait) {
  await sleep(wait)
  return `${drink} is ready`
}

const t0 = performance.now()
const tea = brew("tea", 200)
const coffee = brew("coffee", 300)
console.log(await tea)
console.log(await coffee)
console.log(performance.now() - t0 < 500 ? "both in parallel" : "one after another")
