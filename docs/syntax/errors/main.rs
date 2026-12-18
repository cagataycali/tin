fn parse_port(text: &str) -> Result<u16, String> {
    let n: i64 = text.parse().map_err(|_| format!("'{text}' is not a number"))?;
    if n > 0 && n < 65536 { Ok(n as u16) } else { Err(format!("port {n} is out of range")) }
}

fn address(line: &str) -> Result<String, String> {
    let parts: Vec<&str> = line.split(':').collect();
    if parts.len() != 2 {
        return Err("expected host:port".into());
    }
    let port = parse_port(parts[1])?;
    Ok(format!("{} on {port}", parts[0]))
}

fn main() {
    for line in ["localhost:8080", "example.com:http", "nonsense"] {
        match address(line) {
            Ok(a) => println!("ok    {a}"),
            Err(why) => println!("error {why}"),
        }
    }
}
