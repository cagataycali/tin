// Read the standard library benchmark's tab-separated output. Check every result before
// publishing any times, including rows that only one implementation printed.
export function checkedResults(outputs) {
  const results = Object.create(null)
  for (const [lane, stdout] of outputs) {
    if (!stdout.trim()) throw new Error(`${lane}: no matching workloads`)
    for (const line of stdout.trimEnd().split(/\r?\n/)) {
      const [name, time, check, extra] = line.split('\t')
      const ns = Number(time)
      if (!name || !time || !Number.isFinite(ns) || ns <= 0 || !check || extra !== undefined) {
        throw new Error(`${lane}: invalid benchmark row ${JSON.stringify(line)}`)
      }
      const row = results[name] ??= Object.create(null)
      if (row[lane]) throw new Error(`${lane}: duplicate workload ${name}`)
      row[lane] = { ns, check }
    }
  }
  for (const [name, row] of Object.entries(results)) {
    for (const [lane] of outputs) if (!row[lane]) throw new Error(`${lane}: missing workload ${name}`)
    if (new Set(Object.values(row).map((v) => v.check)).size !== 1) {
      throw new Error(`${name}: checks differ (${Object.entries(row).map(([l, v]) => l + ' ' + v.check).join(', ')})`)
    }
  }
  return results
}
