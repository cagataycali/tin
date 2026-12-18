# Offline stand-in for the Anthropic Python SDK client (same call shape as client.messages.create),
# with the same behaviour as Tin's model: "mock": it calls the tool the prompt names, filling integer
# parameters from the numbers in the prompt and string parameters from quoted words, then answers
# "mock: <tool results>". Prepended to agent snippets so they run without a network or key.
import re as _re
from types import SimpleNamespace as _NS


def approve(tool, input):  # stand-in for a person saying yes
    return True


class _Messages:
    def create(self, model, max_tokens, tools, messages, system=None):
        last = messages[-1]["content"]
        if isinstance(last, list) and any(b.get("type") == "tool_result" for b in last):
            text = "mock: " + "; ".join(b["content"] for b in last)
            return _NS(content=[_NS(type="text", text=text)], stop_reason="end_turn")
        prompt = last if isinstance(last, str) else " ".join(b.get("text", "") for b in last)
        tool = next((t for t in tools if t["name"].lower() in prompt.lower()), tools[0])
        nums = [int(n) for n in _re.findall(r"-?\d+", prompt)]
        words = _re.findall(r"'([^']*)'", prompt)
        args = {}
        for k in tool["input_schema"]["required"]:
            kind = tool["input_schema"]["properties"][k]["type"]
            args[k] = (nums.pop(0) if nums else 0) if kind == "integer" else (words.pop(0) if words else "")
        return _NS(content=[_NS(type="tool_use", id="mock_0", name=tool["name"], input=args)], stop_reason="tool_use")


client = _NS(messages=_Messages())
