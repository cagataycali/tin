// Spectral norm: the largest eigenvalue of an infinite matrix, by power iteration (n = 800).
// Rust with Tin's int semantics (bench/experiments/why/run.sh): a(i, j) in i32, built with -C overflow-checks=on
fn a(i: usize, j: usize) -> f64 { let (i, j) = (i as i32, j as i32); 1.0 / ((i + j) * (i + j + 1) / 2 + i + 1) as f64 }

fn mul_av(v: &[f64], out: &mut [f64]) {
    for i in 0..v.len() {
        let mut s = 0.0;
        for j in 0..v.len() { s += a(i, j) * v[j]; }
        out[i] = s;
    }
}

fn mul_atv(v: &[f64], out: &mut [f64]) {
    for i in 0..v.len() {
        let mut s = 0.0;
        for j in 0..v.len() { s += a(j, i) * v[j]; }
        out[i] = s;
    }
}

fn mul_atav(v: &[f64], out: &mut [f64], tmp: &mut [f64]) {
    mul_av(v, tmp);
    mul_atv(tmp, out);
}

fn main() {
    let n: usize = std::hint::black_box(800);
    let mut u = vec![1.0; n];
    let mut v = vec![0.0; n];
    let mut tmp = vec![0.0; n];
    for _ in 0..10 {
        mul_atav(&u, &mut v, &mut tmp);
        mul_atav(&v, &mut u, &mut tmp);
    }
    let (mut vbv, mut vv) = (0.0, 0.0);
    for i in 0..n {
        vbv += u[i] * v[i];
        vv += v[i] * v[i];
    }
    println!("{:.9}", (vbv / vv).sqrt());
}
