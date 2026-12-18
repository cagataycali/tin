import os,sys
from huggingface_hub import snapshot_download
env=os.path.expanduser("~/cosmos-tin/.hf.env")
for l in open(env) if os.path.exists(env) else []:
    if "=" in l: k,v=l.strip().split("=",1); os.environ[k.replace("export ","")]=v.strip("\"'")
tok=os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN")
repo=sys.argv[1]
p=snapshot_download(repo, local_dir=os.path.expanduser("~/cosmos-tin/models/")+repo.split("/")[1], token=tok, max_workers=8)
print("DONE",p)
