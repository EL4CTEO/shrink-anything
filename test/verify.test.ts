import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { discover } from '../src/discover.js'
import type { Finding, VerifyOptions } from '../src/model.js'
import { verify } from '../src/verify/index.js'
import { runCheck } from '../src/verify/run.js'

function directory() {
  const root = mkdtempSync(join(tmpdir(), 'shrink verify '))
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 3 }))
  return root
}

function fixture(code: string, extra: Record<string, string> = {}) {
  const root = directory()
  const files = {
    'check.mjs': 'import fs from "node:fs";\n' + code,
    'a.txt': 'alpha',
    'b.txt': 'beta',
    'c.txt': 'gamma',
    'd.txt': 'delta',
    'tests/suite.js': '/* original test */',
    ...extra,
  }
  for (const [file, text] of Object.entries(files)) {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  return root
}

function cut(id: string): Finding {
  const path = id + '.txt'
  return {
    path,
    id,
    title: 'remove ' + id,
    rule: 'test.remove',
    risk: 'safe',
    kind: 'file',
    line: 1,
    bytes: 1,
    evidence: [],
    edits: [{ path, delete: true }],
  }
}

const options: VerifyOptions = { argv: [process.execPath, 'check.mjs'], timeoutMs: 5000, maxRuns: 20 }

test('baseline and trials get independent copies of uncommitted inputs and installed packages', async () => {
  const root = fixture(
    `
    import assert from 'node:assert/strict'
    assert.equal(process.env.INIT_CWD, process.cwd())
    assert.equal(fs.readFileSync(process.argv[2], 'utf8'), 'dirty')
    assert.ok(process.argv[2].startsWith(process.cwd()))
    for (const name of ['.git', '.shrink', '.env', 'dist', 'marker']) assert.ok(!fs.existsSync(name))
    assert.equal(fs.readFileSync('node_modules/local/entry.js', 'utf8'), 'original')
    fs.writeFileSync('node_modules/local/entry.js', 'modified')
    fs.writeFileSync('marker', 'done')
    fs.mkdirSync('dist')
    fs.writeFileSync('dist/compiled.js', 'generated')
    console.log(process.cwd())
  `,
    {
      '.git/HEAD': 'metadata',
      '.shrink/session': 'undo',
      '.env': 'omitted',
      'node_modules/local/entry.js': 'original',
      'untracked.txt': 'dirty',
    },
  )
  const plan = await verify(await discover(root), [cut('a')], {
    ...options,
    argv: [...options.argv, join(root, 'untracked.txt')],
  })
  expect(plan.baseline.ok, plan.baseline.output).toBe(true)
  expect(plan.accepted).toEqual(['a'])
  for (const check of [plan.baseline, plan.trials[0].check]) {
    expect(check.output).toContain('shrink-')
    expect(existsSync(check.output)).toBe(false)
  }
  expect(existsSync(join(root, 'marker'))).toBe(false)
  expect(readFileSync(join(root, 'node_modules/local/entry.js'), 'utf8')).toBe('original')
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha')
})

test('verification redirects both spellings of a project root, even for nonexistent outputs', async (context) => {
  const root = fixture(`
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    const [existing, output, other] = process.argv.slice(2)
    assert.equal(existing, join(process.cwd(), 'a.txt'))
    assert.equal(output, '--output=' + join(process.cwd(), 'build', 'new.txt'))
    assert.ok(other.endsWith('alias-sibling'))
    assert.ok(!other.startsWith(process.cwd()))
  `)
  const base = directory()
  const alias = join(base, 'alias')
  try {
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') context.skip('Directory links unavailable')
    throw error
  }
  const project = await discover(alias)
  const result = await verify(project, [], {
    ...options,
    argv: [
      ...options.argv,
      join(project.root, 'a.txt'),
      '--output=' + join(alias, 'build', 'new.txt'),
      alias + '-sibling',
    ],
  })
  expect(result.baseline.ok, result.baseline.output).toBe(true)
})

test('isolates bad cuts and never accepts incompatible edits independently', async () => {
  const root = fixture(`
    if (!fs.existsSync('b.txt') || (!fs.existsSync('a.txt') && !fs.existsSync('d.txt'))) {
      process.exitCode = 1
    }
    console.log('Tests  3 passed (3)')
  `)
  const result = await verify(await discover(root), ['a', 'b', 'c', 'd'].map(cut), options)
  expect(result.accepted).toEqual(['a', 'c'])
  expect(result.rejected).toEqual(['b', 'd'])
  expect(result.skipped).toEqual([])
  expect(result.trials[0].ids).toEqual(['a', 'b', 'c', 'd'])
  expect(result.trials.map((t) => t.ids.join(''))).toEqual(['abcd', 'ab', 'a', 'acd', 'ac'])
  expect(result.trials.filter((t) => t.check.ok).at(-1)?.ids).toEqual(result.accepted)
  expect(result.trials.every((t) => t.check.tests === 3)).toBe(true)
}, 15_000)

test('limits candidate runs and distinguishes unresolved work from proven failures', async () => {
  const root = fixture("if (!fs.existsSync('c.txt')) process.exitCode = 1")
  const result = await verify(await discover(root), ['a', 'b', 'c', 'd'].map(cut), { ...options, maxRuns: 2 })
  expect(result.trials).toHaveLength(2)
  expect(result.accepted).toEqual(['a', 'b'])
  expect(result.rejected).toEqual([])
  expect(result.skipped).toEqual(['c', 'd'])
})

test.each([
  ['process.exitCode = 7', /code 7/],
  ['console.log("Tests 2 skipped (2)")', /no passing tests/i],
  ['fs.writeFileSync("tests/suite.js", "changed")', /changed project input: tests\/suite.js/],
  ['fs.writeFileSync("tests/new.js", "changed")', /changed project input: tests\/new.js/],
])('rejects invalid baseline: %s', async (code, reason) => {
  const root = fixture(code)
  const result = await verify(await discover(root), [cut('a')], options)
  expect(result.baseline.ok).toBe(false)
  expect(result.baseline.reason).toMatch(reason)
  expect(result.skipped).toEqual(['a'])
  expect(result.trials).toEqual([])
  expect(readFileSync(join(root, 'tests/suite.js'), 'utf8')).toBe('/* original test */')
})

test.each([
  ["console.log('Tests: 1 passed, 1 skipped, 2 total')", /fell from 2 to 1/],
  ["console.log('All good')", /stopped reporting/],
  ["fs.writeFileSync('a.txt','alpha')", /changed project input: a.txt/],
])('rejects a green exit that loses evidence: %s', async (action, reason) => {
  const root = fixture(`
    if (fs.existsSync('a.txt')) console.log('Tests: 2 passed, 2 total')
    else { ${action} }
    process.stdout.write('x'.repeat(100000) + 'tail')
  `)
  const result = await verify(await discover(root), [cut('a')], options)
  expect(result.rejected).toEqual(['a'])
  expect(result.baseline.tests).toBe(2)
  const check = result.trials[0].check
  expect(check.code).toBe(0)
  expect(check.reason).toMatch(reason)
  expect(check.output.length).toBeLessThanOrEqual(4096)
  expect(check.output.endsWith('tail')).toBe(true)
})

test('runs a baseline alone with literal argv, including shell metacharacters', async () => {
  const root = fixture('console.log(JSON.stringify(process.argv.slice(2)))')
  const args = ['two words', 'a "quote"', 'a&b', '|', '$(expr)', '%PATH%', '', 'été']
  const result = await verify(await discover(root), [], { ...options, argv: [...options.argv, ...args] })
  expect(result.baseline.ok).toBe(true)
  expect(JSON.parse(result.baseline.output)).toEqual(args)
  expect(result.trials).toEqual([])
})

test('real node --test counts and ranged edits on the same input are cumulative', async () => {
  const root = fixture(`
    import test from 'node:test'
    import assert from 'node:assert/strict'
    const text = fs.readFileSync('a.txt', 'utf8')
    test('keeps middle', () => assert.ok(text.includes('ph')))
    test('conditional', {skip: text === 'ph'}, () => {})
  `)
  const edits: Finding[] = [
    [0, 2],
    [4, 5],
  ].map(([start, end]) => ({
    ...cut('a'),
    id: String(start),
    edits: [{ path: 'a.txt', start, end, replacement: '' }],
  }))
  const plan = await verify(await discover(root), edits, {
    ...options,
    argv: [process.execPath, '--test', 'check.mjs'],
  })
  expect(plan.baseline.tests, plan.baseline.output).toBe(2)
  expect(plan.trials[0].check.tests).toBe(1)
  expect(plan.accepted).toEqual(['0'])
  expect(plan.rejected).toEqual(['4'])
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('alpha')
}, 15_000)

test('resolves a local command shim, including Windows cmd wrappers', async () => {
  const windows = process.platform === 'win32'
  const name = 'node_modules/.bin/check-local' + (windows ? '.cmd' : '')
  const root = fixture('console.log(process.argv[2])', {
    [name]: windows ? '@echo off\r\nnode check.mjs %*\r\n' : '#!/bin/sh\nexec node check.mjs "$@"\n',
  })
  if (!windows) chmodSync(join(root, name), 0o755)
  const result = await verify(await discover(root), [], {
    ...options,
    argv: ['check-local', 'two words & a | b'],
  })
  expect(result.baseline.ok, result.baseline.output).toBe(true)
  expect(result.baseline.output).toBe('two words & a | b')
})

test('rejects a stale checkout before running a command', async () => {
  const root = fixture('process.exitCode = 1')
  const project = await discover(root)
  writeFileSync(join(root, 'a.txt'), 'changed')
  await expect(verify(project, [], options)).rejects.toThrow(/changed since scan/)
})

test('remaps internal links and refuses external links', async (context) => {
  const root = fixture("fs.writeFileSync('alias/marker', 'copy')")
  const kind = process.platform === 'win32' ? 'junction' : 'dir'
  try {
    symlinkSync(join(root, 'tests'), join(root, 'alias'), kind)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') context.skip('Directory links unavailable')
    throw error
  }
  const result = await verify(await discover(root), [], options)
  expect(result.baseline.reason).toMatch(/changed project input: tests\/marker/)
  expect(existsSync(join(root, 'tests/marker'))).toBe(false)
  const target = directory()
  symlinkSync(target, join(root, 'external'), kind)
  await expect(verify(await discover(root), [], options)).rejects.toThrow(/external link/i)
})

test('handles a missing executable, timeout and active cancellation', async () => {
  const root = fixture('setInterval(() => {}, 1000)')
  const missing = await runCheck(root, root, { ...options, argv: ['shrink-missing-command-123456'] })
  expect(missing.ok).toBe(false)
  expect(missing.reason).toMatch(/not found|ENOENT/i)
  const timeout = await runCheck(root, root, { ...options, timeoutMs: 100 })
  expect(timeout.ok).toBe(false)
  expect(timeout.reason).toMatch(/timed out/)
  const controller = new AbortController()
  const running = runCheck(root, root, { ...options, signal: controller.signal })
  controller.abort(new Error('Stop verification'))
  await expect(running).rejects.toThrow('Stop verification')
}, 12_000)
