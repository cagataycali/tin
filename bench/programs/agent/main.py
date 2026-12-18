# Agent-loop overhead: N prompts, each one model call -> one tool call -> one model call.
# A hand-written loop with the same steps as Tin's runtime and its offline "mock" model:
# the model reads numbers from the prompt, asks for a tool by name with JSON input,
# the loop runs the tool and sends the result back, the model answers with text.
import json
import re

TOOLS = {
    "add": {
        "fn": lambda a, b: a + b,
        "schema": {"type": "object", "properties": {"a": {"type": "integer"}, "b": {"type": "integer"}}, "required": ["a", "b"]},
    }
}
NUM = re.compile(r"-?\d+(\.\d+)?")


def mock_model(messages, tools):
    last = messages[-1]["content"]
    results = [b for b in last if b["type"] == "tool_result"]
    if results:
        return {"content": [{"type": "text", "text": "mock: " + "; ".join(r["text"] for r in results)}], "stop": "end"}
    prompt = "\n".join(b["text"] for b in last if b["type"] == "text")
    named = [name for name in tools if name in prompt.lower()] or list(tools)[:1]
    nums = [float(m.group(0)) for m in NUM.finditer(prompt)]
    calls = []
    for i, name in enumerate(named):
        schema = tools[name]["schema"]
        args = {k: round(nums.pop(0)) if nums else 0 for k in schema["required"]}
        calls.append({"type": "tool_use", "id": f"mock_{i}", "name": name, "input": args})
    return {"content": calls, "stop": "tool_use"}


def run_agent(history, prompt, max_turns=20):
    history.append({"role": "user", "content": [{"type": "text", "text": prompt}]})
    for _ in range(max_turns):
        reply = mock_model(history, TOOLS)
        history.append({"role": "assistant", "content": reply["content"]})
        if reply["stop"] != "tool_use":
            return "".join(b["text"] for b in reply["content"] if b["type"] == "text")
        results = []
        for call in reply["content"]:
            args = json.loads(json.dumps(call["input"]))  # the wire format
            out = TOOLS[call["name"]]["fn"](**args)
            results.append({"type": "tool_result", "id": call["id"], "text": json.dumps(out)})
        history.append({"role": "user", "content": results})
    raise RuntimeError("did not finish")


n = 50000
total = 0
for i in range(n):
    history = []
    reply = run_agent(history, f"add {i} and 1")
    total += int(reply[6:])
print(f"{n} agent runs, {n} tool calls, checksum {total}")
