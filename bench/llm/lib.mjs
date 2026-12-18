// bench/llm/lib.mjs — shared by run.mjs (the benchmark) and ref-solve.mjs (reference solutions).
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

export const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = join(HERE, '..', '..')
const TIN = join(ROOT, 'bin', 'tin')

export function extractCode(text, lang) {
  const fences = [...text.replace(/<think>[\s\S]*?<\/think>/g, '').matchAll(/```([a-zA-Z0-9_+-]*)[^\n]*\n([\s\S]*?)```/g)]
  const want = lang === 'tin' ? ['tin'] : ['python', 'py', 'python3']
  const hit = fences.find((m) => want.includes(m[1].toLowerCase())) ?? fences[0]
  return hit ? hit[2] : text.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
}

export const sh = (cmd, args, input, ms = 10000, cwd) => {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: ms, cwd, maxBuffer: 4 << 20 })
  return { code: r.status, out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? String(r.error.message) : ''), timedOut: r.error?.code === 'ETIMEDOUT' }
}
export const clip = (s, n = 1500) => (s.length > n ? s.slice(0, n) + '\n…' : s)

/** Compile (Tin: tin check; Python: py_compile) then run every test. Returns {stage, passed, total, feedback}. */
export function grade(task, lang, code) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-llm-'))
  try {
    const file = join(dir, lang === 'tin' ? 'main.tin' : 'main.py')
    writeFileSync(file, code)
    const c = lang === 'tin' ? sh(TIN, ['check', file], '', 30000, dir) : sh('python3', ['-m', 'py_compile', file], '', 30000, dir)
    if (c.code !== 0) return { stage: 'compile', passed: 0, total: task.tests.length, feedback: clip((c.err + c.out).replaceAll(dir + '/', '')) }
    let passed = 0, crash = null, wrong = null
    for (const tc of task.tests) {
      const r = lang === 'tin' ? sh(TIN, ['run', file], tc.stdin, 10000, dir) : sh('python3', [file], tc.stdin, 10000, dir)
      if (r.code === 0 && r.out.trimEnd() === tc.stdout.trimEnd()) passed++
      else if (r.code === 0 && !r.timedOut) wrong ??= `input:\n${tc.stdin}expected:\n${tc.stdout}got:\n${clip(r.out, 600)}`
      if (!crash && (r.code !== 0 || r.timedOut)) crash = r.timedOut ? `timed out after 10 s on input:\n${tc.stdin}` : `exit ${r.code} on input:\n${tc.stdin}\n${clip(r.err.replaceAll(dir + '/', ''))}`
    }
    if (passed === task.tests.length) return { stage: 'pass', passed, total: passed }
    return crash ? { stage: 'runtime', passed, total: task.tests.length, feedback: crash } : { stage: 'wrong', passed, total: task.tests.length, wrong }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

