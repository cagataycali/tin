#!/bin/sh
# measure.sh <name> <pkgs...>: a fresh folder, npm install --ignore-scripts, then packages / bytes / install scripts
S=$(cd "$(dirname "$0")" && pwd); name=$1; shift
d=$S/b-$name; rm -rf $d; mkdir -p $d; cd $d
echo '{"name":"b","version":"1.0.0","private":true,"type":"module"}' > package.json
t0=$(python3 -c 'import time;print(time.time())')
npm install --ignore-scripts --no-audit --no-fund --loglevel=error "$@" > install.log 2>&1 || { echo "$name FAILED"; tail -5 install.log; exit 1; }
t1=$(python3 -c 'import time;print(time.time())')
pk=$(find node_modules -name package.json -not -path "*/node_modules/*/node_modules/*/test*" | python3 -c '
import sys,json,os
n=0;scripts=0;names=set()
for p in sys.stdin:
  p=p.strip()
  try: j=json.load(open(p))
  except Exception: continue
  if "name" not in j or "version" not in j: continue
  # a package root: node_modules/<name>/package.json or node_modules/@s/<name>/package.json
  parts=p.split("/")
  i=max(k for k,x in enumerate(parts) if x=="node_modules")
  rest=parts[i+1:-1]
  if not ((len(rest)==1 and not rest[0].startswith("@")) or (len(rest)==2 and rest[0].startswith("@"))): continue
  names.add(j["name"]+"@"+j["version"]); n+=1
  s=j.get("scripts",{})
  if any(k in s for k in ("preinstall","install","postinstall")): scripts+=1
print(n, len(names), scripts)')
kb=$(du -sk node_modules | cut -f1)
echo "$name packages_dirs/unique/install_scripts=$pk kb=$kb secs=$(python3 -c "print(round($t1-$t0,1))") direct=$#"
