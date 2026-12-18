// What a published CLI manifest (https://tin.ad/cli/latest.txt) must hold. One rule, used twice: cloud/publish-cli.mjs
// refuses to upload a manifest that breaks it, and scripts/release-check.mjs fails when the live one does.
// (0.1.0-e3d5a67 shipped with only tinc_darwin-arm64: zig was not on PATH and the Linux error was caught as a warning.)

/** The tinc builds every full publish carries: the docs promise a no-Node install on macOS arm64 and Linux arm64/x64. */
export const TINC_TARGETS = ['darwin-arm64', 'linux-arm64', 'linux-x64']

/**
 * Problems with a manifest's text, [] when it is complete. `opts.linux === false` (publish --no-linux) or
 * `opts.tinc === false` (--no-tinc) drop the matching requirements, for a publish that leaves them out on purpose.
 */
export function manifestProblems(text, opts = {}) {
  const lines = new Map()
  for (const l of text.split('\n')) {
    const i = l.indexOf('=')
    if (i > 0) lines.set(l.slice(0, i), l.slice(i + 1).trim())
  }
  const problems = []
  for (const k of ['version', 'file', 'commit']) if (!lines.get(k)) problems.push(`no ${k}=`)
  if (!/^[0-9a-f]{64}$/.test(lines.get('sha256') ?? '')) problems.push('no sha256= (64 hex)')
  const fileSha = (k) => {
    const v = lines.get(k)
    if (!v) return problems.push(`no ${k}=`)
    if (!/^\S+\.(?:tgz|sh) [0-9a-f]{64}$/.test(v)) problems.push(`${k}= is not "<file> <sha256>": ${v}`)
  }
  fileSha('native_tools')
  if (opts.tinc !== false) {
    for (const t of TINC_TARGETS) if (opts.linux !== false || !t.startsWith('linux-')) fileSha(`tinc_${t}`)
  }
  return problems
}
