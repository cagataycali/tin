// Extra checks the program can't make itself: streamed text (written by `on text`) equals the reply.
export default (raw) => {
  const out = raw.replace(/\nmodel \S* \d+\n/g, "")
  const s = /<stream>([\s\S]*?)<\/stream>/.exec(out)?.[1] ?? ''
  const r = /<reply>([\s\S]*?)<\/reply>/.exec(out)?.[1] ?? ''
  return [[s.trim().length > 0 && s.trim() === r.trim(), 'basic.stream', `streamed=${JSON.stringify(s)} reply=${JSON.stringify(r)}`]]
}
