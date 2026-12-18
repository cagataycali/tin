const between = (out, tag) => /<x>([\s\S]*?)<\/x>/.exec(out.replace(new RegExp(tag, 'g'), 'x'))?.[1] ?? ''
const models = (s) => [...s.matchAll(/^model (\S*) (\d+)$/gm)].map((m) => ({ id: m[1], status: Number(m[2]) }))
const short = (m) => m.slice(m.indexOf(':') + 1)

export default (out, target) => {
  const all = models(out)
  const first = all[0]
  const second = models(between(out, 'second'))
  const math = models(between(out, 'math'))
  const poem = models(between(out, 'poem'))
  const m1 = short(target.model), m2 = short(target.model2 || target.model)
  // the classifier call is the first request of each question; the answer comes after it
  const answeredBy = (calls) => calls.slice(1).map((c) => c.id)
  const distinct = m1 !== m2
  return [
    [first?.id === 'no-such-model-tin-live' && first.status >= 400, 'route.fallback.tried-broken-first', JSON.stringify(first)],
    [second.length > 0 && second[0].id !== 'no-such-model-tin-live', 'route.fallback.healthy-first-next-time', JSON.stringify(second)],
    [math.length >= 2 && math[0].id.includes(m1), 'route.classifier-asked', JSON.stringify(math)],
    [distinct ? (answeredBy(math).every((id) => id.includes(m2)) ? true : false) : 'skip', 'route.math.picked', distinct ? JSON.stringify(math) : 'no second model (set TIN_LIVE_<P>_MODEL2)'],
    [distinct ? (answeredBy(poem).every((id) => id.includes(m1) && !id.includes(m2)) ? true : false) : 'skip', 'route.poem.picked', distinct ? JSON.stringify(poem) : 'no second model'],
    [/allbroken: Failed\(.*no-such-model-tin-live.*no-such-model-tin-live/s.test(out) || /allbroken: Failed/.test(out), 'route.all-broken.lists', /allbroken: .*/.exec(out)?.[0] ?? 'none'],
  ]
}
