# Build tasks.json from tasks_src.py: run each Python reference on each input to get the expected output.
import json, subprocess, sys
sys.path.insert(0, __import__('os').path.dirname(__file__))
from tasks_src import T
ids = [t['id'] for t in T]
assert len(ids) == len(set(ids)), 'duplicate ids'
out = []
for t in T:
    cases = []
    for inp in t['inputs']:
        r = subprocess.run([sys.executable, '-c', t['ref']], input=inp, capture_output=True, text=True, timeout=20)
        if r.returncode != 0: sys.exit(f"ref failed {t['id']} on {inp!r}: {r.stderr}")
        cases.append({'stdin': inp, 'stdout': r.stdout})
    out.append({'id': t['id'], 'prompt': t['prompt'], 'tests': cases})
json.dump({'version': 1, 'count': len(out), 'tasks': out}, open(__import__('os').path.join(__import__('os').path.dirname(__file__), 'tasks.json'), 'w'), indent=1)
print(len(out), 'tasks,', sum(len(t['tests']) for t in out), 'tests')
