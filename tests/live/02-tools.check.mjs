// Parallel calls: both weather calls should come from one model turn (2 turns in all).
// gpt-oss on OpenAI-compatible servers returns one tool call per turn even with
// parallel_tool_calls: true (checked by hand), so there the one-turn check is a model limit.
const oneCallPerTurn = /gpt-oss/
export default (out, target) => {
  const calls = out.split('\n').filter((l) => l.startsWith('call Par weather')).length
  const turns = Number(/partuns (\d+)/.exec(out)?.[1] ?? 0)
  const failed = /result Primes prime false/.test(out)
  const oneTurn = turns === 2 ? true : oneCallPerTurn.test(target.model) && turns === calls + 1 ? 'skip' : false
  return [
    [calls === 2, 'tools.parallel.calls', `calls=${calls}`],
    [oneTurn, 'tools.parallel.one-turn', `turns=${turns}, calls=${calls} (2 turns = both calls in one turn)`],
    [failed, 'tools.panic-is-tool-error', 'the panicking tool was not reported as a failed tool result'],
  ]
}
