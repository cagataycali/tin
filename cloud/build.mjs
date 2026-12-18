#!/usr/bin/env node
// Writes cloud/.gen/runtime.json: the server.js + Tin runtime modules tin.ad runs around every uploaded wasm.
// The platform never runs JavaScript a client uploads; this is the only JS a tenant isolate gets,
// built from this repo by the same code path as `tin build --target cloudflare`. Run before `wrangler deploy`.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeModules } from './runtime-modules.ts'
import { modelsWasm } from '../src/tin-models.ts'
import { compile } from '../src/compiler.ts'

const here = dirname(fileURLToPath(import.meta.url))
const modules = runtimeModules()
// the providers written in Tin, precompiled: tenant isolates may not compile wasm from bytes (std-models.wasm)
const wasm = { 'std-models.wasm': Buffer.from(modelsWasm(compile)).toString('base64') }
const id = createHash('sha256').update(JSON.stringify({ modules, wasm })).digest('base64url').slice(0, 16)
mkdirSync(join(here, '.gen'), { recursive: true })
writeFileSync(join(here, '.gen/runtime.json'), JSON.stringify({ id, modules, wasm }))
// https://tin.ad/install.sh, served by the Worker from this file.
writeFileSync(join(here, '.gen/install.json'), JSON.stringify({ sh: readFileSync(join(here, 'install.sh'), 'utf8') }))
// The console stylesheet: docs/public/m.css verbatim (tokens, base, top line, footer: one product) + cloud/console.ts CONSOLE_CSS.
const m = readFileSync(join(here, '../docs/public/m.css'), 'utf8')
const dark = /^:root\s*\{[^}]*\}/m.exec(m)
const light = /^:root\[data-theme="light"\]\s*\{[^}]*\}/m.exec(m)
if (!light || !dark) throw new Error('docs/public/m.css: expected a :root block (dark) and a :root[data-theme="light"] block (the shared tokens)')
const { consoleCss } = await import('./console.ts')
// and the two web faces it names, served by the console itself under /console/f/
const fonts = Object.fromEntries(['recursive', 'recursive-mono'].map((f) => [f, readFileSync(join(here, `../docs/public/fonts/${f}.woff2`)).toString('base64')]))
writeFileSync(join(here, '.gen/console.json'), JSON.stringify({ css: consoleCss(m), fonts }))
console.log(`cloud/.gen/runtime.json: ${Object.keys(modules).length} modules, runtime id ${id}`)
