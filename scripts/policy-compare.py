"""Tin vs strands_robots on the same ONNX policy (https://github.com/strands-labs/robots).

Reads a Tin trace (TIN_POLICY_TRACE=trace.jsonl tin run …): each tick's joints, base twist and Tin's action.
Feeds the same observations, in order, to the reference's Policy(spec) (its own preset code, onnxruntime for Python)
and prints the largest difference per tick as JSON. Usage: python policy-compare.py <spec> <trace.jsonl> [names…]
"""
import json, sys

import numpy as np
from strands_robots.policy import Policy
from strands_robots.types import JointState, Observation, Pose

spec, path = sys.argv[1], sys.argv[2]
pol = Policy(spec)
names = tuple(pol.joint_names)
worst, worst_tick, n = 0.0, -1, 0
for k, line in enumerate(open(path)):
    r = json.loads(line)
    if hasattr(pol, "hz"):
        pol.hz = 1.0 / r["period"]
    q, qd = np.array(r["q"], float), np.array(r["qd"], float)
    b = r["base"]
    pose = Pose([0.0, 0.0, 0.0], b["quat"], angular_velocity=b["ang"]) if b else None
    obs = Observation(r["t"], JointState(names, q, qd, np.zeros_like(q)), pose)
    ref = np.asarray(pol.act(obs), float)
    tin = np.array([np.nan if x is None else x for x in r["action"]], float)
    d = float(np.nanmax(np.abs(ref - tin)))
    if d > worst:
        worst, worst_tick = d, k
    n += 1
print(json.dumps({"spec": spec, "ticks": n, "max_abs_diff_rad": worst, "at_tick": worst_tick, "reference": type(pol).__name__}))
