// A small registry for the console's check and tests: @tin/text (pure) and @tin/web 0.1.0 → 0.2.0 that adds net.fetch.
import { memoryPkgStore, type PkgVersionRow } from './pkg.ts'

export function pkgFixture(owner: string, now: number) {
  const store = memoryPkgStore()
  const row = (name: string, version: string, caps: string[], at: number, description: string): PkgVersionRow => ({
    name, version, sha256: '0'.repeat(64), size: 4096, publisher: owner, publisherLogin: 'cagataycali', publishedAt: at, yankedAt: null, yankReason: null,
    description, manifest: { description, license: 'Apache-2.0', repository: '', deps: {} }, caps, api: {} as PkgVersionRow['api'],
    targets: { run: true, wasi: true, native: true }, readme: '', docs: {}, provenance: {}, signature: 'fixture',
  })
  store.addScope('tin', owner)
  return {
    store, signKey: {} as JsonWebKey,
    async seed() {
      for (const n of ['@tin/text', '@tin/web']) await store.claimName(n, owner, now)
      await store.insertVersion(row('@tin/text', '1.0.0', [], now - 86400_000, 'Small, pure text helpers: words, slugs, truncation, title case.'))
      await store.insertVersion(row('@tin/web', '0.1.0', ['approve'], now - 2 * 86400_000, 'Web tools for agents: fetch a page (after a person approves), read JSON from a URL.'))
      await store.insertVersion(row('@tin/web', '0.2.0', ['approve', 'net.fetch'], now - 3600_000, 'Web tools for agents: fetch a page (after a person approves), read JSON from a URL.'))
      await store.countDownload('@tin/text', '2026-11-20')
    },
  }
}
