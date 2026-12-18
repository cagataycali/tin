// `tin build <file> --target <platform>` and `tin deploy <file> --target <platform>` (Node only).
// Kept out of cli.ts so the server and cloud lanes can edit the CLI without colliding: cli.ts calls
// deployCli for these two shapes and nothing else.

import { readFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { CompileError } from './compiler.ts'
import { formatTargetErrors, TARGET_NAMES, TARGETS } from './deploy.ts'
import type { Manifest, Target } from './deploy.ts'
import { buildServerDir, buildTarget, noEndpoints } from './deploy-build.ts'
import { deploy, runCommand } from './deploy-run.ts'

/** Ask for a secret on the terminal without echoing it. */
async function askHidden(name: string, why: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) return undefined
  process.stdout.write(`  ${name} (${why}, not shown, not saved): `)
  const stdin = process.stdin
  stdin.setRawMode(true)
  stdin.resume()
  let value = ''
  return new Promise((resolve) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onData)
          process.stdout.write('\n')
          return resolve(value || undefined)
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false)
          process.exit(130)
        }
        if (ch === '\u007f') value = value.slice(0, -1)
        else value += ch
      }
    }
    stdin.on('data', onData)
  })
}

async function askYesNo(question: string): Promise<boolean | undefined> {
  if (!process.stdin.isTTY) return undefined
  const { createInterface } = await import('node:readline')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise<string>((r) => rl.question(`  ${question} [y/N] `, r))
  rl.close()
  return /^y(es)?$/i.test(answer.trim())
}

/** One line at build time about agents without an endpoint, so that a missing `agents:` entry is not a surprise: the
 *  note when none has one (src/server-check.ts noEndpointsNote), else the names left out. */
const sayEndpoints = (r: { note?: string; manifest: Manifest }) => {
  if (r.note) console.error(r.note)
  else if (r.manifest.unlisted?.length) console.log(`  no endpoint for: ${r.manifest.unlisted.join(', ')} (a build serves the agents listed in \`agents: [...]\`)`)
}

export async function deployCli(cmd: 'build' | 'deploy', file: string | undefined, target: string | undefined, out: string | undefined, flags: Set<string> = new Set(), repo?: string): Promise<number> {
  if (!file) {
    console.error(`tin ${cmd}: which file?  tin ${cmd} app.tin --target cloudflare`)
    return 2
  }
  if (!target) {
    console.error(`tin deploy: which platform? --target ${TARGET_NAMES.join('|')}`)
    return 2
  }
  if (target === 'server' && cmd === 'build') {
    if (!file) return 2
    try {
      const r = buildServerDir(file, readFileSync(file, 'utf8'), out ?? join('dist', 'server'))
      console.log(`${r.dir}/  ${r.files.filter((f) => !f.startsWith('tin/')).join(', ')} (+ the Tin runtime in tin/)\n  run it: node ${join(r.dir, 'node.js')}   (or import worker.js on a Workers-shaped host)`)
      sayEndpoints(r)
      return 0
    } catch (e) {
      console.error(e instanceof CompileError ? e.message : `tin: ${(e as Error).message}`)
      return 1
    }
  }
  if (!TARGET_NAMES.includes(target as Target)) {
    console.error(`tin ${cmd}: unknown target '${target}' (targets: ${cmd === 'build' ? 'js, wasi, server, ' : ''}${TARGET_NAMES.join(', ')})`)
    return 2
  }
  const t = target as Target
  let src: string
  try {
    src = readFileSync(file, 'utf8')
  } catch {
    console.error(`tin: cannot read ${file}`)
    return 2
  }
  const dir = out ?? join('dist', t)
  let r: ReturnType<typeof buildTarget>
  try {
    if (repo !== undefined && !/^https:\/\/github\.com\/[^/]+\/[^/]+/.test(repo)) {
      console.error(`tin build: --repo wants a GitHub URL, like https://github.com/you/hello (got '${repo}')`)
      return 2
    }
    // the button points at the build folder inside the repo: -o is taken relative to the repo root
    r = buildTarget(file, src, t, dir, undefined, repo ? { repo, dir: isAbsolute(dir) ? undefined : dir } : undefined)
  } catch (e) {
    if (e instanceof CompileError) {
      console.error(e.message)
      return 1
    }
    console.error(`tin: ${(e as Error).message}`)
    return 1
  }
  if (!r.ok) {
    console.error(formatTargetErrors(file, t, r.errors))
    return 1
  }
  console.log(`${dir}/  ${TARGETS[t].label}: ${r.files.filter((f) => !f.startsWith('tin/')).join(', ')} (+ the Tin runtime in tin/)`)
  // a build that answers nothing is written; it is not worth a deployment, so deploy stops here
  const silent = cmd === 'deploy' && t !== 'pages' ? noEndpoints(r.manifest) : undefined
  if (silent) {
    console.error(`error[${silent.code}]: ${silent.message}\n  --> ${file} (--target ${t})\n  = fix: ${silent.fix}`)
    return 1
  }
  sayEndpoints(r)
  if (cmd === 'build') {
    const secrets = r.manifest.secrets.filter((s) => s.required).map((s) => s.name)
    if (secrets.length) console.log(`  secrets it reads (not in the build): ${secrets.join(', ')}`)
    console.log(repo ? `  commit ${dir}/ and push: ${dir}/DEPLOY.md has the Deploy button` : `  next: tin deploy ${basename(file)} --target ${t}   (or see ${dir}/DEPLOY.md)`)
    return 0
  }
  console.log(`deploying ${r.manifest.name} to ${TARGETS[t].label}`)
  const d = await deploy(dir, r.manifest, t, {
    log: (s) => console.log(s),
    env: (n) => process.env[n],
    askSecret: askHidden,
    confirm: askYesNo,
    yes: flags.has('--yes'),
    allowAccessKeys: flags.has('--allow-access-keys'),
    run: (c, a, o) => {
      const res = runCommand(c, a, o)
      if (!o.quiet && res.stdout) process.stdout.write(res.stdout.split('\n').map((l) => (l ? `  | ${l}` : l)).join('\n'))
      return res
    },
  })
  if (!d.ok) {
    console.error(`tin deploy: ${d.message}`)
    return 1
  }
  console.log(`\nlive: ${d.url ?? '(the platform did not print a URL)'}`)
  return 0
}
