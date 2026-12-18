#!/bin/sh
# Convert cagataydev/tin-<size> (bf16, qwen3_5) to MLC q4f16_1 weights for WebLLM.
# Usage: tools/webmodel/convert.sh 0.8b [workdir]   (needs uv; HF_TOKEN only for the upload step)
# Only weights are converted: the browser uses WebLLM's prebuilt Qwen3.5 WebGPU library (same architecture).
set -eu
SIZE=${1:-0.8b}; W=${2:-${TMPDIR:-/tmp}/tin-webmodel}; mkdir -p "$W"; cd "$W"
[ -d .venv ] || { uv venv -q -p 3.12 .venv; . .venv/bin/activate
  uv pip install -q --pre -f https://mlc.ai/wheels mlc-llm-nightly-cpu mlc-ai-nightly-cpu "apache-tvm-ffi==0.1.13" \
    psutil fastapi uvicorn shortuuid requests tqdm safetensors transformers huggingface_hub; }
. .venv/bin/activate; SP=.venv/lib/python3.12/site-packages
# 1) the macOS wheels ship dylibs whose signature macOS rejects (SIGKILL on import): re-sign ad hoc.
find $SP/tvm $SP/mlc_llm $SP/tvm_ffi \( -name '*.dylib' -o -name '*.so' \) ! -path '*dSYM*' -exec codesign --force -s - {} \; 2>/dev/null
# 2) nightly mismatches (mlc-llm 0.26.dev6 vs mlc-ai 0.26.dev246), harmless for weight conversion:
sed -i '' 's/@T.prim_func(s_tir=True)$/@T.prim_func(s_tir=True, check_well_formed=False)/' $SP/mlc_llm/nn/rnn_state.py
sed -i '' 's/dtype=mlc_param.dtype)/dtype=str(mlc_param.dtype))/' $SP/mlc_llm/model/qwen35/qwen35_loader.py
[ -f tin-$SIZE/model.safetensors.index.json ] || hf download cagataydev/tin-$SIZE --local-dir tin-$SIZE
OUT=tin-$SIZE-q4f16_1-MLC
python -m mlc_llm convert_weight ./tin-$SIZE --quantization q4f16_1 --device cpu -o ./$OUT
python -m mlc_llm gen_config ./tin-$SIZE --quantization q4f16_1 --conv-template qwen2 --context-window-size 4096 --prefill-chunk-size 1024 -o ./$OUT
# 3) chat template = the one the model was trained on (thinking off) + Qwen3.5 stop ids (the qwen2 template carries Qwen2's).
python - "$OUT/mlc-chat-config.json" <<'P'
import json,sys
p=sys.argv[1]; m=json.load(open(p)); ct=m['conv_template']
ct.update({"name":"tin-qwen3_5","system_message":"","system_template":"<|im_start|>system\n{system_message}<|im_end|>\n",
 "roles":{"user":"<|im_start|>user","assistant":"<|im_start|>assistant\n<think>\n\n</think>\n","tool":"<|im_start|>user"},
 "stop_str":["<|im_end|>","<|endoftext|>"],"stop_token_ids":[248046,248044]})
m['temperature']=0.7; m['top_p']=0.8
json.dump(m,open(p,'w'),indent=2)
P
cp tin-$SIZE/chat_template.jinja $OUT/
echo "converted -> $W/$OUT ; upload: hf upload cagataydev/$OUT ./$OUT ."
