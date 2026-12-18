// Sieve of Eratosthenes: array writes in a tight loop.
fn main() {
    let limit: usize = std::hint::black_box(10_000_000);
    let mut composite = vec![false; limit];
    let mut count = 0;
    let mut largest = 0;
    for n in 2..limit {
        if composite[n] { continue; }
        count += 1;
        largest = n;
        let mut m = n * n;
        while m < limit {
            composite[m] = true;
            m += n;
        }
    }
    println!("{} primes below {}, largest {}", count, limit, largest);
}
