// const client = new Anthropic()

const tools = [{
  name: "add",
  description: "Add two integers.",
  input_schema: {
    type: "object",
    properties: { a: { type: "integer" }, b: { type: "integer" } },
    required: ["a", "b"],
  },
}]
const run = { add: ({ a, b }) => a + b }

async function ask(prompt) {
  const messages = [{ role: "user", content: prompt }]
  while (true) {
    const reply = await client.messages.create({
      model: "mock", max_tokens: 1024, tools, messages,
      system: "Use the tools for every calculation.",
    })
    messages.push({ role: "assistant", content: reply.content })
    if (reply.stop_reason !== "tool_use") {
      return reply.content.filter((b) => b.type === "text").map((b) => b.text).join("")
    }
    const results = reply.content.filter((b) => b.type === "tool_use").map((call) => ({
      type: "tool_result", tool_use_id: call.id, content: JSON.stringify(run[call.name](call.input)),
    }))
    messages.push({ role: "user", content: results })
  }
}

console.log(await ask("please add 19 and 23"))
