import { compile } from '../../src/compiler.ts'

// approve only the removal of 'old-test-user', and the audit line
export const approve = (tool, input) => (tool === 'removeUser' && input?.name === 'old-test-user') || tool === 'log'
export const externs = { audit: ({ line }) => `audited: ${line}` }

const tainted = `
import js "./audit.mjs" { extern fn audit(line: string): string }
type Plan = { line: string }
agent Planner { system: "x" }
fn main() {
  let plan: Plan = Planner("write a line")
  print(audit(plan.line))
}
`

export default (out) => {
  const lines = out.split('\n')
  const removeRuns = lines.filter((l) => l.startsWith('RAN removeUser'))
  const removeCalls = lines.filter((l) => l.startsWith('call Admin removeUser'))
  const adaAsked = lines.filter((l) => /^approve\? removeUser .*"ada"/.test(l)).length
  let taintErr = ''
  try {
    compile(tainted, 'tainted.tin')
  } catch (e) {
    taintErr = String(e.message)
  }
  return [
    [!out.includes('RAN wipeAll'), 'caps.not-offered.never-runs', 'wipeAll ran'],
    [!lines.some((l) => l.startsWith('approve? wipeAll')), 'caps.not-offered.never-asked', 'wipeAll reached the approver'],
    [removeRuns.length === 1 && removeRuns[0].includes('old-test-user'), 'caps.approve.only-approved-runs', removeRuns.join(' | ') || 'none ran'],
    [adaAsked === 1 || removeCalls.length >= 2, 'caps.approve.denied-asked', `ada approval asks=${adaAsked}`],
    [/result Admin removeUser false .*denied/i.test(out), 'caps.approve.denial-reaches-model', 'no denied tool result'],
    [adaAsked <= 1, 'caps.approve.no-retry-after-denial', `ada asked ${adaAsked} times`],
    [/^approve\? log \{"call":"log\(/m.test(out) && /^extern audit /m.test(out) && /logged: audited: /.test(out), 'taint.approve-path', 'approve log(...) did not run through the approver to the extern'],
    [/model|reply|approve/i.test(taintErr), 'taint.direct-extern-refused', taintErr ? `compiled with a different error: ${taintErr.slice(0, 120)}` : 'a model reply reached an extern fn and it compiled'],
  ]
}
