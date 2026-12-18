# /// script
# requires-python = ">=3.11"
# dependencies = ["huggingface_hub>=1.0", "jinja2", "transformers", "tokenizers"]
# ///
"""Run the Tin model evals (evals/run.py in the model's own repository, TIN_MODEL_DIR) with a WebLLM backend
(tools/webmodel/bridge.mjs on :8797).
Prompts come from the same HF chat template as the MLX run (Backend.prompt), only _complete differs.
  uv run tools/webmodel/webeval.py --model cagataydev/tin-0.8b --sections identity,write,agent --limit 40 --agent-n 10 --tag web-0.8b"""
import json, os, sys, urllib.request
EV = os.path.expanduser(os.environ["TIN_MODEL_DIR"])
sys.path[:0] = [EV + "/lib", EV + "/evals"]
import loopl_eval_lib as L
class WebBackend(L.Backend):
    def __init__(self, model, kind, max_new, think="empty"):
        from transformers import AutoTokenizer
        self.kind, self.max_new, self.think, self.unclosed, self.opened = "webllm", max_new, think, 0, 0
        self.tok = AutoTokenizer.from_pretrained(model); self.tps = []
    def _complete(self, text):
        req = urllib.request.Request(os.environ.get("BRIDGE", "http://127.0.0.1:8797/complete"),
                                     json.dumps({"prompt": text, "max_tokens": self.max_new}).encode(), {"content-type": "application/json"})
        r = json.load(urllib.request.urlopen(req, timeout=900))
        if "error" in r: raise RuntimeError(r["error"])
        self.tps.append(r["usage"].get("extra", {}).get("decode_tokens_per_s"))
        return r["text"].replace("<|im_end|>", "").strip()
import run
run.Backend = WebBackend
if "--backend" not in sys.argv: sys.argv += ["--backend", "transformers"]  # label only; WebBackend ignores it
run.main()
