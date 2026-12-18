#!/bin/bash
# waits for the image pull, then serves Cosmos3-Edge (generator + reasoner) with vLLM-Omni on :8460
cd ~/cosmos-tin
docker rm -f cosmos-omni >/dev/null 2>&1
docker run -d --name cosmos-omni --runtime nvidia --gpus all --ipc host -p 8460:8460 \
  -v $HOME/cosmos-tin/models:/models:ro -v $HOME/cosmos-tin/cache:/root/.cache \
  -e VLLM_USE_FLASHINFER_SAMPLER=0 --env-file $HOME/cosmos-tin/.docker.env \
  vllm/vllm-omni:cosmos3 \
  vllm serve /models/Cosmos3-Edge --omni --served-model-name cosmos3-edge --host 0.0.0.0 --port 8460 --init-timeout 1800
echo started $(date -u)
