// Live agent suite: runs tests/live/*.tin against every real model that is set up here.
// Opt in only: `npm run test:live`. Never part of `npm test`. Skips cleanly with no keys.
//
// Targets (each runs when its variables are set):
//   <prefix>   any hosted provider in src/provider-info.ts whose key variable is set;
//              model TIN_LIVE_<PREFIX>_MODEL (openai defaults to openai:gpt-5-nano)
//              (anthropic defaults to anthropic:claude-haiku-5-5; a case whose first line is
//              `// live-targets: anthropic` runs only there: Files, Batches, server tools, MCP)
//   compat     TIN_LIVE_COMPAT_BASE_URL + TIN_LIVE_COMPAT_KEY + TIN_LIVE_COMPAT_MODEL:
//              any OpenAI-compatible server, run through openai:<model> with OPENAI_BASE_URL
// Pick targets: npm run test:live -- --target openai   Pick cases: npm run test:live -- 01 02
// Each case prints `ok <name>` / `not ok <name>: why` (`skip <name>: why` = a known model limit).
// A case's optional <case>.check.mjs: default(output, target) returns [pass|'skip', name, why] rows;
// `approve(tool, input)` answers approval requests (no checker = deny all); `externs` answers extern fns. Keys are never printed: output is scrubbed.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import { nodeModels } from '../src/providers.ts'
import { providerInfo } from '../src/provider-info.ts'
import { emptyTape } from '../src/tape.ts'
import { nodeFs } from '../src/fs-node.ts'

const argv = process.argv.slice(2)
const tIdx = argv.indexOf('--target')
const onlyTarget = tIdx >= 0 ? argv[tIdx + 1] : undefined
const cases = argv.filter((a, i) => a !== '--target' && i !== tIdx + 1)
const E = process.env
const secrets = Object.entries(E).filter(([k, v]) => /KEY|TOKEN|SECRET/.test(k) && v && v.length > 8).map(([, v]) => v)
const scrub = (s) => secrets.reduce((t, v) => t.split(v).join('***'), String(s))

const targets = []
// every hosted provider whose key is set; the model is TIN_LIVE_<PREFIX>_MODEL, else a cheap default, else its example
const cheap = { openai: 'openai:gpt-5-nano', 'openai-responses': 'openai-responses:gpt-5-nano', anthropic: 'anthropic:claude-haiku-5-5' }
for (const p of providerInfo) {
  if (p.local || !p.env.some((v) => /KEY|TOKEN/.test(v) && E[v])) continue
  const pick = E[`TIN_LIVE_${p.prefix.toUpperCase().replace(/-/g, '_')}_MODEL`]
  if (p.prefix === 'openai-responses' && !pick) continue // same key as openai: opt in by naming a model
  const model2 = E[`TIN_LIVE_${p.prefix.toUpperCase().replace(/-/g, '_')}_MODEL2`]
  targets.push({ id: p.prefix, model: pick || cheap[p.prefix] || p.example, model2, env: {} })
}
if (E.TIN_LIVE_COMPAT_BASE_URL && E.TIN_LIVE_COMPAT_KEY && E.TIN_LIVE_COMPAT_MODEL)
  targets.push({ id: 'compat', model: `openai:${E.TIN_LIVE_COMPAT_MODEL}`, model2: E.TIN_LIVE_COMPAT_MODEL2 && `openai:${E.TIN_LIVE_COMPAT_MODEL2}`, env: { OPENAI_BASE_URL: E.TIN_LIVE_COMPAT_BASE_URL, OPENAI_API_KEY: E.TIN_LIVE_COMPAT_KEY } })
const run = targets.filter((t) => !onlyTarget || t.id === onlyTarget)
if (!run.length) {
  console.log('test:live: no live model is set up (no provider key, no TIN_LIVE_COMPAT_*); skipping')
  process.exit(0)
}

const dir = new URL('../tests/live/', import.meta.url).pathname
const files = readdirSync(dir).filter((f) => f.endsWith('.tin')).filter((f) => !cases.length || cases.some((c) => f.startsWith(c))).sort()
let calls = 0, tokens = 0, failed = 0
const matrix = {}
for (const t of run) {
  const env = (n) => (n in t.env ? t.env[n] : n === 'TIN_MODEL' ? t.model : E[n])
  // every request is logged into the case output as `model <id> <status>`, so a case can see
  // which model really answered (routing) without a provider-specific hook
  let log = () => {}
  const seen = async (url, init) => {
    const res = await fetch(url, init)
    let id = ''
    try { id = JSON.parse(init?.body ?? '{}').model ?? '' } catch {}
    if (!id) id = decodeURIComponent(/\/model\/([^/]+)\//.exec(String(url))?.[1] ?? '')
    log(`\nmodel ${id} ${res.status}\n`)
    // what went on the wire beside the body: betas and the case's own x-tin-* headers (never keys)
    const hs = new Headers(init?.headers ?? {})
    for (const [k, v] of hs) if (k === 'anthropic-beta' || k.startsWith('x-tin-')) log(`wire ${k}=${v}\n`)
    return res
  }
  const base = nodeModels(env, { fetch: seen })
  const models = (name) => {
    const m = base(name)
    if (!m) return m
    return { ...m, chat: async (req) => { calls++; const r = await m.chat(req); tokens += (r.inputTokens ?? 0) + (r.outputTokens ?? 0); return r } }
  }
  for (const f of files) {
    if (t.down) break
    // $MODEL is this target's model, $MODEL2 a second one (TIN_LIVE_<P>_MODEL2, else $MODEL),
    // $BROKEN a model id on the same provider that does not exist
    const prefix = t.model.slice(0, t.model.indexOf(':'))
    const text = readFileSync(join(dir, f), 'utf8')
    // `// live-targets: anthropic` on the first line: the case uses one provider's API (server tools, Files…)
    const only = /^\/\/ live-targets: (.+)$/m.exec(text.split('\n')[0] ?? '')?.[1].split(/[ ,]+/)
    if (only && !only.includes(t.id)) continue
    const src = text.replaceAll('$MODEL2', t.model2 || t.model).replaceAll('$MODEL', t.model).replaceAll('$BROKEN', `${prefix}:no-such-model-tin-live`)
    let out = ''
    log = (s) => (out += s)
    const t0 = performance.now()
    const checker = join(dir, f.replace(/\.tin$/, '.check.mjs'))
    const hooks = existsSync(checker) ? await import(checker) : {}
    // a case's checker may answer `extern fn`s and approval requests; each is logged into the output
    const externs = hooks.externs && (async (name, args) => ((out += `extern ${name} ${JSON.stringify(args)}\n`), hooks.externs[name](args)))
    const approve = async (tool, input) => {
      const yes = hooks.approve ? !!(await hooks.approve(tool, input)) : false
      out += `approve? ${tool} ${JSON.stringify(input)} -> ${yes ? 'yes' : 'no'}\n`
      return yes
    }
    const tape = emptyTape()
    let wasm
    try {
      const joined = bundle(join(dir, f), src) // import "std/anthropic" and friends
      wasm = compile(joined.src, f, { segments: joined.segments }).wasm
      const program = await instantiate(wasm, { write: (s) => (out += s), env, fs: nodeFs, models, externs, approve, record: tape })
      await program.run()
    } catch (e) {
      const why = String(e?.message ?? e)
      // an account with no credits is not a Tin failure: report the target as unavailable
      if (/out of quota|no credits/i.test(why)) {
        t.down = true
        console.log(`${t.id.padEnd(8)} n/a  ${t.model} is unavailable here: ${scrub(why).slice(0, 120)}`)
        continue
      }
      out += `\nnot ok ${f}: crashed: ${why}\n`
    }
    const ms = Math.round(performance.now() - t0)
    // case 8 for every case: the tape of this live run replays offline to the same output
    if (wasm && !out.includes("crashed:") && (tape.model.length || tape.fetch.length)) {
      let again = ''
      const offline = () => { throw new Error('replay reached for a live model') }
      const approveAgain = async (tool, input) => {
        const yes = hooks.approve ? !!(await hooks.approve(tool, input)) : false
        again += `approve? ${tool} ${JSON.stringify(input)} -> ${yes ? 'yes' : 'no'}\n`
        return yes
      }
      try {
        const program = await instantiate(wasm, { write: (s) => (again += s), env, fs: nodeFs, models: offline, externs: hooks.externs && ((n, a) => hooks.externs[n](a)), approve: approveAgain, replay: JSON.parse(JSON.stringify(tape)) })
        await program.run()
      } catch (e) {
        again += `\nreplay crashed: ${e?.message ?? e}`
      }
      const norm = (s) => s.replace(/\nmodel \S* \d+\n/g, '').replace(/^extern .*\n/gm, '').replace(/^wire .*\n/gm, '')
      const a = norm(out), b = norm(again)
      let at = 0
      while (at < a.length && a[at] === b[at]) at++
      const same = a === b
      out += `\n${same ? 'ok' : 'not ok'} replay.${f.replace(/\.tin$/, '')}${same ? '' : `: differs at ${at}: live ${JSON.stringify(a.slice(at, at + 60))} vs replay ${JSON.stringify(b.slice(at, at + 60))}`}\n`
      if (E.TIN_LIVE_SAVE_TAPES) writeFileSync(join(E.TIN_LIVE_SAVE_TAPES, `${t.id}-${f.replace(/\.tin$/, '')}.json`), JSON.stringify(tape, null, 1))
    }
    if (hooks.default) {
      for (const [pass, name, why] of await hooks.default(out, t, { env, models })) out += `\n${pass === 'skip' ? 'skip' : pass ? 'ok' : 'not ok'} ${name}${pass === true ? '' : ': ' + why}\n`
    }
    for (const line of scrub(out).split('\n')) {
      if (line.startsWith('info ')) console.log(`${t.id.padEnd(8)} ${line}`)
      const m = /^(ok|not ok|skip) ([\w.-]+)(?::\s*(.*))?$/.exec(line.trim())
      if (!m) continue
      // `skip` = a documented model/provider limitation, not a Tin failure
      const status = m[1] === 'ok' ? 'pass' : m[1] === 'skip' ? 'n/a ' : 'FAIL'
      if (status === 'FAIL') failed++
      ;(matrix[m[2]] ??= {})[t.id] = status.trim()
      console.log(`${t.id.padEnd(8)} ${status} ${m[2]}${status === 'pass' ? '' : '  ' + (m[3] ?? '').slice(0, 200)}`)
    }
    console.log(`${t.id.padEnd(8)} ---- ${f} ${ms} ms`)
  }
}
console.log(`\n${calls} live calls, ${tokens} tokens, ${failed} failed`)
process.exit(failed ? 1 : 0)
