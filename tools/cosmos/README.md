# Serving NVIDIA Cosmos 3 for Tin

Scripts that serve Cosmos3-Edge on a Jetson AGX Thor with Docker (`--runtime nvidia`). Tin talks to them over the
network: `COSMOS_BASE_URL=http://<host>:8461`, `COSMOS_POLICY_URL=ws://<host>:8462`. Everything lives in
`~/cosmos-tin` on the host. Put `HF_TOKEN=…` in `~/cosmos-tin/.docker.env` (the containers read it), and export it in
your shell for the downloads.

1. Download a model: `python3 dl.py nvidia/Cosmos3-Edge` (9.2 GB, needs `huggingface_hub`).
2. Generator (video from text or an image), port 8460: `./serve-omni.sh`.
3. Reasoner (watches a clip and answers), port 8461: `./serve-reason.sh`.
4. Policy (Cosmos3-Edge-Policy-DROID, 9.2 GB: `python3 dl.py nvidia/Cosmos3-Edge-Policy-DROID`): the OpenPI websocket at
   `ws://<host>:8462/v1/realtime/robot/openpi`, port 8462. It needs NVIDIA/cosmos-framework on PYTHONPATH
   (`git clone --depth 1 https://github.com/NVIDIA/cosmos-framework.git ~/cosmos-tin/cosmos-framework`) and two packages
   the image lacks: `docker build -t cosmos-policy-img -f policy.Dockerfile .` then `./serve-policy.sh` (ready in
   ~80 s). Messages are msgpack with OpenPI numpy markers; `probe_policy.py` sends one DROID observation (2 exterior +
   1 wrist RGB 540×640, 7 joint positions, gripper, prompt) and gets a [32, 8] joint-position chunk back (~1.8 s on
   Thor).

The models have their own licences on Hugging Face.
