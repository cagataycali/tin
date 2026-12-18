// N agent runs with the AI SDK (generateText + a zod tool), C at a time. Prints how many answers were right.
import { generateText, tool, stepCountIs } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { z } from 'zod'
const N = Number(process.env.N ?? 100), C = Number(process.env.C ?? 1)
const openai = createOpenAI({ baseURL: process.env.OPENAI_BASE_URL, apiKey: process.env.OPENAI_API_KEY })
const tools = { clock: tool({ description: 'The local time in a city (a toy clock).', inputSchema: z.object({ city: z.string() }), execute: async ({ city }) => `12:00 in ${city}` }) }
const worker = async (n) => {
  let ok = 0
  for (let i = 0; i < n; i++) {
    const r = await generateText({ model: openai.chat('mock'), system: 'Answers in text.', prompt: 'what time is it in Paris', tools, stopWhen: stepCountIs(4) })
    if (r.text === 'It is 12:00 in Paris.') ok++
  }
  return ok
}
console.log((await Promise.all(Array.from({ length: C }, () => worker(N / C)))).reduce((a, b) => a + b, 0))
