// /bench/method.txt: bench/README.md as it is — the method, every table (`tin run`, WASI, memory, build times) and the history.
import { readFileSync } from 'node:fs'
import { root } from '../../lib/bench'
export const GET = () => new Response(readFileSync(`${root}bench/README.md`, 'utf8'), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
