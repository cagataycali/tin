#!/bin/sh
# Compiles editors/tree-sitter-tin into parser/tin.so, where Neovim finds it on the runtimepath.
set -e
here=$(cd "$(dirname "$0")" && pwd)
src="$here/../tree-sitter-tin/src"
mkdir -p "$here/parser"
ext=so
${CC:-cc} -O2 -shared -fPIC -I"$src" "$src/parser.c" "$src/scanner.c" -o "$here/parser/tin.$ext"
echo "built $here/parser/tin.$ext"
