"""Builds the web fonts of tin.ad (docs/public/fonts/) from the published Fontsource package of Recursive (Arrow Type,
SIL OFL 1.1): one family for prose and code, because Tin is one language for the whole stack.

  mkdir <dir> <dir>/recursive && cd <dir> && npm pack @fontsource-variable/recursive@5.3.1   # never npm install
  tar -xzf <dir>/fontsource-variable-recursive-5.3.1.tgz -C <dir>/recursive
  python3 -m venv <venv> && <venv>/bin/pip install fonttools brotli
  <venv>/bin/python -I docs/design/subset-fonts.py <dir> docs/public/fonts

The source is Fontsource's "full" Latin file, the one that keeps every axis (MONO, CASL, wght, slnt, CRSV). Both cuts pin
slnt 0 and CRSV 0.5 (upright, never cursive):
- recursive.woff2: prose, headings and the wordmark. MONO 0, CASL 0 to 1 (text 0, headings 1), wght 400 to 800.
- recursive-mono.woff2: code. MONO 1, CASL 0.5 (semi-casual, still a strict monospace), wght 400 to 700.
Why two files and why 800: the pages preload both and the budget is 110 KB together. One file with MONO, CASL and
wght 300 to 900 is 167 KB; a sans to 900 alone is 104 KB, because Recursive's weight masters are 300, 800 and 1000 and
any range past 800 carries a second set of deltas. To 800 the sans is 61 KB and the code 34 KB.
Latin only, plus the punctuation, arrows, box drawing and check marks the pages use (whatever of them the source has;
the rest falls back to the system face). No ligatures anywhere: with `liga` gone, `=>` is two characters whatever a
stylesheet's `font:` resets. `rvrn` stays: Recursive swaps some letters by MONO through it. The licence is copied
next to the files. See docs/DESIGN-LANGUAGE.md.
"""
import io
import os
import shutil
import sys

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

src, out = sys.argv[1], sys.argv[2]
CHARS = [*range(0x20, 0x7f), *range(0xa0, 0x100), 0x2009, 0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2026,
         0x2039, 0x203a, 0x20ac, 0x2190, 0x2191, 0x2192, 0x2193, 0x21b5, 0x2212, 0x2318, 0x2713, 0x2714, 0x2716, 0x2717,
         *range(0x2500, 0x25a0)]
FULL = 'recursive/package/files/recursive-latin-full-normal.woff2'
T = instancer.AxisTriple
FONTS = {
    'recursive': {'slnt': 0, 'CRSV': 0.5, 'MONO': 0, 'CASL': T(0, 0, 1), 'wght': T(400, 400, 800)},
    'recursive-mono': {'slnt': 0, 'CRSV': 0.5, 'MONO': 1, 'CASL': 0.5, 'wght': T(400, 400, 700)},
}

total = 0
for name, axes in FONTS.items():
    font = TTFont(os.path.join(src, FULL), recalcTimestamp=False)
    font = instancer.instantiateVariableFont(font, axes)
    # reload from bytes: the subsetter cannot read the instancer's lazy tables
    font.flavor = None
    data = io.BytesIO()
    font.save(data)
    data.seek(0)
    font = TTFont(data, recalcTimestamp=False)
    options = subset.Options()
    options.layout_features = ['kern', 'mark', 'mkmk', 'ccmp', 'locl', 'rvrn', 'tnum', 'zero', 'case']
    options.name_IDs = ['*']
    s = subset.Subsetter(options)
    s.populate(unicodes=CHARS)
    s.subset(font)
    font.flavor = 'woff2'
    target = os.path.join(out, name + '.woff2')
    font.save(target)
    total += os.path.getsize(target)
    print(target, os.path.getsize(target), 'bytes')
print('together', total, 'bytes (budget 110 KB)')
shutil.copyfile(os.path.join(src, 'recursive/package/LICENSE'), os.path.join(out, 'recursive-OFL.txt'))
