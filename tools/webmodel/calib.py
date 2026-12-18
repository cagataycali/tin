"""Per-input-channel activation energy E[x²] for every Linear (and lm_head) of a tin model, for mse_quant.py's
activation-weighted scale search. Calibration text: a family-stratified sample of the TRAINING set (not the evals).
  python tools/webmodel/calib.py ./tin-0.8b <train.jsonl> calib-0.8b.npz [n=128] [maxlen=1024]"""
import json, random, sys, collections
import numpy as np, torch
from transformers import AutoTokenizer, AutoModelForImageTextToText
src, data, out = sys.argv[1:4]; N = int(sys.argv[4]) if len(sys.argv) > 4 else 128; L = int(sys.argv[5]) if len(sys.argv) > 5 else 1024
rows = [json.loads(l) for l in open(data)]
by = collections.defaultdict(list)
for r in rows: by[r["family"]].append(r)
random.seed(0); pick = []
while len(pick) < N:
    for f in sorted(by):
        if by[f] and len(pick) < N: pick.append(by[f].pop(random.randrange(len(by[f]))))
tok = AutoTokenizer.from_pretrained(src)
dev = "mps" if torch.backends.mps.is_available() else "cpu"
model = AutoModelForImageTextToText.from_pretrained(src, dtype=torch.float32).to(dev).eval()
acc, cnt = {}, {}
def hook(name):
    def f(_m, inp):
        x = inp[0].detach().float().reshape(-1, inp[0].shape[-1])
        acc[name] = acc.get(name, 0) + (x * x).sum(0).cpu().double().numpy(); cnt[name] = cnt.get(name, 0) + x.shape[0]
    return f
for n, m in model.named_modules():
    if isinstance(m, torch.nn.Linear) and ".visual." not in n and not n.startswith("model.visual"): m.register_forward_pre_hook(hook(n))
with torch.no_grad():
    for i, r in enumerate(pick):
        text = tok.apply_chat_template(r["messages"], tools=r.get("tools") or None, tokenize=False)
        ids = tok(text, return_tensors="pt", add_special_tokens=False).input_ids[:, :L].to(dev)
        model(input_ids=ids)
        if i % 16 == 0: print("calib", i, ids.shape[1], flush=True)
np.savez(out, **{k: (acc[k] / cnt[k]).astype(np.float32) for k in acc})
print("saved", len(acc), "modules ->", out, "families", collections.Counter(r["family"] for r in pick))
