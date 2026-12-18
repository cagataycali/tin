// Each race program, compiled by the real Tin compiler while the site is built.
import type { APIRoute } from 'astro'
import { compile } from '../../../../src/compiler.ts'
import { race } from '../../lib/race'

export function getStaticPaths() {
  return race.map((r) => ({ params: { name: r.name } }))
}
export const GET: APIRoute = ({ params }) => {
  const r = race.find((x) => x.name === params.name)!
  const { wasm } = compile(r.tin, `${r.name}.tin`)
  return new Response(wasm, { headers: { 'content-type': 'application/wasm' } })
}
