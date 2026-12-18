# client = anthropic.Anthropic()

def wire(to: str, amount: int) -> str:
    """Send money. A person approves every call."""
    return f"sent {amount} to {to}"

TOOLS = [{
    "name": "wire",
    "description": "Send money. A person approves every call.",
    "input_schema": {
        "type": "object",
        "properties": {"to": {"type": "string"}, "amount": {"type": "integer"}},
        "required": ["to", "amount"],
    },
}]
GUARDED = {"wire"}

def ask(prompt: str) -> str:
    messages = [{"role": "user", "content": prompt}]
    while True:
        reply = client.messages.create(model="mock", max_tokens=1024, tools=TOOLS, messages=messages)
        messages.append({"role": "assistant", "content": reply.content})
        if reply.stop_reason != "tool_use":
            return "".join(b.text for b in reply.content if b.type == "text")
        results = []
        for call in reply.content:
            if call.type != "tool_use":
                continue
            # approve() is your own UI; forget this check and the tool just runs
            if call.name in GUARDED and not approve(call.name, call.input):
                out = "a person said no"
            else:
                out = wire(**call.input)
            results.append({"type": "tool_result", "tool_use_id": call.id, "content": out})
        messages.append({"role": "user", "content": results})

# nothing stops other code from calling wire("bob", 100) directly
print(ask("wire 100 to 'bob'"))
