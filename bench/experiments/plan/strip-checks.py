# what-if only: make every block that ends in a call to one of the named check functions unreachable (whole block,
# the lazy backtrace frame it writes included), so the C compiler drops the check that guards it
import sys,re,os
p=sys.argv[1]; s=open(p).read()
names=os.environ.get('STRIP','').split()
pat=re.compile(r'w2c_tin_f(?:%s)\(instance[^;{]*\);\s*(?:wasm_rt_local_memory_size = [^;]*;\s*)?UNREACHABLE;'%'|'.join(names)) if names else None
n=0; pos=0
while pat:
    m=pat.search(s,pos)
    if not m: break
    d=0; i=m.start()-1
    while i>0:
        if s[i]=='}': d+=1
        elif s[i]=='{':
            if d==0: break
            d-=1
        i-=1
    head=s[max(0,i-60):i]
    if re.search(r'if \(var_i\d+\) $',head):
        s=s[:i+1]+' __builtin_unreachable(); '+s[m.end():]; n+=1; pos=i+1
    else: pos=m.end()
open(p,'w').write(s)
open(os.environ['STRIPLOG'],'w').write(str(n))
