// The wire lines live.mjs logs for every model request: betas (anthropic-beta) and x-tin-* headers.
export default function (out) {
  const wire = out.split('\n').filter((l) => l.startsWith('wire '))
  const beta = wire.filter((l) => l.startsWith('wire anthropic-beta=')).join(' ')
  return [
    [wire.includes('wire x-tin-live=options-23'), 'anthropic.headers.on_wire', `wire: ${wire.join(' | ') || 'none'}`],
    [beta.includes('interleaved-thinking-2025-05-14') && beta.includes('token-efficient-tools-2025-02-19'), 'anthropic.betas.on_wire', beta || 'no anthropic-beta'],
  ]
}
