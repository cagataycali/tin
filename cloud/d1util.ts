// Small helpers for D1 queries (cloud/obs.ts, cloud/spans.ts).

/** D1 binds at most 100 parameters per statement: run an IN list in chunks. */
export const D1_MAX_PARAMS = 100
export async function inChunks(xs: string[], run: (chunk: string[]) => Promise<{ results: unknown[] }>, room = D1_MAX_PARAMS - 10): Promise<any[]> {
  const out: any[] = []
  for (let i = 0; i < xs.length; i += room) out.push(...((await run(xs.slice(i, i + room))).results as any[]))
  return out
}

