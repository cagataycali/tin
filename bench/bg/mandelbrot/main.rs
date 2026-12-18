// mandelbrot (Benchmarks Game), single-threaded, scalar, same algorithm as main.tin. rustc -C opt-level=3 main.rs
use std::io::Write;
fn main() {
    let n: usize = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(200);
    let mut out = Vec::with_capacity((n + 7) / 8 * n + 32);
    write!(out, "P4\n{} {}\n", n, n).unwrap();
    for y in 0..n {
        let ci = 2.0 * y as f64 / n as f64 - 1.0;
        let (mut bits, mut count) = (0u8, 0);
        for x in 0..n {
            let cr = 2.0 * x as f64 / n as f64 - 1.5;
            let (mut zr, mut zi, mut tr, mut ti) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
            let mut i = 0;
            while i < 50 && tr + ti <= 4.0 {
                zi = 2.0 * zr * zi + ci;
                zr = tr - ti + cr;
                tr = zr * zr;
                ti = zi * zi;
                i += 1;
            }
            bits = (bits << 1) | (tr + ti <= 4.0) as u8;
            count += 1;
            if count == 8 { out.push(bits); bits = 0; count = 0; }
        }
        if count > 0 { out.push(bits << (8 - count)); }
    }
    std::io::stdout().write_all(&out).unwrap();
}
