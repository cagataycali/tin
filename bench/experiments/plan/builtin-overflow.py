# what-if only: rewrite wasm2c's text of Tin's widened overflow check (+ - * through i64) into __builtin_*_overflow
import sys,re,os
p=sys.argv[1]; s=open(p).read()
pat=re.compile(r'''(?P<ind>[ \t]*)var_j1 = \(u64\)\(s64\)\(s32\)\(var_i1\);
\s*var_i2 = (?P<b>[^;]+);
\s*var_j2 = \(u64\)\(s64\)\(s32\)\(var_i2\);
\s*var_j1 (?P<op>[-+*])= var_j2;
\s*(?P<w>var_l\d+) = var_j1;
\s*var_j1 = (?P=w);
\s*var_i1 = \(u32\)\(var_j1\);
\s*(?P<n>var_l\d+) = var_i1;
\s*var_j1 = (?P=w);
\s*var_i2 = (?P=n);
\s*var_j2 = \(u64\)\(s64\)\(s32\)\(var_i2\);
\s*var_i1 = var_j1 != var_j2;''')
fn={'+':'add','-':'sub','*':'mul'}
def rep(m):
    i=m['ind']
    return f'''{i}var_i2 = {m['b']};
{i}{{ s32 tin_r; var_i1 = __builtin_{fn[m['op']]}_overflow((s32)var_i1, (s32)var_i2, &tin_r); {m['n']} = (u32)tin_r; var_j1 = (u64)(s64)tin_r; {m['w']} = var_j1; var_j2 = var_j1; }}'''
s,k=pat.subn(rep,s)
open(p,'w').write(s)
open(os.environ['STRIPLOG'],'w').write(str(k))
