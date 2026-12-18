// fasta (Benchmarks Game), single-threaded, same algorithm as main.tin. rustc -C opt-level=3 main.rs
use std::io::{BufWriter, Write};
const IM: u32 = 139968;
const IA: u32 = 3877;
const IC: u32 = 29573;
const WIDTH: usize = 60;
const ALU: &[u8] = b"GGCCGGGCGCGGTGGCTCACGCCTGTAATCCCAGCACTTTGGGAGGCCGAGGCGGGCGGATCACCTGAGGTCAGGAGTTCGAGACCAGCCTGGCCAACATGGTGAAACCCCGTCTCTACTAAAAATACAAAAATTAGCCGGGCGTGGTGGCGCGCGCCTGTAATCCCAGCTACTCGGGAGGCTGAGGCAGGAGAATCGCTTGAACCCGGGAGGCGGAGGTTGCAGTGAGCCGAGATCGCGCCACTGCACTCCAGCCTGGGCGACAGAGCGAGACTCCGTCTCAAAAA";

fn repeat_fasta(out: &mut impl Write, src: &[u8], mut n: usize) {
    let mut s = src.to_vec();
    s.extend_from_slice(&src[..WIDTH]);
    let mut pos = 0;
    while n > 0 {
        let w = n.min(WIDTH);
        out.write_all(&s[pos..pos + w]).unwrap();
        out.write_all(b"\n").unwrap();
        pos += w;
        if pos >= src.len() { pos -= src.len(); }
        n -= w;
    }
}

fn random_fasta(out: &mut impl Write, letters: &[u8], probs: &[f64], mut n: usize, mut seed: u32) -> u32 {
    let mut cum = Vec::with_capacity(probs.len());
    let mut acc = 0.0;
    for p in probs { acc += p; cum.push(acc); }
    let last = cum.len() - 1;
    let mut line = [0u8; WIDTH + 1];
    while n > 0 {
        let w = n.min(WIDTH);
        for c in line.iter_mut().take(w) {
            seed = (seed * IA + IC) % IM;
            let r = seed as f64 / IM as f64;
            let mut k = 0;
            while k < last && r >= cum[k] { k += 1; }
            *c = letters[k];
        }
        line[w] = b'\n';
        out.write_all(&line[..w + 1]).unwrap();
        n -= w;
    }
    seed
}

fn main() {
    let n: usize = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(1000);
    let stdout = std::io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    out.write_all(b">ONE Homo sapiens alu\n").unwrap();
    repeat_fasta(&mut out, ALU, n * 2);
    out.write_all(b">TWO IUB ambiguity codes\n").unwrap();
    let iub = [0.27, 0.12, 0.12, 0.27, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02];
    let seed = random_fasta(&mut out, b"acgtBDHKMNRSVWY", &iub, n * 3, 42);
    out.write_all(b">THREE Homo sapiens frequency\n").unwrap();
    random_fasta(&mut out, b"acgt", &[0.3029549426680, 0.1979883004921, 0.1975473066391, 0.3015094502008], n * 5, seed);
}
