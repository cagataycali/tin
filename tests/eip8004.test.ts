import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registrationFile, wellKnownFile, validateRegistration, validateWellKnown, domainVerifies, REGISTRATION_TYPE, agentImage } from '../src/eip8004.ts'

// The example registration file from the EIP-8004 text (comments removed), as a positive vector.
const SPEC_EXAMPLE = {
  type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
  name: 'myAgentName',
  description: 'A natural language description of the Agent, which MAY include what it does, how it works, pricing, and interaction methods',
  image: 'https://example.com/agentimage.png',
  services: [
    { name: 'web', endpoint: 'https://web.agentxyz.com/' },
    { name: 'A2A', endpoint: 'https://agent.example/.well-known/agent-card.json', version: '0.3.0' },
    { name: 'MCP', endpoint: 'https://mcp.agent.eth/', version: '2025-06-18' },
    { name: 'OASF', endpoint: 'ipfs://{cid}', version: '0.8', skills: [], domains: [] },
    { name: 'ENS', endpoint: 'vitalik.eth', version: 'v1' },
    { name: 'DID', endpoint: 'did:method:foobar', version: 'v1' },
    { name: 'email', endpoint: 'mail@myagent.com' },
  ],
  x402Support: false,
  active: true,
  registrations: [{ agentId: 22, agentRegistry: 'eip155:1:0x742d35Cc6634C0532925a3b844Bc454e4438f44e' }],
  supportedTrust: ['reputation', 'crypto-economic', 'tee-attestation'],
}

test('validator accepts the spec example with no problems', () => {
  assert.deepEqual(validateRegistration(SPEC_EXAMPLE), [])
})

test('validator catches every MUST', () => {
  const errs = (v: unknown) => validateRegistration(v).filter((p) => p.level === 'error').map((p) => p.path)
  assert.deepEqual(errs([]), [''])
  assert.deepEqual(errs({ ...SPEC_EXAMPLE, type: 'registration-v1' }), ['type'])
  assert.deepEqual(errs({ ...SPEC_EXAMPLE, name: '' }), ['name'])
  assert.deepEqual(errs({ ...SPEC_EXAMPLE, services: {} }), ['services'])
  assert.deepEqual(errs({ ...SPEC_EXAMPLE, services: [{ name: 'MCP', endpoint: 'http://x', version: '1' }] }), ['services[0].endpoint'])
  assert.deepEqual(errs({ ...SPEC_EXAMPLE, active: 'yes' }), ['active'])
  assert.deepEqual(errs({ ...SPEC_EXAMPLE, registrations: [{ agentId: 22 }] }), ['registrations[0].agentRegistry'])
  assert.deepEqual(errs({ ...SPEC_EXAMPLE, registrations: [{ agentId: -1, agentRegistry: 'eip155:1:0x12' }] }), ['registrations[0].agentId', 'registrations[0].agentRegistry'])
  assert.deepEqual(errs({ ...SPEC_EXAMPLE, supportedTrust: [1] }), ['supportedTrust'])
})

test('registrationFile for a deployed agent is valid; only the no-registration warning before --register', () => {
  const f = registrationFile('https://happy-otter-k3m9.tin.ad/', { name: 'Support', doc: 'Answers billing questions.', mcp: true })
  assert.equal(f.type, REGISTRATION_TYPE)
  assert.deepEqual(f.services, [
    { name: 'web', endpoint: 'https://happy-otter-k3m9.tin.ad/agents/Support' },
    { name: 'MCP', endpoint: 'https://happy-otter-k3m9.tin.ad/mcp', version: '2025-06-18' },
  ])
  assert.match(f.description, /^Answers billing questions\. POST \/agents\/Support/)
  assert.deepEqual(validateRegistration(f).map((p) => `${p.level}:${p.path}`), ['warning:registrations'])
  const reg = { agentId: 7, agentRegistry: 'eip155:84532:0x8004a6090Cd10A7288092483047B097295Fb8847' }
  const g = registrationFile('https://x.tin.ad', { name: 'Support', registrations: [reg] })
  assert.deepEqual(validateRegistration(JSON.parse(JSON.stringify(g))), [])
})

test('well-known file verifies the domain for exactly the registered agents', () => {
  const reg = { agentId: 7, agentRegistry: 'eip155:84532:0x8004a6090Cd10A7288092483047B097295Fb8847' }
  const wk = wellKnownFile([{ name: 'A', registrations: [reg] }, { name: 'B' }])
  assert.deepEqual(validateWellKnown(wk), [])
  assert.equal(domainVerifies(wk, reg), true)
  assert.equal(domainVerifies(wk, { ...reg, agentRegistry: reg.agentRegistry.toLowerCase() }), true)
  assert.equal(domainVerifies(wk, { ...reg, agentId: 8 }), false)
  assert.equal(domainVerifies({}, reg), false)
  assert.deepEqual(validateWellKnown(wellKnownFile([])), [])
})

test('agentImage is a small SVG with the escaped initial', () => {
  assert.match(agentImage('support'), /^<svg[^>]*>.*>S<\/text><\/svg>$/)
  assert.match(agentImage('<script>'), />S<\/text>/)
})

import { keccak256, selector, registerCalldata, decodeString, tokenUriCalldata, agentRegistryId } from '../src/eip8004.ts'

test('keccak256 and selectors match known Ethereum values', () => {
  assert.equal(Buffer.from(keccak256(new Uint8Array())).toString('hex'), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470')
  assert.equal(Buffer.from(keccak256(new TextEncoder().encode('x'.repeat(200)))).length, 32, 'multi-block input')
  assert.equal(selector('transfer(address,uint256)'), '0xa9059cbb')
  assert.equal(selector('tokenURI(uint256)'), '0xc87b56dd')
})

test('register(string) calldata is ABI-encoded; tokenURI result decodes', () => {
  const uri = 'https://brisk-otter-ab23.tin.ad/agents/Hello/registration.json'
  const c = registerCalldata(uri)
  assert.equal(c.slice(0, 10), selector('register(string)'))
  assert.equal(BigInt('0x' + c.slice(10, 74)), 32n)
  assert.equal(Number(BigInt('0x' + c.slice(74, 138))), uri.length)
  assert.equal((c.length - 10) % 64, 0)
  // the return of tokenURI has the same layout as the argument of register (offset, length, padded bytes)
  assert.equal(decodeString('0x' + c.slice(10)), uri)
  assert.equal(tokenUriCalldata(7), selector('tokenURI(uint256)') + '7'.padStart(64, '0'))
  assert.equal(agentRegistryId('base-sepolia'), 'eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e')
  assert.throws(() => agentRegistryId('mainnet'))
})
