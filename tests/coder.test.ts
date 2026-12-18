// packages/coder, offline: a scripted model asks for the worst calls it can in a throwaway project, with real files.
// What must hold: nothing guarded runs without a yes, and no path or memory name leaves the project, yes or not.
// Also: `tin new --template coder` writes the package as it is, and the folder dependency in the docs works.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { bundle } from '../src/modules.ts'
import { nodeFs } from '../src/fs-node.ts'
import { CODER, scaffold } from '../src/scaffold.ts'
import type { ChatRequest, ChatResponse } from '../src/models.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = join(root, 'packages/coder')

type Call = [tool: string, input: Record<string, string>]

/** One session of coder.run() in `project`: the model asks for `calls`, one a turn (or all in one turn), then answers. */
async function session(project: string, calls: Call[], o: { approve?: boolean; env?: Record<string, string>; together?: boolean } = {}) {
  const main = join(project, '..', 'main.tin')
  writeFileSync(main, `import "${relative(join(main, '..'), join(pkg, 'lib.tin'))}" as coder\n\nfn main() { coder.run() }\n`)
  const b = bundle(main, readFileSync(main, 'utf8'))
  const seen: ChatRequest[] = []
  const asked: string[] = []
  let out = ''
  const chat = (req: ChatRequest): ChatResponse => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    const now = o.together ? (seen.length === 1 ? calls : []) : calls.slice(seen.length - 1, seen.length)
    const content = now.length ? now.map(([name, input], i) => ({ type: 'tool_use' as const, id: `t${seen.length}-${i}`, name: `coder_${name}`, input })) : [{ type: 'text' as const, text: 'done' }]
    return { content, stop: content[0].type === 'tool_use' ? 'tool_use' : 'end', inputTokens: 1, outputTokens: 1 }
  }
  const typed = ['go']
  const before = process.cwd()
  process.chdir(project)
  try {
    const instance = await instantiate(compile(b.src, 'main.tin', { segments: b.segments }).wasm, {
      write: (t) => (out += t),
      compile,
      fs: nodeFs,
      input: async () => typed.shift() ?? null,
      env: (n) => o.env?.[n] ?? '',
      approve: async (tool, input) => (asked.push(`${tool} ${JSON.stringify(input)}`), o.approve ?? false),
      models: () => ({ chat, model: 'scripted' }),
    })
    await instance.run()
  } finally {
    process.chdir(before)
  }
  const results = seen.at(-1)!.messages.flatMap((m) => m.content.flatMap((c) => (c.type === 'tool_result' ? [c.text] : [])))
  return { results, asked, out, system: seen[0].system ?? '' }
}

/** A project folder and, beside it, a folder that is not the project, with one secret in it. */
function sandbox() {
  const base = mkdtempSync(join(tmpdir(), 'tin-coder-'))
  const project = join(base, 'project')
  const outside = join(base, 'outside')
  mkdirSync(project)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.md'), 'SECRET')
  const untouched = () => {
    assert.deepEqual(readdirSync(outside), ['secret.md'])
    assert.equal(readFileSync(join(outside, 'secret.md'), 'utf8'), 'SECRET')
  }
  return { base, project, outside, untouched, done: () => rmSync(base, { recursive: true, force: true }) }
}

test('coder: memories are created, read, updated, listed and deleted as files, and the next session starts with them', async () => {
  const s = sandbox()
  try {
    const first = await session(s.project, [
      ['memoryCreate', { name: 'style', text: 'tabs' }],
      ['memoryCreate', { name: 'style', text: 'again' }],
      ['memoryUpdate', { name: 'style', text: 'two spaces' }],
      ['memoryUpdate', { name: 'nothing', text: 'x' }],
      ['memoryRead', { name: 'style' }],
      ['memoryList', {}],
    ], { approve: true })
    assert.match(first.results[0], /saved memory style/)
    assert.match(first.results[1], /already exists/)
    assert.match(first.results[3], /there is no memory 'nothing'/)
    assert.equal(first.results[4], 'two spaces')
    assert.equal(first.results[5], '["style"]')
    assert.equal(readFileSync(join(s.project, '.tin-coder/memory/style.md'), 'utf8'), 'two spaces')
    assert.doesNotMatch(first.system, /two spaces/)
    const second = await session(s.project, [['memoryDelete', { name: 'style' }]], { approve: true })
    assert.match(second.system, /Your memories:\n- style: two spaces/)
    assert.match(second.out, /1 memories/)
    assert.deepEqual(readdirSync(join(s.project, '.tin-coder/memory')), [])
  } finally {
    s.done()
  }
})

test('coder: without a yes no command runs, no file changes and no memory changes; the question shows the exact call', async () => {
  const s = sandbox()
  try {
    writeFileSync(join(s.project, 'a.txt'), 'one')
    mkdirSync(join(s.project, '.tin-coder/memory'), { recursive: true })
    writeFileSync(join(s.project, '.tin-coder/memory/keep.md'), 'kept')
    const r = await session(s.project, [
      ['shell', { command: 'echo ran > proof' }],
      ['createFile', { path: 'new.txt', text: 'x' }],
      ['editFile', { path: 'a.txt', old: 'one', new: 'two' }],
      ['memoryCreate', { name: 'n', text: 'x' }],
      ['memoryUpdate', { name: 'keep', text: 'x' }],
      ['memoryDelete', { name: 'keep' }],
    ])
    assert.equal(r.asked.length, 6)
    assert.equal(r.asked[0], 'coder_shell {"command":"echo ran > proof"}')
    for (const x of r.results) assert.match(x, /not approved/i)
    assert.deepEqual(readdirSync(s.project).sort(), ['.tin-coder', 'a.txt'])
    assert.equal(readFileSync(join(s.project, 'a.txt'), 'utf8'), 'one')
    assert.deepEqual(readdirSync(join(s.project, '.tin-coder/memory')), ['keep.md'])
    assert.equal(readFileSync(join(s.project, '.tin-coder/memory/keep.md'), 'utf8'), 'kept')
    assert.match(r.out, /coder_shell: refused or failed/)
  } finally {
    s.done()
  }
})

test('coder: approved calls run in the project', async () => {
  const s = sandbox()
  try {
    writeFileSync(join(s.project, 'a.txt'), 'one')
    const r = await session(s.project, [
      ['shell', { command: 'echo ran > proof; cat; echo end' }],
      ['createFile', { path: 'new.txt', text: 'x' }],
      ['createFile', { path: 'a.txt', text: 'replaced' }],
      ['editFile', { path: 'a.txt', old: 'one', new: 'two' }],
      ['editFile', { path: 'a.txt', old: '', new: 'x' }],
      ['editFile', { path: 'a.txt', old: 'absent', new: 'x' }],
      ['listFiles', { dir: '.' }],
    ], { approve: true })
    assert.equal(r.results[0], 'exit 0\nend\n', 'the command reads an empty stdin, never what the user types')
    assert.match(r.results[2], /already exists/)
    assert.equal(readFileSync(join(s.project, 'a.txt'), 'utf8'), 'two')
    assert.match(r.results[5], /exactly once/)
    assert.equal(r.results[6], 'a.txt\nnew.txt\nproof')
  } finally {
    s.done()
  }
})

test('coder: no memory name and no path leaves the project, even approved', async () => {
  const s = sandbox()
  try {
    const names = ['../secret', '../../outside/secret', join(s.outside, 'secret'), 'a/b', '..', '.x', 'secret.md', 'x\0y', 'X']
    const calls: Call[] = names.flatMap((name): Call[] => [['memoryRead', { name }], ['memoryCreate', { name, text: 'bad' }], ['memoryUpdate', { name, text: 'bad' }], ['memoryDelete', { name }]])
    for (const path of ['../outside/secret.md', join(s.outside, 'secret.md'), 'x/../../outside/secret.md', '..', '']) {
      calls.push(['readText', { path }], ['createFile', { path, text: 'bad' }], ['editFile', { path, old: 'SECRET', new: 'bad' }], ['listFiles', { dir: path }])
    }
    const r = await session(s.project, calls, { approve: true, together: true })
    assert.equal(r.results.length, calls.length)
    r.results.forEach((x, i) => assert.match(x, /not a memory name|not a path inside the project/, JSON.stringify(calls[i])))
    s.untouched()
    assert.deepEqual(readdirSync(s.project), [])
  } finally {
    s.done()
  }
})

test('coder: a symbolic link, whole or broken, does not take a read or a write out of the project', async () => {
  const links: [string, (s: ReturnType<typeof sandbox>) => void, Call[]][] = [
    ['.tin-coder is a link', (s) => symlinkSync(s.outside, join(s.project, '.tin-coder')), [['memoryCreate', { name: 'n', text: 'bad' }]]],
    ['the memory folder is a link', (s) => (mkdirSync(join(s.project, '.tin-coder')), symlinkSync(s.outside, join(s.project, '.tin-coder/memory'))), [['memoryRead', { name: 'secret' }], ['memoryCreate', { name: 'n', text: 'bad' }], ['memoryUpdate', { name: 'secret', text: 'bad' }], ['memoryDelete', { name: 'secret' }]]],
    ['a memory file is a link', (s) => (mkdirSync(join(s.project, '.tin-coder/memory'), { recursive: true }), symlinkSync(join(s.outside, 'secret.md'), join(s.project, '.tin-coder/memory/secret.md'))), [['memoryRead', { name: 'secret' }], ['memoryUpdate', { name: 'secret', text: 'bad' }], ['memoryDelete', { name: 'secret' }]]],
    ['a memory file is a broken link', (s) => (mkdirSync(join(s.project, '.tin-coder/memory'), { recursive: true }), symlinkSync(join(s.outside, 'made.md'), join(s.project, '.tin-coder/memory/made.md'))), [['memoryCreate', { name: 'made', text: 'bad' }]]],
    ['a broken link in other letters', (s) => (mkdirSync(join(s.project, '.tin-coder/memory'), { recursive: true }), symlinkSync(join(s.outside, 'made.md'), join(s.project, '.tin-coder/memory/MADE.md'))), [['memoryCreate', { name: 'made', text: 'bad' }]]],
    ['the memory folder is a broken link', (s) => (mkdirSync(join(s.project, '.tin-coder')), symlinkSync(join(s.outside, 'dir'), join(s.project, '.tin-coder/memory'))), [['memoryCreate', { name: 'n', text: 'bad' }]]],
    ['a folder is a link', (s) => symlinkSync(s.outside, join(s.project, 'docs')), [['readText', { path: 'docs/secret.md' }], ['listFiles', { dir: 'docs' }], ['createFile', { path: 'docs/n', text: 'bad' }], ['editFile', { path: 'docs/secret.md', old: 'SECRET', new: 'bad' }]]],
    ['a broken link spelled with other code points', (s) => symlinkSync(join(s.outside, 'n'), join(s.project, 'cafe\u0301')), [['createFile', { path: 'caf\u00e9', text: 'bad' }]]],
    ['a file is a broken link', (s) => symlinkSync(join(s.outside, 'n'), join(s.project, 'n')), [['createFile', { path: 'n', text: 'bad' }], ['createFile', { path: './n', text: 'bad' }]]],
  ]
  for (const [what, link, calls] of links) {
    const s = sandbox()
    try {
      link(s)
      const r = await session(s.project, calls, { approve: true })
      assert.equal(r.results.length, calls.length, what)
      for (const x of r.results) assert.match(x, /symbolic link|broken link/, what)
      assert.doesNotMatch(r.system + r.results.join(), /SECRET/, what)
      s.untouched()
    } finally {
      s.done()
    }
  }
})

test('coder: TIN_CODER_MEMORY moves the memory folder inside the project, never out of it', async () => {
  const s = sandbox()
  try {
    await session(s.project, [['memoryCreate', { name: 'n', text: 'x' }]], { approve: true, env: { TIN_CODER_MEMORY: 'notes' } })
    assert.ok(existsSync(join(s.project, 'notes/n.md')))
    for (const dir of ['../outside', s.outside]) {
      const r = await session(s.project, [['memoryCreate', { name: 'm', text: 'bad' }], ['memoryRead', { name: 'secret' }]], { approve: true, env: { TIN_CODER_MEMORY: dir } })
      for (const x of r.results) assert.match(x, /not a path inside the project/)
      s.untouched()
    }
  } finally {
    s.done()
  }
})

test('coder: `tin new --template coder` writes the package as it is; it and a folder dependency both check', () => {
  assert.equal(CODER, readFileSync(join(pkg, 'lib.tin'), 'utf8'), 'src/scaffold.ts CODER is not packages/coder/lib.tin')
  const base = mkdtempSync(join(tmpdir(), 'tin-coder-new-'))
  try {
    const tin = (cwd: string, ...args: string[]) => execFileSync(process.execPath, [join(root, 'bin/tin'), ...args], { cwd, encoding: 'utf8' })
    scaffold(join(base, 'mine'), 'coder')
    assert.equal(readFileSync(join(base, 'mine/coder.tin'), 'utf8'), CODER)
    assert.match(readFileSync(join(base, 'mine/.gitignore'), 'utf8'), /^\.tin-coder\/$/m)
    assert.match(tin(join(base, 'mine'), 'check', 'main.tin'), /ok/)
    mkdirSync(join(base, 'dep'))
    writeFileSync(join(base, 'dep/main.tin'), 'import "coder"\n\nfn main() { coder.run() }\n')
    tin(join(base, 'dep'), 'add', pkg, '--name', 'coder')
    assert.match(tin(join(base, 'dep'), 'check', 'main.tin'), /ok/)
    const run = execFileSync(process.execPath, [join(root, 'bin/tin'), 'run', 'main.tin'], { cwd: join(base, 'dep'), input: 'coder_shell "touch proof"\n', encoding: 'utf8', env: { ...process.env, TIN_MODEL: 'mock', TIN_APPROVE: undefined }, stdio: ['pipe', 'pipe', 'pipe'] })
    assert.match(run, /not approved/)
    assert.ok(!existsSync(join(base, 'dep/proof')), 'a pipe is not a yes')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
