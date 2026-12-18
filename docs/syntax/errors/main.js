function parsePort(text) {
  const n = Number(text)
  if (!Number.isInteger(n)) throw new Error(`'${text}' is not a number`)
  if (n <= 0 || n >= 65536) throw new Error(`port ${n} is out of range`)
  return n
}

function address(line) {
  const parts = line.split(":")
  if (parts.length !== 2) throw new Error("expected host:port")
  return `${parts[0]} on ${parsePort(parts[1])}`
}

for (const line of ["localhost:8080", "example.com:http", "nonsense"]) {
  try {
    console.log(`ok    ${address(line)}`)
  } catch (why) {
    console.log(`error ${why.message}`)
  }
}
