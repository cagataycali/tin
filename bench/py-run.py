# Runs a Python bench program and writes `__inproc_ms=<ms>` to stderr: the time to compile and
# run it, without the interpreter's own startup. The program itself is unchanged.
#   python3 bench/py-run.py main.py
import runpy
import sys
import time

t0 = time.perf_counter()
runpy.run_path(sys.argv[1], run_name="__main__")
sys.stdout.flush()
sys.stderr.write(f"\n__inproc_ms={(time.perf_counter() - t0) * 1000}\n")
