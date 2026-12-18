use std::thread;
use std::time::{Duration, Instant};

fn brew(drink: &str, wait: Duration) -> String {
    thread::sleep(wait);
    format!("{drink} is ready")
}

fn main() {
    let t0 = Instant::now();
    let tea = thread::spawn(|| brew("tea", Duration::from_millis(200)));
    let coffee = thread::spawn(|| brew("coffee", Duration::from_millis(300)));
    println!("{}", tea.join().unwrap());
    println!("{}", coffee.join().unwrap());
    let both = t0.elapsed() < Duration::from_millis(500);
    println!("{}", if both { "both in parallel" } else { "one after another" });
}
