export default (out) => [
  [/^call Lead Researcher /m.test(out), 'team.lead-calls-agent', 'the Lead never called the Researcher'],
  [/^call Researcher census /m.test(out), 'team.sub-uses-tool', 'the Researcher never used its tool'],
]
