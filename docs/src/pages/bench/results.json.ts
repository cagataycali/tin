// /bench/results.json: the results file /bench/ is built from, byte for byte.
import { resultsText } from '../../lib/bench'
export const GET = () => new Response(resultsText, { headers: { 'content-type': 'application/json' } })
