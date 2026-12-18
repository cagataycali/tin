// gemini.stream: the reply came as more than one streamed piece (one § each, before the first check line).
// gemini.tool_choice_named: with toolChoice: weather only the weather tool ran (the tools print "called <name>").
export default function (out) {
  const marks = (out.split('\nok ')[0].match(/§/g) ?? []).length
  const named = /begin named\n([\s\S]*?)end named/.exec(out)?.[1] ?? ''
  return [
    [marks > 1, 'gemini.stream', `pieces=${marks}`],
    [named.includes('called weather') && !named.includes('called add'), 'gemini.tool_choice_named', JSON.stringify(named.slice(0, 200))],
  ]
}
