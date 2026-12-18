import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomName, isGeneratedName, checkName, ADJECTIVES, NOUNS, RESERVED, BRANDS } from '../src/cloud-names.ts'

test('randomName: <adj>-<noun>-<4>, a valid DNS label, recognised as generated', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 2000; i++) {
    const n = randomName()
    assert.match(n, /^[a-z]+-[a-z]+-[a-km-np-z2-9]{4}$/)
    assert.ok(n.length <= 63)
    assert.ok(isGeneratedName(n), n)
    seen.add(n)
  }
  assert.ok(seen.size > 1990, 'names collide too often')
})

test('randomName: deterministic with a given byte source', () => {
  assert.equal(randomName(() => new Uint8Array([0, 0, 0, 1, 2, 3])), `${ADJECTIVES[0]}-${NOUNS[0]}-abcd`)
})

test('word lists: unique, lowercase, never a brand or reserved', () => {
  for (const list of [ADJECTIVES, NOUNS]) {
    assert.equal(new Set(list).size, list.length)
    for (const w of list) {
      assert.match(w, /^[a-z]+$/)
      assert.ok(!BRANDS.includes(w) && !RESERVED.has(w), w)
    }
  }
})

test('checkName: accepts ordinary names', () => {
  for (const n of ['my-agent', 'helpdesk', 'otterbot', 'acme-helpdesk', 'a1b']) assert.deepEqual(checkName(n), { ok: true }, n)
})

test('checkName: refuses reserved, malformed, punycode, generated and phishing names, with a fix', () => {
  const refused = ['www', 'api', 'admin', 'login', 'auth', 'app', 'docs', 'mail', 'My-Agent', 'ab', '-x1', 'x1-', '9lives',
    'xn--80ak6aa92e', 'a--b', 'a_b', 'happy-otter-k3m9', 'paypal', 'paypal-help', 'secure-apple-id', 'my-github-token',
    'wallet-login', 'coinbase-support', 'gooogle-x'.replace('ooo', 'oo'), 'x'.repeat(41)]
  for (const n of refused) {
    const r = checkName(n)
    assert.equal(r.ok, false, n)
    if (!r.ok) assert.ok(r.reason && r.fix, n)
  }
})

test('checkName: a brand inside a longer word is refused only for long brands', () => {
  assert.equal(checkName('mypaypalbot').ok, false)
  assert.equal(checkName('metaphor').ok, true) // "meta" is short; only the whole word is refused
  assert.equal(checkName('meta-bot').ok, false)
})
