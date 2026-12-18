# /// script
# requires-python = ">=3.11"
# dependencies = ["transformers", "jinja2", "tokenizers"]
# ///
"""Expected prompts for src/webllm-local.ts renderQwen35, from the model's own chat template (HF apply_chat_template).
  uv run tools/webmodel/gen_template_fixtures.py <dir with tin-0.8b> > tests/fixtures/qwen35-template.json"""
import json, sys
from transformers import AutoTokenizer
tok = AutoTokenizer.from_pretrained(sys.argv[1])
T = [{"type": "function", "function": {"name": "add", "description": "Add two numbers. Ünïcode ok.", "parameters": {"type": "object", "properties": {"a": {"type": "integer"}, "b": {"type": "number"}}, "required": ["a", "b"]}}},
     {"type": "function", "function": {"name": "shell", "description": "Run a shell command", "parameters": {"type": "object", "properties": {"cmd": {"type": "string", "description": "the command"}, "env": {"type": "object"}}, "required": ["cmd"]}}}]
cases = {
 "user-only": ([{"role": "user", "content": "Who are you?"}], None),
 "system": ([{"role": "system", "content": "You are Tin.\n"}, {"role": "user", "content": "  hi  "}], None),
 "tools-no-system": ([{"role": "user", "content": "add 2 and 3"}], T),
 "tools-system": ([{"role": "system", "content": "Be brief."}, {"role": "user", "content": "add 2 and 3"}], T),
 "tool-round": ([{"role": "system", "content": "S"}, {"role": "user", "content": "add 2 and 3, then ls"},
   {"role": "assistant", "content": "", "tool_calls": [{"id": "c0", "type": "function", "function": {"name": "add", "arguments": {"a": 2, "b": 3.5}}},
                                                        {"id": "c1", "type": "function", "function": {"name": "shell", "arguments": {"cmd": "ls -la", "env": {"X": "1"}}}}]},
   {"role": "tool", "tool_call_id": "c0", "content": "5.5"}, {"role": "tool", "tool_call_id": "c1", "content": "a.tin\nb.tin"}], T),
 "multi-turn": ([{"role": "user", "content": "one"}, {"role": "assistant", "content": "first answer"}, {"role": "user", "content": "two"},
   {"role": "assistant", "content": "Let me add.", "tool_calls": [{"id": "c0", "type": "function", "function": {"name": "add", "arguments": {"a": 1, "b": True}}}]},
   {"role": "tool", "content": "2"}], T),
}
out = {}
for k, (msgs, tools) in cases.items():
    out[k] = {"messages": msgs, "tools": tools or [], "prompt": tok.apply_chat_template(msgs, tools=tools, tokenize=False, add_generation_prompt=True, enable_thinking=False)}
print(json.dumps(out, ensure_ascii=False, indent=1))
