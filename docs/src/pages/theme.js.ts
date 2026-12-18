// /theme.js: the theme script of every docs page and of the frame tin.ad shows (site/theme.mjs, the one source; the
// layouts load it in <head>). Written out at build, so it is a file of this origin, as the pages' policies want.
import type { APIRoute } from 'astro'
import { THEME_JS } from '../../../site/theme.mjs'

export const GET: APIRoute = () => new Response(THEME_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8' } })
