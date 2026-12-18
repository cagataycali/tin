# Benchmarks Game ports

Programs from [The Computer Language Benchmarks Game](https://benchmarksgame-team.pages.debian.net/benchmarksgame/),
each in Tin, C, JavaScript and Python. They follow the game's published algorithm and its exact output
(checked against the game's `*-output.txt` files where noted), single-threaded, written for this repo —
they are not copies of the game's fastest (often multi-threaded) submissions.

Rust versions (std only, `rustc -C opt-level=3`) exist for eight of the ten; pidigits and regex-redux would need
crates (num-bigint, regex), so they have none. Go and Zig were not installed on the machine these were ported
on, so there are no Go or Zig versions yet.

| program | input | Tin | C | JS | Python | output check (Rust, where present, prints the same bytes) |
|---|---|:-:|:-:|:-:|:-:|---|
| fasta | `N` argument | ✓ | ✓ | ✓ | ✓ | N=1000 equals the game's `fasta-output.txt` (md5 60cbd78a…); all four agree at N=25000, Tin native too |
| reverse-complement | FASTA on stdin (fasta's output) | ✓ | ✓ | ✓ | ✓ | input = `revcomp-input.txt`, output equals the game's `revcomp-output.txt`; all four agree on fasta 100000 output |
| k-nucleotide | FASTA on stdin (fasta's output) | ✓ | ✓ | ✓ | ✓ | input = `knucleotide-input.txt` (fasta 1000), output equals the game's `knucleotide-output.txt`; all four agree on fasta 100000. Tin, JS and Python key a hash map by substring; C packs the k-mer 2 bits a letter, as the game's C programs do |
| mandelbrot | `N` argument | ✓ | ✓ | ✓ | ✓ | N=200 equals the game's `mandelbrot-output.txt` (binary PBM), under `tin run` and native; all four agree at N=1001 (a width that is not a multiple of 8). Tin writes the bitmap with `writeBytes("/dev/stdout", …)`, so it needs the fs.write capability |
| n-body | `N` steps argument | ✓ | ✓ | ✓ | ✓ | N=1000 prints the game's output (-0.169075164, -0.169087605); all four and Tin native agree at N=100000. Same code as `bench/programs/nbody`, with N read from the command line |
| spectral-norm | `N` argument | ✓ | ✓ | ✓ | ✓ | N=100 prints the game's 1.274219991; all four and Tin native agree at N=500. Same code as `bench/programs/spectral`, with N from the command line |
| fannkuch-redux | `N` argument | ✓ | ✓ | ✓ | ✓ | N=7 prints the game's output (228, Pfannkuchen(7) = 16); all four and Tin native agree at N=9. Same code as `bench/programs/fannkuch`, with N from the command line |
| binary-trees | `N` argument (max depth, at least 6) | ✓ | ✓ | ✓ | ✓ | N=10 equals the game's `binarytrees-output.txt` (tabs included); all four and Tin native agree at N=14. Same code as `bench/programs/trees`, with N from the command line and the game's tab-separated lines. C uses malloc/free; Tin frees by reference count, JS and Python by their collectors |
| regex-redux | FASTA on stdin (fasta's output) | ✓ | ✓ | ✓ | ✓ | input = `regexredux-input.txt` (fasta 1000), output equals the game's `regexredux-output.txt`; all four agree on fasta 50000. Tin uses `std/regex` (written in Tin, a Pike VM), C the C library's POSIX `<regex.h>` (the game's C programs use PCRE2, not installed here), JS `RegExp`, Python `re` |
| pidigits | `N` argument | ✓ | ✓ | ✓ | ✓ | N=30 equals the game's `pidigits-output.txt`; all four and Tin native agree at N=1000. C uses GMP (as the game's C programs do), JS `BigInt`, Python `int`. Tin has no big-integer type yet (its `int` is 32-bit and overflow-checked), so `main.tin` carries a small base-10000 bignum of its own: this row times that bignum, not a library |

Tin on Node reads stdin through WebAssembly JSPI, so the stdin programs need Node 24 or newer under `tin run`
(Node 22 stops with "input needs WebAssembly JSPI"). On Node 24.22 all ten print the same bytes under `tin run` as
under `tin build --native` and in the other languages (`run.mjs --size=check --tin-node`).

## Running them

```sh
node bench/bg/run.mjs                    # bench sizes, 5 interleaved runs, waits for load ≤ 8
node bench/bg/run.mjs --size=check --n=1 # the game's published sizes: a quick correctness pass
node bench/bg/run.mjs --only=pidigits,fasta --tin-node
```

It builds each program once (C with `cc -O2`, Tin with `tin build --native`), runs every language once and
refuses to time a program whose outputs are not byte-identical, then times whole-process runs (startup
included) and writes `results/<date>-<host>-<size>.json` plus a markdown table. The stdin programs read
the C fasta's output for the same N. The bench sizes are smaller than the game's own (listed in `run.mjs`)
so that a full pass fits in minutes on a laptop; the numbers are not comparable with the game's site.
