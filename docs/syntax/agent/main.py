import json
# client = anthropic.Anthropic()

def add(a: int, b: int) -> int:
    return a + b

TOOLS = [{
    "name": "add",
    "description": "Add two integers.",
    "input_schema": {
        "type": "object",
        "properties": {"a": {"type": "integer"}, "b": {"type": "integer"}},
        "required": ["a", "b"],
    },
}]
RUN = {"add": add}

def ask(prompt: str) -> str:
    messages = [{"role": "user", "content": prompt}]
    while True:
        reply = client.messages.create(
            model="mock", max_tokens=1024, tools=TOOLS, messages=messages,
            system="Use the tools for every calculation.")
        messages.append({"role": "assistant", "content": reply.content})
        if reply.stop_reason != "tool_use":
            return "".join(b.text for b in reply.content if b.type == "text")
        results = []
        for call in reply.content:
            if call.type == "tool_use":
                out = RUN[call.name](**call.input)
                results.append({"type": "tool_result", "tool_use_id": call.id, "content": json.dumps(out)})
        messages.append({"role": "user", "content": results})

print(ask("please add 19 and 23"))
