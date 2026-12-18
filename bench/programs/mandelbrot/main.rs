// Mandelbrot set: floating-point arithmetic in nested loops.
fn escape(cr: f64, ci: f64, limit: i32) -> i32 {
    let (mut zr, mut zi, mut i) = (0.0f64, 0.0f64, 0);
    while i < limit && zr * zr + zi * zi <= 4.0 {
        let next = zr * zr - zi * zi + cr;
        zi = 2.0 * zr * zi + ci;
        zr = next;
        i += 1;
    }
    i
}

fn main() {
    let size: i32 = std::hint::black_box(800);
    let (mut total, mut inside) = (0i32, 0i32);
    for row in 0..size {
        for col in 0..size {
            let x = col as f64 / size as f64 * 3.0 - 2.0;
            let y = row as f64 / size as f64 * 3.0 - 1.5;
            let n = escape(x, y, 200);
            total += n;
            if n == 200 { inside += 1; }
        }
    }
    println!("{}x{}: {} points inside, {} iterations", size, size, inside, total);
}
