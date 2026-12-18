// N agent runs with the OpenAI Agents SDK (Agent + tool + run), C at a time, over Chat Completions.
import { Agent, run, tool, setDefaultOpenAIClient, setOpenAIAPI, setTracingDisabled } from '@openai/agents'
import OpenAI from 'openai'
import { z } from 'zod'
const N = Number(process.env.N ?? 100), C = Number(process.env.C ?? 1)
setDefaultOpenAIClient(new OpenAI({ baseURL: process.env.OPENAI_BASE_URL, apiKey: process.env.OPENAI_API_KEY }))
setOpenAIAPI('chat_completions')
setTracingDisabled(true)
const clock = tool({ name: 'clock', description: 'The local time in a city (a toy clock).', parameters: z.object({ city: z.string() }), execute: async ({ city }) => `12:00 in ${city}` })
const helper = new Agent({ name: 'Helper', instructions: 'Answers in text.', model: 'mock', tools: [clock] })
const worker = async (n) => {
  let ok = 0
  for (let i = 0; i < n; i++) {
    const r = await run(helper, 'what time is it in Paris')
    if (r.finalOutput === 'It is 12:00 in Paris.') ok++
  }
  return ok
}
console.log((await Promise.all(Array.from({ length: C }, () => worker(N / C)))).reduce((a, b) => a + b, 0))
