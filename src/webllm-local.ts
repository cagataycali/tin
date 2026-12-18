// The Tin model inside a browser tab: `model: "tin:0.8b"` answered on the tab's GPU (WebGPU, WebLLM), no server.
//
// The agent keeps talking to it through the same openai provider as `tin` on the CLI (mlx_lm.server): this file is
// a `fetch` that answers POST …/chat/completions in the tab. It renders the prompt with Qwen3.5's own chat template
// (the one the model was trained on, thinking off), runs a raw completion, streams the text back as SSE and turns the
// model's <tool_call><function=…> blocks into OpenAI tool_calls, as mlx_lm.server does. No Node built-ins.

/** An OpenAI-format message, as std/models/openai.tin sends it. */
export interface OaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string | null | { type: string; text?: string }[]
  tool_calls?: { id?: string; type?: string; function: { name: string; arguments: string | Record<string, unknown> } }[]
  tool_call_id?: string
}
export interface OaTool { type?: string; function: { name: string; description?: string; parameters?: any } }

/** Python's json.dumps (ensure_ascii=False, separators ", " / ": "): what the template's `tojson` writes. */
export function pyJson(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v)
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (Array.isArray(v)) return '[' + v.map(pyJson).join(', ') + ']'
  return '{' + Object.entries(v as Record<string, unknown>).map(([k, x]) => JSON.stringify(k) + ': ' + pyJson(x)).join(', ') + '}'
}

const text = (c: OaMessage['content']): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? '').join('') : ''

const TOOLS_HEAD = '# Tools\n\nYou have access to the following functions:\n\n<tools>'
const TOOLS_TAIL = '\n</tools>\n\nIf you choose to call a function ONLY reply in the following format with NO suffix:\n\n<tool_call>\n<function=example_function_name>\n<parameter=example_parameter_1>\nvalue_1\n</parameter>\n<parameter=example_parameter_2>\nThis is the value for the second parameter\nthat can span\nmultiple lines\n</parameter>\n</function>\n</tool_call>\n\n<IMPORTANT>\nReminder:\n- Function calls MUST follow the specified format: an inner <function=...></function> block must be nested within <tool_call></tool_call> XML tags\n- Required parameters MUST be specified\n- You may provide optional reasoning for your function call in natural language BEFORE the function call, but NOT after\n- If there is no function call available, answer the question like normal with your current knowledge and do not tell the user about function calls\n</IMPORTANT>'

/** Qwen3.5's chat template (tin models' chat_template.jinja) with add_generation_prompt and thinking off. */
export function renderQwen35(messages: OaMessage[], tools: OaTool[] = []): string {
  if (!messages.length) throw new Error('No messages provided.')
  let out = ''
  const sys = messages[0].role === 'system' ? text(messages[0].content).trim() : undefined
  if (tools.length) {
    out += '<|im_start|>system\n' + TOOLS_HEAD + tools.map((t) => '\n' + pyJson(t)).join('') + TOOLS_TAIL
    if (sys) out += '\n\n' + sys
    out += '<|im_end|>\n'
  } else if (sys !== undefined) out += '<|im_start|>system\n' + sys + '<|im_end|>\n'
  // the last real user query: assistant turns after it keep their (empty) think block
  let lastQuery = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'user') continue
    const c = text(m.content).trim()
    if (!(c.startsWith('<tool_response>') && c.endsWith('</tool_response>'))) { lastQuery = i; break }
  }
  if (lastQuery < 0) throw new Error('No user query found in messages.')
  messages.forEach((m, i) => {
    let content = text(m.content).trim()
    if (m.role === 'system') { if (i) throw new Error('System message must be at the beginning.'); return }
    if (m.role === 'user') { out += '<|im_start|>user\n' + content + '<|im_end|>\n'; return }
    if (m.role === 'assistant') {
      let reasoning = ''
      if (content.includes('</think>')) {
        reasoning = content.split('</think>')[0].replace(/\n+$/, '').split('<think>').pop()!.replace(/^\n+/, '')
        content = content.split('</think>').pop()!.replace(/^\n+/, '')
      }
      reasoning = reasoning.trim()
      out += i > lastQuery ? '<|im_start|>assistant\n<think>\n' + reasoning + '\n</think>\n\n' + content : '<|im_start|>assistant\n' + content
      ;(m.tool_calls ?? []).forEach((tc, k) => {
        const f = tc.function
        out += k ? '\n<tool_call>\n<function=' + f.name + '>\n' : (content.trim() ? '\n\n' : '') + '<tool_call>\n<function=' + f.name + '>\n'
        const args = typeof f.arguments === 'string' ? (f.arguments ? JSON.parse(f.arguments) : {}) : f.arguments ?? {}
        for (const [name, v] of Object.entries(args)) {
          out += '<parameter=' + name + '>\n' + (v !== null && typeof v === 'object' ? pyJson(v) : pyString(v)) + '\n</parameter>\n'
        }
        out += '</function>\n</tool_call>'
      })
      out += '<|im_end|>\n'
      return
    }
    // tool results: consecutive ones share one user turn
    if (messages[i - 1]?.role !== 'tool') out += '<|im_start|>user'
    out += '\n<tool_response>\n' + content + '\n</tool_response>'
    if (i === messages.length - 1 || messages[i + 1].role !== 'tool') out += '<|im_end|>\n'
  })
  return out + '<|im_start|>assistant\n<think>\n\n</think>\n\n'
}

/** jinja's `|string` of a scalar: Python's str(). */
const pyString = (v: unknown): string => (v === true ? 'True' : v === false ? 'False' : v === null || v === undefined ? 'None' : String(v))

export interface ParsedCall { name: string; arguments: Record<string, unknown> }

/** Split a reply into its text and its <tool_call><function=…> calls. Values are typed from the tool's schema. */
export function parseQwen35Calls(reply: string, tools: OaTool[] = []): { content: string; calls: ParsedCall[] } {
  const at = reply.indexOf('<tool_call>')
  const content = (at < 0 ? reply : reply.slice(0, at)).replace(/\s+$/, '')
  const calls: ParsedCall[] = []
  if (at < 0) return { content, calls }
  for (const block of reply.slice(at).matchAll(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g)) {
    const fn = /<function=([^>\n]+)>([\s\S]*?)(?:<\/function>|$)/.exec(block[1])
    if (!fn) continue
    const name = fn[1].trim()
    const props = tools.find((t) => t.function.name === name)?.function.parameters?.properties ?? {}
    const args: Record<string, unknown> = {}
    for (const p of fn[2].matchAll(/<parameter=([^>\n]+)>\n?([\s\S]*?)\n?<\/parameter>/g)) {
      const key = p[1].trim(), raw = p[2]
      const type = props[key]?.type
      if (type === 'string' || type === undefined && !/^[\[{\d"tfn-]/.test(raw.trim())) { args[key] = raw; continue }
      try { args[key] = JSON.parse(raw.trim()) } catch { args[key] = raw }
    }
    calls.push({ name, arguments: args })
  }
  return { content, calls }
}

/** The part of a WebLLM MLCEngine this uses. */
export interface CompletionEngine {
  completions: { create(req: Record<string, unknown>): Promise<AsyncIterable<any>> }
}

/**
 * A `fetch` that answers OpenAI Chat Completions with an in-tab engine. Give it to tinLocalChat (the `tin` provider):
 * everything else (tools, history, typed answers) is the same code path as the CLI. `engine` gets the request's model
 * (the CLI build id, e.g. cagataydev/tin-0.8b-4bit) and returns the engine for that size.
 */
export function webllmFetch(engine: (model: string) => Promise<CompletionEngine>): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    const tools: OaTool[] = req.tools ?? []
    const prompt = renderQwen35(req.messages ?? [], tools)
    const eng = await engine(String(req.model ?? ''))
    const stream = await eng.completions.create({
      prompt, stream: true, stream_options: { include_usage: true },
      // a limit only when the request has one: the engine otherwise writes until the model stops or its context is full
      ...(req.max_tokens ? { max_tokens: req.max_tokens } : {}), temperature: req.temperature ?? 0.7, top_p: req.top_p ?? 0.8,
    })
    const enc = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        const send = (o: unknown) => ctrl.enqueue(enc.encode('data: ' + JSON.stringify(o) + '\n\n'))
        // finish stays empty if the engine never says why it stopped: the provider then fails the request
        let all = '', sent = 0, finish = '', usage: any
        try {
          for await (const ch of stream) {
            if (ch.usage) usage = ch.usage
            const c = ch.choices?.[0]
            if (!c) continue
            all += c.text ?? ''
            if (c.finish_reason) finish = c.finish_reason
            // stream text up to a tool call; hold back a tail that could be the start of "<tool_call>"
            const stop = all.indexOf('<tool_call>')
            const safe = stop >= 0 ? stop : Math.max(sent, all.length - '<tool_call>'.length)
            if (safe > sent) { send({ choices: [{ index: 0, delta: { content: all.slice(sent, safe) } }] }); sent = safe }
          }
          const { calls } = parseQwen35Calls(all, tools)
          const rest = (all.includes('<tool_call>') ? all.slice(0, all.indexOf('<tool_call>')).replace(/\s+$/, '') : all).slice(sent)
          if (rest) send({ choices: [{ index: 0, delta: { content: rest } }] })
          if (calls.length) {
            send({ choices: [{ index: 0, delta: { tool_calls: calls.map((c, i) => ({ index: i, id: `call_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) } }] })
            // a cut reply stays cut: the agent loop runs none of its calls
            if (finish && finish !== 'length') finish = 'tool_calls'
          }
          send({ choices: [{ index: 0, delta: {}, finish_reason: finish || null }] })
          if (usage) send({ choices: [], usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens } })
          ctrl.enqueue(enc.encode('data: [DONE]\n\n'))
          ctrl.close()
        } catch (e) { ctrl.error(e) }
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
}
