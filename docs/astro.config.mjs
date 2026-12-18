import { defineConfig } from 'astro/config'
import { fileURLToPath } from 'node:url'

// The docs read the real examples from ../examples, so they can never drift from the code.
// Canonical at https://tin.ad/docs/ (Cloudflare Pages project tin-docs, proxied by tin-cloud; `npm run docs:deploy`).
// Every internal link goes through BASE_URL.
export default defineConfig({
  site: process.env.DOCS_SITE ?? 'https://tin.ad',
  base: process.env.DOCS_BASE ?? '/docs/',
  outDir: './dist',
  trailingSlash: 'ignore',
  vite: {
    server: { fs: { allow: [fileURLToPath(new URL('..', import.meta.url))] } },
    // Discover the worker's lazy imports up front so Vite won't reload the editor on the first Run.
    optimizeDeps: { include: ['@mujoco/mujoco', 'onnxruntime-web/wasm'] },
    // /live/ (the demo tin.ad frames) allows only its own script files in its CSP, so its script is never inlined
    build: { assetsInlineLimit: (file) => (file.includes('live.astro') ? false : undefined) },
    // ES module workers, so the playground worker can load MuJoCo (src/robot-browser.ts) as a separate chunk on first use
    worker: { format: 'es' },
  },
})
