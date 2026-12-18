fn greet(name: &str) -> String {
    format!("Hello, {name}!")
}

fn main() {
    for name in ["Ada", "Linus"] {
        println!("{}", greet(name));
    }
}
