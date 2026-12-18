# The reference driver's bus (strands-labs/robots strands_robots/robot/drivers/feetech/bus.py) on the reference's own
# fake wire (tests/test_drivers.py FakeSerial / EchoSerial), running the ops tests/robot-feetech.test.ts runs on ours.
# Prints one JSON object: every frame the host wrote, and what each op returned.
import json, sys
sys.path.insert(0, sys.argv[1])
import types
class _Any:  # tests/test_drivers.py imports pytest for its own tests; its fakes need none of it
    def __getattr__(self, name): return _Any()
    def __call__(self, *a, **k): return a[0] if len(a) == 1 and callable(a[0]) and not k else _Any()
sys.modules.setdefault("pytest", _Any())
from strands_robots.robot.drivers import feetech as ft
from strands_robots.robot.drivers.feetech import bus as ftbus
from tests.test_drivers import FakeSerial, EchoSerial, CAL, make_driver

def run(serial):
    bus = ft.FeetechBus("/dev/fake", serial=serial)
    out = []
    out.append([bus.ping(i) for i in (1, 2, 3, 4, 5, 6, 9)])
    out.append(bus.read(1, ftbus.REG_PRESENT_POSITION, 2).hex())
    bus.write(2, ftbus.REG_LOCK, b"\x00"); bus.write(2, ftbus.REG_HOMING_OFFSET, ftbus.encode_sm(-5, 11)); bus.write(2, ftbus.REG_LOCK, b"\x01")
    out.append({str(k): v.hex() for k, v in bus.sync_read(ftbus.REG_PRESENT_POSITION, 2, [1, 2, 3, 4, 5, 6]).items()})
    bus.torque([1, 2, 3, 4, 5, 6], True)
    bus.sync_write(ftbus.REG_GOAL_POSITION, 2, {i: ftbus.word(1000 + 100 * i) for i in (1, 2, 3, 4, 5, 6)})
    out.append({str(k): v.hex() for k, v in bus.sync_read(ftbus.REG_PRESENT_POSITION, 6, [1, 2, 3, 4, 5, 6], retries=2).items()})
    out.append(ftbus.decode_sm(bus.read(2, ftbus.REG_HOMING_OFFSET, 2), 11))
    return {"frames": [f.hex() for f in serial.frames], "results": out, "echoes": bus.echoes}

def driver():
    # the reference driver on its calibration CAL (wrist_roll reversed, a gripper of 1376 counts), no speed cap
    d, serial = make_driver()
    out = {"limits": {n: list(d.description.limits[n]) for n in d.names}, "reads": []}
    for t in ([0.0] * 6, [0.3, -0.5, 1.0, -1.2, 2.0, 0.8], [1.9, -1.7, -1.6, 1.6, -2.7, -0.17]):
        d.write(__import__("numpy").array(t))
        out["reads"].append([round(float(x), 12) for x in d.read().positions])
    d.hold()
    d.close()
    out["frames"] = [f.hex() for f in serial.frames]
    return out

print(json.dumps({"plain": run(FakeSerial()), "echo": run(EchoSerial()), "driver": driver()}))
