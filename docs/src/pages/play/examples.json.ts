// /play/examples.json: every playground example's source, fetched by /play after first paint (the page inlines only the starter).
import type { APIRoute } from 'astro'
import { examples } from '../../lib/play-examples'

export const GET: APIRoute = () => new Response(JSON.stringify(examples.map(({ name, src }) => ({ name, src }))), { headers: { 'content-type': 'application/json' } })
