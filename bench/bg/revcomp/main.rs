// reverse-complement (Benchmarks Game), single-threaded, same algorithm as main.tin. rustc -C opt-level=3 main.rs
use std::io::{BufRead, BufWriter, Write};
const WIDTH: usize = 60;

fn flush(out: &mut impl Write, header: &[u8], seq: &mut Vec<u8>, t: &[u8; 256]) {
    if header.is_empty() { return; }
    out.write_all(header).unwrap();
    out.write_all(b"\n").unwrap();
    let mut i = seq.len();
    let mut line = [0u8; WIDTH + 1];
    while i > 0 {
        let w = i.min(WIDTH);
        for k in 0..w { line[k] = t[seq[i - 1 - k] as usize]; }
        line[w] = b'\n';
        out.write_all(&line[..w + 1]).unwrap();
        i -= w;
    }
    seq.clear();
}

fn main() {
    let mut t = [0u8; 256];
    for (i, c) in t.iter_mut().enumerate() { *c = i as u8; }
    for (f, to) in b"ACGTUMRWSYKVHDBN".iter().zip(b"TGCAAKYWSRMBDHVN") {
        t[*f as usize] = *to;
        t[(*f | 32) as usize] = *to;
    }
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let mut header = Vec::new();
    let mut seq = Vec::new();
    for line in stdin.lock().split(b'\n') {
        let line = line.unwrap();
        if line.first() == Some(&b'>') {
            flush(&mut out, &header, &mut seq, &t);
            header = line;
        } else {
            seq.extend_from_slice(&line);
        }
    }
    flush(&mut out, &header, &mut seq, &t);
}
