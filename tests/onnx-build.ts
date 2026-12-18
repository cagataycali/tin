// A tiny ONNX graph built byte by byte (protobuf), so the ONNX policy path is tested with no download and no
// Python: y = op(x) for x of shape [1, n], plus metadata_props. Used by tests/robot-policy.test.ts.
const enc = new TextEncoder()
function varint(n: number): number[] {
  const out: number[] = []
  do {
    let b = n % 128
    n = Math.floor(n / 128)
    if (n > 0) b |= 0x80
    out.push(b)
  } while (n > 0)
  return out
}
const field = (f: number, bytes: number[] | Uint8Array): number[] => [...varint(f * 8 + 2), ...varint(bytes.length), ...bytes]
const vint = (f: number, v: number): number[] => [...varint(f * 8), ...varint(v)]
const s = (f: number, text: string) => field(f, enc.encode(text))

function valueInfo(name: string, n: number): number[] {
  const dim = (v: number) => field(1, vint(1, v))
  const shape = field(2, [...dim(1), ...dim(n)])
  const tensor = field(1, [...vint(1, 1), ...shape]) // elem_type 1 = float
  return [...s(1, name), ...field(2, tensor)]
}

/** ONNX bytes for y = op(x) with x, y float32 [1, n] (op: a unary op such as Neg or Identity). */
export function unaryOnnx(op: string, n: number, meta: Record<string, string> = {}, nOut = n): Uint8Array {
  const node = [...s(1, 'x'), ...s(2, 'y'), ...s(4, op)]
  const graph = [...field(1, node), ...s(2, 'g'), ...field(11, valueInfo('x', n)), ...field(12, valueInfo('y', nOut))]
  const opset = [...s(1, ''), ...vint(2, 13)]
  const props = Object.entries(meta).flatMap(([k, v]) => field(14, [...s(1, k), ...s(2, v)]))
  return Uint8Array.from([...vint(1, 8), ...field(8, opset), ...field(7, graph), ...props])
}
