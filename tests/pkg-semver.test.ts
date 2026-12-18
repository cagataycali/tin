// Versions, ranges, minimal version selection and the API semver check (src/pkg-semver.ts).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compare, diffApi, mustVersion, parseRange, satisfies, select, semverProblem, type Source } from '../src/pkg-semver.ts'

const v = mustVersion
const ok = (ver: string, range: string) => satisfies(v(ver), parseRange(range))

test('order: numbers, then pre-releases below their release', () => {
  const sorted = ['1.0.0', '1.0.0-alpha', '0.9.9', '1.0.0-alpha.2', '1.0.0-beta', '1.10.0', '1.2.0'].map(v).sort(compare)
  assert.deepEqual(sorted.map((x) => `${x.major}.${x.minor}.${x.patch}${x.pre ? '-' + x.pre : ''}`), ['0.9.9', '1.0.0-alpha', '1.0.0-alpha.2', '1.0.0-beta', '1.0.0', '1.2.0', '1.10.0'])
  assert.throws(() => v('1.2'), /not a version/)
  assert.throws(() => v('01.2.3'), /not a version/)
})

test('ranges stay on the compatible line', () => {
  assert.ok(ok('1.9.0', '^1.2') && ok('1.2.0', '1.2') && !ok('2.0.0', '^1.2') && !ok('1.1.9', '^1.2'))
  assert.ok(ok('0.3.9', '^0.3') && !ok('0.4.0', '^0.3'))
  assert.ok(ok('0.0.4', '0.0.4') && !ok('0.0.5', '0.0.4'))
  assert.ok(ok('1.2.9', '~1.2') && !ok('1.3.0', '~1.2'))
  assert.ok(ok('1.2.3', '=1.2.3') && !ok('1.2.4', '=1.2.3'))
  assert.ok(!ok('1.3.0-beta', '^1.2'), 'no surprise pre-releases')
  assert.ok(ok('1.3.0-beta.2', '^1.3.0-beta'))
  assert.throws(() => parseRange('>=1'), /write/)
  assert.throws(() => parseRange('=1.2'), /full version/)
})

function registry(spec: Record<string, Record<string, Record<string, string>>>, yanked: string[] = []): Source {
  return {
    versions: (n) => Object.keys(spec[n] ?? {}).map((version) => ({ version, yanked: yanked.includes(`${n}@${version}`) })),
    deps: (n, ver) => spec[n][ver],
  }
}

test('MVS: the highest minimum wins, nothing newer is picked on its own', () => {
  const src = registry({
    a: { '1.0.0': { c: '^1.1' }, '1.1.0': { c: '^1.3' } },
    b: { '1.0.0': { c: '^1.2' } },
    c: { '1.1.0': {}, '1.2.0': {}, '1.3.0': {}, '1.9.0': {} },
  })
  const sel = select([{ name: 'a', range: '^1.0', by: 'tin.toml' }, { name: 'b', range: '^1', by: 'tin.toml' }], src)
  // a 1.0.0 (lowest matching), c = max(1.1, 1.2) = 1.2.0; 1.9.0 exists but nobody asked for it
  assert.deepEqual([...sel], [['a', '1.0.0'], ['b', '1.0.0'], ['c', '1.2.0']])
  // the same input gives the same answer every time
  assert.deepEqual([...select([{ name: 'b', range: '^1', by: 'tin.toml' }, { name: 'a', range: '^1.0', by: 'tin.toml' }], src)], [...sel])
})

test('MVS: a lock is a floor; yanked versions are never newly picked but a locked one keeps working', () => {
  const src = registry({ a: { '1.0.0': {}, '1.1.0': {}, '1.2.0': {} } }, ['a@1.1.0'])
  assert.equal(select([{ name: 'a', range: '^1.0', by: 'tin.toml' }], src, { a: '1.1.0' }).get('a'), '1.1.0')
  assert.equal(select([{ name: 'a', range: '^1.0.1', by: 'tin.toml' }], src).get('a'), '1.2.0')
  assert.equal(select([{ name: 'a', range: '^1.2', by: 'tin.toml' }], src, { a: '1.1.0' }).get('a'), '1.2.0', 'a raised range moves past the lock')
  assert.throws(() => select([{ name: 'a', range: '=1.1.0', by: 'tin.toml' }], src), /no version matches =1.1.0/)
})

test('MVS: two majors, or a ~ range below the pick, are errors that name who asked', () => {
  const src = registry({ a: { '1.0.0': { c: '^1' } }, b: { '1.0.0': { c: '^2' } }, c: { '1.0.0': {}, '2.0.0': {} }, d: { '1.0.0': { c: '~1.0' } }, e: { '1.0.0': {}, '1.5.0': {} } })
  assert.throws(() => select([{ name: 'a', range: '1', by: 'tin.toml' }, { name: 'b', range: '1', by: 'tin.toml' }], src), /two incompatible lines.*1\.x by a@1\.0\.0 and 2\.x by b@1\.0\.0/)
  const src2 = registry({ x: { '1.0.0': { e: '~1.0' } }, y: { '1.0.0': { e: '^1.5' } }, e: { '1.0.0': {}, '1.5.0': {} } })
  assert.throws(() => select([{ name: 'x', range: '1', by: 'tin.toml' }, { name: 'y', range: '1', by: 'tin.toml' }], src2), /y@1\.0\.0 needs 1\.5\.0, but x@1\.0\.0 asks for ~1\.0/)
  assert.throws(() => select([{ name: 'nope', range: '1', by: 'tin.toml' }], src), /no package named nope/)
})

test('semver the compiler enforces: a removed or changed signature needs the breaking bump', () => {
  const v1 = { 'fn parse': 'fn parse(s: string): Json', 'fn show': 'fn show(j: Json): string' }
  const gone = diffApi(v1, { 'fn parse': 'fn parse(s: string): Json' })
  assert.match(semverProblem(v('1.0.0'), v('1.0.1'), gone), /removed  fn show[\s\S]*publish it as 2\.0\.0/)
  assert.match(semverProblem(v('1.0.0'), v('1.1.0'), gone), /minor release/)
  assert.equal(semverProblem(v('1.0.0'), v('2.0.0'), gone), '')
  const changed = diffApi(v1, { ...v1, 'fn parse': 'fn parse(s: string): Result<Json, string>' })
  assert.match(semverProblem(v('1.0.0'), v('1.0.1'), changed), /changed  fn parse\(s: string\): Json\n\s+→\s+fn parse\(s: string\): Result<Json, string>/)
  const added = diffApi(v1, { ...v1, 'fn tidy': 'fn tidy(j: Json): Json' })
  assert.match(semverProblem(v('1.0.0'), v('1.0.1'), added), /added    fn tidy[\s\S]*1\.1\.0/)
  assert.equal(semverProblem(v('1.0.0'), v('1.1.0'), added), '')
  // 0.x: the minor is the breaking bump, additions are fine in a patch
  assert.match(semverProblem(v('0.3.0'), v('0.3.1'), gone), /publish it as 0\.4\.0/)
  assert.equal(semverProblem(v('0.3.0'), v('0.4.0'), gone), '')
  assert.equal(semverProblem(v('0.3.0'), v('0.3.1'), added), '')
  assert.match(semverProblem(v('1.0.0'), v('1.0.0'), diffApi(v1, v1)), /not above 1\.0\.0/)
})

test('critic B7: requirements of a version that was not selected do not count', () => {
  const src = registry({ a: { '1.0.0': { c: '~1.1' }, '1.3.0': { c: '^1.5' } }, b: { '1.0.0': { a: '^1.3' } }, c: { '1.1.0': {}, '1.5.0': {} } })
  const sel = select([{ name: 'a', range: '^1.0', by: 'tin.toml' }, { name: 'b', range: '^1', by: 'tin.toml' }], src)
  assert.deepEqual([...sel], [['a', '1.3.0'], ['b', '1.0.0'], ['c', '1.5.0']])
})

test('semver pre-release numbers have no leading zeros', () => {
  assert.equal(mustVersion('1.0.0-1').pre, '1')
  assert.equal(mustVersion('1.0.0-0a').pre, '0a')
  assert.throws(() => mustVersion('1.0.0-01'), /not a version/)
})
