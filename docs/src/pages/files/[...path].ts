// Every example's source, and the tape each recorded example replays, as plain files: an installed tin has no checkout,
// so `tin run <example> --replay <tape>` needs them from here. /docs/files/examples/<name>.tin and
// /docs/files/tapes/<name>.json, the same bytes npm test runs.
import type { APIRoute } from 'astro'
import { allExamples, example, tape, tapeText } from '../../lib/examples'

export function getStaticPaths() {
  return [
    ...allExamples.map((name) => ({ params: { path: `examples/${name}.tin` } })),
    ...allExamples.filter(tape).map((name) => ({ params: { path: `tapes/${name.replace('/', '-')}.json` } })),
  ]
}
export const GET: APIRoute = ({ params }) => {
  const p = params.path!
  if (p.startsWith('examples/')) return new Response(example(p.slice(9, -4)) + '\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } })
  return new Response(tapeText(p.slice(6, -5)), { headers: { 'content-type': 'application/json' } })
}
