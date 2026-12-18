// Sorting two million random integers with a comparison function passed to the sort.

/// Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits).
fn next_rand(s: i32) -> i32 {
    let t = 16807 * (s % 127773) - 2836 * (s / 127773);
    if t <= 0 { t + 2147483647 } else { t }
}

fn main() {
    let mut seed = std::hint::black_box(7);
    let mut xs: Vec<i32> = Vec::new();
    for _ in 0..2000000 {
        seed = next_rand(seed);
        xs.push(seed);
    }
    let mut s = xs.clone();
    s.sort_by(|a, b| a.cmp(b));
    for i in 1..s.len() {
        if s[i - 1] > s[i] { panic!("not sorted at {}", i); }
    }
    let mut check = 0;
    for i in (0..s.len()).step_by(1000) { check = (check + s[i] % 1000) % 1000000; }
    println!("{} sorted: first {}, median {}, last {}, check {}", s.len(), s[0], s[s.len() / 2], s[s.len() - 1], check);
}
