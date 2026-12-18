// The floor: the same agent loop by hand on fetch (history, the tool's JSON in and out, a second call). No library.
const N = Number(process.env.N ?? 100), C = Number(process.env.C ?? 1)
const url = `${process.env.OPENAI_BASE_URL}/chat/completions`
const tools = [{ type: 'function', function: { name: 'clock', description: 'The local time in a city (a toy clock).', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } } }]
const call = async (messages) => (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: JSON.stringify({ model: 'mock', messages, tools }) })).json()).choices[0].message
const ask = async (prompt) => {
  const messages = [{ role: 'system', content: 'Answers in text.' }, { role: 'user', content: prompt }]
  for (;;) {
    const m = await call(messages)
    messages.push(m)
    if (!m.tool_calls?.length) return m.content
    for (const t of m.tool_calls) messages.push({ role: 'tool', tool_call_id: t.id, content: `12:00 in ${JSON.parse(t.function.arguments).city}` })
  }
}
const worker = async (n) => { let ok = 0; for (let i = 0; i < n; i++) if ((await ask('what time is it in Paris')) === 'It is 12:00 in Paris.') ok++; return ok }
console.log((await Promise.all(Array.from({ length: C }, () => worker(N / C)))).reduce((a, b) => a + b, 0))
