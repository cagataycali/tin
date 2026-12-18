class ConfigError(Exception):
    pass

def parse_port(text: str) -> int:
    try:
        n = int(text)
    except ValueError:
        raise ConfigError(f"'{text}' is not a number")
    if not 0 < n < 65536:
        raise ConfigError(f"port {n} is out of range")
    return n

def address(line: str) -> str:
    parts = line.split(":")
    if len(parts) != 2:
        raise ConfigError("expected host:port")
    return f"{parts[0]} on {parse_port(parts[1])}"

for line in ["localhost:8080", "example.com:http", "nonsense"]:
    try:
        print(f"ok    {address(line)}")
    except ConfigError as why:
        print(f"error {why}")
