// const client = new Anthropic()

/** Send money. A person approves every call. */
const wire = ({ to, amount }) => `sent ${amount} to ${to}`

const tools = [{
  name: "wire",
  description: "Send money. A person approves every call.",
  input_schema: {
    type: "object",
    properties: { to: { type: "string" }, amount: { type: "integer" } },
    required: ["to", "amount"],
  },
}]
const guarded = new Set(["wire"])

async function ask(prompt) {
  const messages = [{ role: "user", content: prompt }]
  while (true) {
    const reply = await client.messages.create({ model: "mock", max_tokens: 1024, tools, messages })
    messages.push({ role: "assistant", content: reply.content })
    if (reply.stop_reason !== "tool_use") {
      return reply.content.filter((b) => b.type === "text").map((b) => b.text).join("")
    }
    const results = []
    for (const call of reply.content.filter((b) => b.type === "tool_use")) {
      // approve() is your own UI; forget this check and the tool just runs
      const ok = !guarded.has(call.name) || (await approve(call.name, call.input))
      results.push({ type: "tool_result", tool_use_id: call.id, content: ok ? wire(call.input) : "a person said no" })
    }
    messages.push({ role: "user", content: results })
  }
}

// nothing stops other code from calling wire({ to: "bob", amount: 100 }) directly
console.log(await ask("wire 100 to 'bob'"))
