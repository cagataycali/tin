#!/bin/sh
# A CC for `tin build --native` in these experiments. KEEP=dir keeps the generated tin.c and the linked tin.wasm;
# EDIT=script.py rewrites tin.c before it is compiled (what-if measurements only, never a shipped build).
for a in "$@"; do case "$a" in */tin.c)
  d=$(dirname "$a")
  [ -n "$KEEP" ] && cp "$d/tin.c" "$d/tin.wasm" "$KEEP"/
  [ -n "$EDIT" ] && { /usr/bin/env python3 -I "$EDIT" "$a" || exit 1; }
;; esac; done
exec /usr/bin/cc "$@"
