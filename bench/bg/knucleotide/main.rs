// k-nucleotide (Benchmarks Game), single-threaded, same algorithm as main.tin: substrings as keys of the
// standard library's HashMap. rustc -C opt-level=3 main.rs
use std::collections::HashMap;
use std::io::BufRead;

fn counts(seq: &[u8], k: usize) -> HashMap<&[u8], usize> {
    let mut m = HashMap::new();
    for i in 0..=seq.len() - k { *m.entry(&seq[i..i + k]).or_insert(0) += 1; }
    m
}

fn frequencies(seq: &[u8], k: usize) {
    let m = counts(seq, k);
    let total = (seq.len() - k + 1) as f64;
    let mut v: Vec<_> = m.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
    for (key, n) in v { println!("{} {:.3}", String::from_utf8_lossy(key), 100.0 * n as f64 / total); }
    println!();
}

fn main() {
    let stdin = std::io::stdin();
    let mut in_three = false;
    let mut seq = Vec::new();
    for line in stdin.lock().split(b'\n') {
        let line = line.unwrap();
        if line.first() == Some(&b'>') { in_three = line.starts_with(b">THREE"); } else if in_three { seq.extend(line.iter().map(|c| c.to_ascii_uppercase())); }
    }
    frequencies(&seq, 1);
    frequencies(&seq, 2);
    for s in ["GGT", "GGTA", "GGTATT", "GGTATTTTAATT", "GGTATTTTAATTTATAGT"] {
        println!("{}\t{}", counts(&seq, s.len()).get(s.as_bytes()).copied().unwrap_or(0), s);
    }
}
