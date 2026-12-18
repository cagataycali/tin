// tin mesh ca | cert NAME [--serves a,b] [--ca DIR] [--out DIR] | whoami: mesh identities (src/mesh-pki.ts, strands format)
import { DEFAULT_CA, DEFAULT_IDENTITY, issue, makeCa } from './mesh-pki.ts'
import { identityDir, loadIdentity } from './mesh-identity.ts'

const opt = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)

export function meshCli(args: string[]): number {
  const [sub, ...rest] = args
  try {
    if (sub === 'ca') {
      const dir = makeCa(opt(rest, '--ca') ?? DEFAULT_CA)
      console.log(`mesh CA in ${dir} (keep ca.key on one machine); issue identities with \`tin mesh cert NAME\``)
      return 0
    }
    if (sub === 'cert') {
      const name = rest.find((a, i) => !a.startsWith('--') && !['--ca', '--out', '--serves'].includes(rest[i - 1]))
      if (!name) { console.error('tin mesh cert: which name? tin mesh cert NAME [--serves arm-*,so101] [--ca DIR] [--out DIR]'); return 2 }
      const serves = (opt(rest, '--serves') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      const out = issue(opt(rest, '--ca') ?? DEFAULT_CA, name, opt(rest, '--out') ?? DEFAULT_IDENTITY, serves)
      console.log(`identity ${JSON.stringify(name)} in ${out} (${serves.length ? `answers for ${serves.join(', ')}` : 'answers for no device'}); strands-robots accepts it too`)
      return 0
    }
    if (sub === 'whoami') {
      const dir = identityDir()
      if (!dir) { console.log('no mesh identity (tin mesh ca, then tin mesh cert NAME)'); return 1 }
      const id = loadIdentity(dir)
      console.log(`${id.name} (${dir})${id.serves.length ? `, serves ${id.serves.join(', ')}` : ''}`)
      return 0
    }
    console.error('usage: tin mesh ca [--ca DIR] | tin mesh cert NAME [--serves PATTERNS] [--ca DIR] [--out DIR] | tin mesh whoami')
    return 2
  } catch (e: any) {
    console.error(`tin mesh: ${e?.message ?? e}`)
    return 2
  }
}
