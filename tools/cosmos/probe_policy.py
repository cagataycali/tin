import asyncio, time, msgpack, websockets, numpy as np
def nd(a): return {"__ndarray__": True, "data": a.tobytes(), "dtype": a.dtype.str, "shape": list(a.shape)}
def un(o):
    if isinstance(o, dict):
        if o.get("__ndarray__") or o.get(b"__ndarray__"):
            g=lambda k: o.get(k, o.get(k.encode()))
            return np.frombuffer(g("data"), dtype=np.dtype(g("dtype") if isinstance(g("dtype"),str) else g("dtype").decode())).reshape(g("shape"))
        if "nd" in o and "data" in o:
            a=np.frombuffer(o["data"], dtype=np.dtype(o["type"])); return a.reshape(o["shape"]) if o["nd"] else a[0]
        return {k: un(v) for k,v in o.items()}
    return o
async def main():
    async with websockets.connect("ws://localhost:8462/v1/realtime/robot/openpi", max_size=None) as ws:
        meta = un(msgpack.unpackb(await ws.recv(), raw=False)); print("meta", meta)
        img = (np.random.default_rng(0).integers(0,255,(540,640,3))).astype(np.uint8)
        obs = {"observation/exterior_image_1_left": nd(img), "observation/exterior_image_2_left": nd(img), "observation/wrist_image_left": nd(img),
               "observation/joint_position": nd(np.zeros(7, np.float32)), "observation/gripper_position": nd(np.zeros(1, np.float32)),
               "prompt": "put the red cube in the blue bowl", "session_id": "probe"}
        for i in range(3):
            t=time.time(); await ws.send(msgpack.packb(obs, use_bin_type=True)); r = un(msgpack.unpackb(await ws.recv(), raw=False))
            a = r if isinstance(r, np.ndarray) else r
            print("infer %d %.2fs"%(i, time.time()-t), type(a), getattr(a,'shape',None), (a[:2] if isinstance(a,np.ndarray) else str(a)[:300]))
asyncio.run(main())
