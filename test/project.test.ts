import { afterEach, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, writeFile, rm, readdir } from 'node:fs/promises'
import { discover } from '../src/discover.js'
import { changesFor, digest, fingerprint, normalize, select } from '../src/edits.js'
import { scan, report, check } from '../src/engine.js'
import { markdown, sarif, weigh } from '../src/reports.js'
import { compareBuilds } from '../src/weight.js'
import { gzipSync } from 'node:zlib'
import type { Project, Proposal } from '../src/model.js'

const roots: string[] = []
async function fixture(files: Record<string, string | Buffer>) {
  const root = await mkdtemp(join(tmpdir(), 'shrink-discover-'))
  roots.push(root)
  for (const [name, value] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true })
    await writeFile(join(root, name), value)
  }
  return root
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 3 })
})

it('walks nested ignore rules and protects test inputs, release metadata and codegen samples', async () => {
  const root = await fixture({
    'app.js': 'export const x=1',
    '.gitignore': '*.cache\nignore/\n',
    'ignore/hidden.txt': 'skip',
    'src/.gitignore': '*.js\n!keep.js\n',
    'src/.shrinkignore': 'keep.js\n',
    'src/keep.js': 'ok',
    'src/skip.js': 'skip',
    'src/log.cache': 'skip',
    'playground/tools.js': 'fixture',
    'src/__testfixtures__/left.ts': 'fixture',
    'packages/foo/bench/load.ts': 'benchmark',
    'src/auto.ts': '// @generated\nexport function test(){}',
    'math_test.go': 'tests',
    'src/test_app.py': 'tests',
    'src/math.spec.ts': 'tests',
    'README.md': 'hello',
    'assets/photo.png': Buffer.from([0, 2, 0, 3]),
    '.env.local': 'skip',
    '.npmrc': 'skip',
    'private.pem': 'skip',
    '.git/ignore': 'skip',
    'dist/build.js': 'skip',
    'node_modules/thirdparty/index.js': 'skip',
    'sub/.git/config': 'skip',
    'sub/pkg.ts': 'skip',
  })
  const a = await discover(root, { exclude: ['assets/**'] })
  expect(a.warnings.join(' ')).toMatch(/nested repository/)
  expect(a.files.filter((f) => !f.protected).map((f) => f.path)).toEqual(['README.md', 'app.js'])
  expect(a.files.filter((f) => f.text === 'skip')).toEqual([])
  expect(a.files.find((f) => f.path === 'assets/photo.png')).toMatchObject({ text: null, protected: true })
  expect(a.files.find((f) => f.path === 'src/keep.js')).toMatchObject({ text: 'ok', protected: true })
  expect(a.files.filter((f) => f.text === 'fixture')).toHaveLength(2)
  expect(fingerprint(a)).toBe(fingerprint(await discover(root, { exclude: ['assets/**'] })))
  expect(fingerprint(a)).not.toBe(fingerprint(await discover(root)))
})
it('protects consumers and locks public evidence to a fingerprint without exposing original text', async () => {
  const root = await fixture({
    'page.html': '<p>private text</p>',
    'unused.png': Buffer.of(0, 4, 0),
    'used.png': Buffer.of(0, 5, 0),
    'protected.js': "const pic='used.png'",
  })
  const a = await scan(root, { only: ['asset'], exclude: ['protected.js'] })
  expect(a.findings.map((f) => f.path)).toEqual(['unused.png'])
  expect(JSON.stringify(report(a))).not.toContain('private text')
  expect(JSON.stringify(report(a))).not.toContain('"edits"')
  expect(await readdir(root)).not.toContain('.shrink')
})
it('keys an optional report cache on inputs, scope and protection, and never authorizes edits from it', async () => {
  const root = await fixture({ 'app.html': 'hello', 'old.svg': '<svg/>' })
  const opts = { cache: true, only: ['asset'] as ['asset'] }
  const cold = await scan(root, opts)
  const warm = await scan(root, opts)
  expect(cold.cached).toBe(false)
  expect(warm.cached).toBe(true)
  expect(warm.findings).toEqual(cold.findings)
  expect(warm.summary.eligible).toBe(1)
  await expect(
    check(warm, undefined, { argv: ['do-not-execute'], timeoutMs: 1000, maxRuns: 1 }),
  ).rejects.toThrow(/fresh/)
  expect((await scan(root, { ...opts, exclude: ['old.svg'] })).cached).toBe(false)
  await writeFile(join(root, 'app.html'), '<img src="old.svg">')
  const after = await scan(root, opts)
  expect(after.cached).toBe(false)
  expect(after.findings).toHaveLength(0)
})
it('identifies repeated assets in a build and keeps the original byte count', async () => {
  const root = await fixture({ 'x.js': 'a', 'lib/c.js': 'hello', 'duplicate.js': 'hello' })
  const result = await weigh(root)
  expect(result).toMatchObject({ files: 3, bytes: 11, duplicateBytes: 5 })
  expect(result.duplicates).toHaveLength(1)
})
it('weighs a gzip stream per file, with signed deltas and deterministic duplicate ordering', async () => {
  const files = { 'theme.css': 'x'.repeat(5000), 'ui.js': 'ready', 'app.js': 'ready', 'empty.html': '' }
  const root = await fixture(files)
  const current = await weigh(root, { gzip: true })
  const baseline = await weigh(await fixture({ 'app.js': 'v1', 'app.js.map': 'abc' }), { gzip: true })
  expect(current.gzipBytes).toBe(
    Object.values(files).reduce((sum, text) => sum + gzipSync(text, { level: 6 }).length, 0),
  )
  expect(current.duplicates).toEqual([{ path: 'ui.js', original: 'app.js', bytes: 5 }])
  const changes = compareBuilds(current, baseline)
  expect(changes).toMatchObject({ files: 2, bytes: 5005, duplicateBytes: 5 })
  expect(changes.groups.map((g) => [g.kind, g.bytes])).toEqual([
    ['CSS', 5000],
    ['JavaScript', 8],
    ['Source maps', -3],
    ['HTML', 0],
  ])
  const raw = await weigh(root)
  expect(() => compareBuilds(current, raw)).toThrow(/same compression/)
  await expect(weigh(root, { signal: AbortSignal.abort() })).rejects.toThrow()
})
it('encodes findings for SARIF and Markdown without changing file locations', async () => {
  const root = await fixture({ 'a.html': 'hello', 'files/space #x.svg': '<svg/>' })
  const a = await scan(root, { only: ['asset'] })
  expect(sarif(a).runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
    'files/space%20%23x.svg',
  )
  expect(markdown(a)).toContain('space &#35;x.svg')
})
it('reduces overlapping and stale requests to an explicit error', () => {
  const project = fixtureProject('abcdefghijk')
  const findings = normalize(project, [proposal(0, 5), proposal(3, 8), proposal(9, 10)])
  expect(select(findings)).toHaveLength(2)
  expect(() =>
    select(
      findings,
      findings.map((f) => f.id),
    ),
  ).toThrow(/Overlapping/)
  expect(() => select(findings, ['unknown'])).toThrow(/stale/)
  expect(() => changesFor(project, findings)).toThrow(/Conflicting/)
  expect(() => normalize(fixtureProject('🙂ow'), [proposal(0, 1)])).toThrow(/range/)
  const protectedProject = fixtureProject('safe')
  protectedProject.files[0].protected = true
  expect(normalize(protectedProject, [proposal(0, 3)])).toEqual([])
})
function fixtureProject(text: string): Project {
  return {
    root: '.',
    warnings: [],
    files: [
      {
        path: 'app.js',
        text,
        ext: '.js',
        protected: false,
        bytes: Buffer.byteLength(text),
        hash: digest(text),
      },
    ],
  }
}
function proposal(start: number, end: number): Proposal {
  return {
    path: 'app.js',
    line: 1,
    kind: 'code',
    title: 'Private',
    evidence: ['unused'],
    rule: 'unused',
    risk: 'safe',
    edits: [{ path: 'app.js', start, end, replacement: '' }],
  }
}
it('edits by UTF-16 offsets while keeping surrounding Unicode and EOL bytes intact', () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom('👍', 'a', 'é', '\r\n', '\uFEFF', ' ', '𐐷', '汉字'), {
        minLength: 2,
        maxLength: 60,
      }),
      (chunks) => {
        const project = fixtureProject(chunks.join(''))
        let at = 0
        const list = chunks
          .map((s) => {
            const start = at
            at += s.length
            return proposal(start, at)
          })
          .filter((_, i) => i % 2 === 0)
        const changes = changesFor(project, normalize(project, list).reverse())
        expect(changes[0].after?.equals(Buffer.from(chunks.filter((_, i) => i % 2 === 1).join('')))).toBe(
          true,
        )
      },
    ),
    { seed: 90210, numRuns: 100 },
  )
})
