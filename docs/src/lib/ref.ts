// The reference pages, in reading order.

export const refPages = [
  { slug: 'language', title: 'The language', lead: 'Declarations, values, types, functions and control flow.' },
  { slug: 'agents', title: 'Agents and tools', lead: 'Model calls, typed replies, tool approvals and grants.' },
  { slug: 'providers', title: 'Models', lead: 'Provider names, local models, keys and routing.' },
  { slug: 'stdlib', title: 'Standard library', lead: 'Built-in functions, modules and their signatures.' },
  { slug: 'cli', title: 'The tin command', lead: 'Run, check, test, build and deploy Tin programs.' },
  { slug: 'server', title: 'Servers', lead: 'HTTP routes, WebSockets and agent endpoints.' },
  { slug: 'payments', title: 'Payments', lead: 'Use x402 to request and make payments in USDC.' },
  { slug: 'cloud', title: 'tin.ad', lead: 'Deploy a server, manage secrets and inspect logs.' },
  { slug: 'robot', title: 'Robots', lead: 'Declare a robot, run a control loop and limit movement.' },
  { slug: 'mesh', title: 'Mesh', lead: 'Find peers over Zenoh and Bluetooth. Receive questions and one-way notes in a Bluetooth inbox.' },
  { slug: 'glossary', title: 'Words', lead: 'A short glossary of the terms used in Tin.' },
] as const
