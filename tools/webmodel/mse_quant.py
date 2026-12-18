"""MLC convert_weight with a better q4f16_1 quantizer, same on-disk format (so WebLLM's prebuilt libs still work).
Stock q4f16_1: per group of 32, scale = max|w|/7, codes round(w/scale)+7 clipped to 0..14 (code 15 is never used).
Here: per group, search scale = max|w|·a/7 over a grid and allow code 15 (the dequant (q-7)·s supports it), keeping the
scale with the least squared error. MSE_GRID=1 reproduces stock byte-for-byte (the test for the packing).
  python tools/webmodel/mse_quant.py ./tin-0.8b --quantization q4f16_1 --device cpu -o ./tin-0.8b-q4f16_1-mse-MLC"""
import os, sys
import numpy as np
import tvm
from mlc_llm.quantization.group_quantization import GroupQuantize

GRID = int(os.environ.get("MSE_GRID", "20"))
ALPHAS = np.array([1.0]) if GRID == 1 else np.linspace(0.62, 1.0, GRID)

def _to_tvm(a, device):
    mk = getattr(tvm.runtime, "tensor", None) or tvm.nd.array
    return mk(a, device=device)

def quantize_np(w: np.ndarray, gs=32, max_int=7, imp=None):
    n, k = w.shape; assert k % gs == 0
    imp = None if imp is None else imp.astype(np.float32).reshape(1, k // gs, gs)
    wf = w.astype(np.float16)
    g = wf.reshape(n, k // gs, gs); g32 = g.astype(np.float32)
    maxabs = np.abs(g).max(-1, keepdims=True)                      # f16, like the TE code
    hi = 14 if GRID == 1 else 15
    best_s, best_q, best_e = None, None, None
    for a in ALPHAS:
        s = ((maxabs.astype(np.float32) * a).astype(np.float16) / np.float16(max_int)).astype(np.float16) if a != 1.0 \
            else (maxabs / np.float16(max_int)).astype(np.float16)
        with np.errstate(divide="ignore", invalid="ignore"):
            # f16 arithmetic, emulated in f32 (numpy's f16 math is slow): each op rounds to f16 like the TE kernel
            q = np.rint(((g32 / s.astype(np.float32)).astype(np.float16).astype(np.float32) + max_int).astype(np.float16).astype(np.float32))
        q = np.nan_to_num(q, nan=max_int)
        q = np.clip(q, 0, hi)
        if GRID == 1: return pack(q, s, n, k, gs)
        e = (((q - max_int) * s.astype(np.float32)) - g32) ** 2
        if imp is not None: e = e * imp                            # activation-weighted: errors on busy inputs cost more
        e = e.sum(-1, keepdims=True)
        if best_e is None: best_s, best_q, best_e = s, q, e
        else:
            m = e < best_e
            best_e = np.where(m, e, best_e); best_s = np.where(m, s, best_s); best_q = np.where(m, q, best_q)
    return pack(best_q, best_s, n, k, gs)

def pack(q, s, n, k, gs):
    q = q.reshape(n, k).astype(np.uint32).reshape(n, k // 8, 8)
    packed = np.zeros((n, k // 8), dtype=np.uint32)
    for r in range(8): packed |= q[:, :, r] << np.uint32(4 * r)
    return packed, s.reshape(n, k // gs).astype(np.float16)

def quantize_weight(self, weight, axis=-1, output_transpose=False):
    assert self.name == "q4f16_1" and self.group_size == 32 and not output_transpose
    w = weight.numpy(); shape = w.shape; axis = axis if axis >= 0 else len(shape) + axis
    assert axis == len(shape) - 1 and len(shape) == 2, (shape, axis)
    imp = importance(shape[1])
    outs_q, outs_s = [], []
    for i in range(0, shape[0], 4096):                              # rows in chunks: the embedding is 248k rows
        pq, ps = quantize_np(w[i:i + 4096], imp=imp); outs_q.append(pq); outs_s.append(ps)
    dev = weight.device
    return [_to_tvm(np.concatenate(outs_q), dev), _to_tvm(np.concatenate(outs_s), dev)]

# CALIB=calib.npz (tools/webmodel/calib.py): E[x²] per input channel of each HF Linear. The loader tells us which HF
# tensors the parameter being quantized came from (fused q/k/v and gate/up share their input, so one vector serves).
CALIB = np.load(os.environ["CALIB"]) if os.environ.get("CALIB") else None
CUR = {"torch": []}
def importance(k):
    if CALIB is None: return None
    for t in CUR["torch"]:
        key = "lm_head" if t.endswith("embed_tokens.weight") else t.removesuffix(".weight")
        if key in CALIB.files and CALIB[key].shape[0] == k:
            v = CALIB[key].astype(np.float64); v = v / v.mean()
            if key == "lm_head": v = 0.5 * v + 0.5                 # the table is also a lookup: keep half uniform
            return np.maximum(v, 1e-3)
    print("[mse_quant] no calibration for", CUR["torch"], flush=True)
    return None
if CALIB is not None:
    from mlc_llm.loader.huggingface_loader import HuggingFaceLoader
    _orig = HuggingFaceLoader._load_or_quantize
    def _load_or_quantize(self, mlc_name, param, device):
        CUR["torch"] = list(self.extern_param_map.param_map.get(mlc_name, []))
        return _orig(self, mlc_name, param, device)
    HuggingFaceLoader._load_or_quantize = _load_or_quantize

GroupQuantize.quantize_weight = quantize_weight
from mlc_llm.cli import convert_weight
convert_weight.main(sys.argv[1:])
