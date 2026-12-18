#!/bin/bash
# Cosmos3-Edge-Policy-DROID as an OpenPI policy server (websocket /v1/realtime/robot/openpi) with vLLM-Omni, :8462
docker rm -f cosmos-policy >/dev/null 2>&1
docker run -d --name cosmos-policy --runtime nvidia --gpus all --ipc host -p 8462:8462 \
  -v $HOME/cosmos-tin/models:/models:ro -v $HOME/cosmos-tin/cache:/root/.cache \
  -v $HOME/cosmos-tin/cosmos-framework:/cf:ro -e PYTHONPATH=/cf -e VLLM_USE_FLASHINFER_SAMPLER=0 --env-file $HOME/cosmos-tin/.docker.env \
  cosmos-policy-img \
  vllm serve /models/Cosmos3-Edge-Policy-DROID --omni --served-model-name cosmos3-edge-policy-droid --host 0.0.0.0 --port 8462 \
    --init-timeout 1800 --deploy-config /usr/local/lib/python3.12/dist-packages/vllm_omni/deploy/cosmos3_policy_droid.yaml
