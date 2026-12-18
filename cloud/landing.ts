// https://tin.ad itself when the site (site/, Cloudflare Pages) cannot be reached: one static page served by the
// tin-cloud Worker. Same design as the site (cloud/design.ts, Wind-up): the lock-up in the shared header, Canny holding
// up the question a guarded call asks, and one link, to get started. The limits of an anonymous deploy come from
// DEFAULT_LIMITS. Every claim on the page is something the platform does today. One script, the theme (site/theme.mjs),
// which the Worker serves on tin.ad at PKG_THEME_PATH even when the site is down.

import type { Limits } from './platform.ts'
import { DESIGN_CSS } from './design.ts'
import { header, footer } from '../site/chrome.mjs'
import { canny } from '../site/canny.mjs'
import { themeHead } from '../site/theme.mjs'
import { PKG_THEME_PATH } from './pkg-pages.ts'

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')

export function landingPage(L: Limits): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${themeHead(PKG_THEME_PATH)}
<title>Tin: a programming language for agents and the robots they move</title>
<meta name="description" content="Tin is a programming language for agents and the robots they move.">
<link rel="preload" href="/docs/fonts/recursive.woff2" as="font" type="font/woff2" crossorigin><link rel="preload" href="/docs/fonts/recursive-mono.woff2" as="font" type="font/woff2" crossorigin>
<style>${DESIGN_CSS}
main{max-width:var(--col);margin:0 auto;padding:48px 24px 80px}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:16px 32px;margin:0 0 24px}.top>div{flex:1 1 20rem}.top p{margin:0;font-size:var(--s3);line-height:1.45;color:var(--mute)}
main>h2{position:relative;font-size:var(--s3);margin:56px 0 16px;padding-top:24px}
main>h2::before,main>h2::after{content:"";position:absolute;top:-4px;left:12px;right:0;height:8px;background:var(--ink-line);mask:var(--track)}
main>h2::after{top:-8px;left:0;width:16px;height:16px;border:var(--edge);border-radius:50%;background:var(--ink-line);mask:none}
@media (max-width:480px){main{padding:32px 16px 64px}.top p{font-size:var(--s2)}}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
${header()}
<main id="main">
<div class="top"><div><h1>A programming language for agents and the robots they move.</h1>
<p>Mark an action guarded, and code that could skip your yes doesn’t build.</p></div>${canny('wait', { size: 128 })}</div>
<pre tabindex="0"><code>${esc('curl -fsSL https://tin.ad/install.sh | bash')}</code></pre>
<p><a class="go" href="/docs/start/">Get started</a></p>
<h2>Ship it</h2>
<pre tabindex="0"><code>${esc('tin deploy app.tin')}</code></pre>
<p class="m">Without sign-in: ${L.anonTtlMs / 3600_000} hours, ${L.anonDeploysPerIpPerDay} deploys per address per day, ${Math.round(L.maxBundleBytes / 1024 / 1024)} MB per upload, requests: ${L.anonRequestsPerDay} per deployment per day.</p>
<h2>Report abuse</h2>
<pre tabindex="0"><code>${esc(`curl -X POST https://api.tin.ad/v1/abuse -d '{"url":"https://name.tin.ad/","reason":"phishing"}'`)}</code></pre>
</main>
${footer()}
</body>
</html>
`
}
