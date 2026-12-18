// Strings: build a text, split it, count words in a map, write JSON by hand.
use std::collections::HashMap;

/// Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits).
fn next_rand(s: i32) -> i32 {
    let t = 16807 * (s % 127773) - 2836 * (s / 127773);
    if t <= 0 { t + 2147483647 } else { t }
}

fn main() {
    let syl = ["ka", "to", "ri", "ne", "su", "lo", "mi", "pa"];
    let mut seed = std::hint::black_box(42);
    let mut parts: Vec<String> = Vec::new();
    for _ in 0..1000000 {
        seed = next_rand(seed);
        let r = (seed % 512) as usize;
        parts.push(format!("{}{}{}", syl[r % 8], syl[r / 8 % 8], syl[r / 64]));
    }
    let text = parts.join(" ");

    let mut counts: HashMap<&str, i32> = HashMap::new();
    for w in text.split(' ') {
        *counts.entry(w).or_insert(0) += 1;
    }

    let mut keys: Vec<&&str> = counts.keys().collect();
    keys.sort();
    let mut fields: Vec<String> = Vec::new();
    let (mut best, mut best_n) = ("", 0);
    for k in keys {
        let n = counts[*k];
        fields.push(format!("\"{}\":{}", k, n));
        if n > best_n { best = k; best_n = n; }
    }
    let json = format!("{{{}}}", fields.join(","));
    println!("{} chars, {} distinct words, json {} chars, top {} x{}", text.len(), counts.len(), json.len(), best, best_n);
}
