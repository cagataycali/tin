#!/bin/bash
# Cosmos3-Edge REASONER (text+image+video -> text) with plain vLLM from the same image, :8461
docker rm -f cosmos-reason >/dev/null 2>&1
docker run -d --name cosmos-reason --runtime nvidia --gpus all --ipc host -p 8461:8461 \
  -v $HOME/cosmos-tin/models:/models:ro -v $HOME/cosmos-tin/cache:/root/.cache \
  -e VLLM_USE_FLASHINFER_SAMPLER=0 --env-file $HOME/cosmos-tin/.docker.env \
  vllm/vllm-omni:cosmos3 \
  vllm serve /models/Cosmos3-Edge --served-model-name cosmos3-edge-reasoner --host 0.0.0.0 --port 8461 \
    --gpu-memory-utilization 0.25 --kv-cache-memory-bytes 6G --max-model-len 16384 --reasoning-parser qwen3 --trust-remote-code \
    --allowed-local-media-path / --limit-mm-per-prompt "{\"video\": 1, \"image\": 4}" \
    --media-io-kwargs "{\"video\": {\"num_frames\": 64}}" --enable-auto-tool-choice --tool-call-parser qwen3_coder
