import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { discover } from '../src/discover.js'
import type { Finding } from '../src/model.js'
import { verify } from '../src/verify/index.js'
import { CheckOutput } from '../src/verify/output.js'

function parse(text: string) {
  const log = new CheckOutput()
  log.write('stdout', text)
  const { tests } = log.finish()
  return { tests, failed: log.failuresReported }
}

test.each([
  ['# tests 2\n# pass 1\n# fail 1', 1],
  ['ℹ tests 3\nℹ pass 2\nℹ fail 1', 2],
  ['TAP version 13\nok 1 - smoke\nnot ok 2 - check\n1..2', 1],
  ['Test Suites: 1 failed, 1 passed, 2 total\nTests: 1 failed, 3 passed, 4 total', 3],
  ['Test Files  1 failed | 1 passed (2)\nTests  8 passed | 1 failed (9)', 8],
  ['=== 1 failed, 3 passed, 1 xfailed in 0.3s ===', 3],
  ['2 passed, 1 error in 0.05s', 2],
  ['FAILED | 1 passed | 2 failed (28ms)', 1],
  ['test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured;', 2],
  ['4 passing (29ms)\n1 failing', 4],
  ['3 pass\n1 fail\nRan 4 tests across 2 files.', 3],
  ['Ran 5 tests in 0.5s\nFAILED (failures=1, errors=1, skipped=1)', 2],
  ['--- PASS: TestOne (0.00s)\n--- FAIL: TestTwo (0.00s)\nFAIL\texample.com/unit\t0.084s', 1],
  ['[ERROR] Tests run: 6, Failures: 1, Errors: 2, Skipped: 1', 2],
  ['5 examples, 1 failure, 1 pending', 3],
  ['4 runs, 12 assertions, 0 failures, 1 errors, 0 skips', 3],
  ['Tests: 3, Assertions: 3, Failures: 1.', undefined],
  ['Failed! - Failed: 1, Passed: 8, Skipped: 3, Total: 12', 8],
  ['75% tests passed, 1 tests failed out of 4', 3],
  ['4 tests completed, 1 failed, 1 skipped', 2],
  ['2 tests passed, 1 test failed', 2],
])('retains explicit failure evidence even with positive passes: %s', (output, tests) => {
  expect(parse(output)).toEqual({ tests, failed: true })
})

test.each([
  ['2 passed, 3 xfailed, 1 xpassed in 0.4s', 2],
  ['test result: ok. 2 passed; 0 failed; 1 ignored;', 2],
  ['Tests: 0 failed, 3 passed, 3 total', 3],
  ['Ran 4 tests in 0.1s\nOK (skipped=1, expected failures=1)', 2],
  ['TAP version 13\nok 1 - handles 1 failed request\nnot ok 2 - later # TODO\n1..2\n# fail 0', 1],
  ['# tests 3\n# pass 3\n# fail 0\nTest Files 2 passed (2)', 3],
  ['0 errors\n1 warning\n1 failed login attempt\nFAILED to fetch cache\nOK (mode=fast)', undefined],
  ['1 warning, 0 errors\n0 errors, 2 warnings\n1 failed request in retry queue', undefined],
  ['Test case: Tests: 2 failed\nRetrying 1 failing task\n# fail 1 example\nFAIL marker', undefined],
])('ignores expected failures, zero failures and unrelated messages: %s', (output, tests) => {
  expect(parse(output)).toEqual({ tests, failed: false })
})

test('counts each TAP suite once across nested cases, plans and optional totals', () => {
  const explicit = 'TAP version 13\nok 1 - suite\n1..1\n# tests 4\n# pass 3\n# fail 0\n# skipped 1'
  const cases = 'TAP version 13\n    ok 1 - child\n    1..1\nok 1 - parent\nok 2 - later # SKIP\n1..2'
  expect(parse([explicit, cases, explicit].join('\n'))).toEqual({ tests: 7, failed: false })
})

test('bounded interleaved streams keep an early failure after the retained output tail rolls over', () => {
  const log = new CheckOutput()
  log.write('stderr', '\x1b[31mTests:\t1 fai')
  log.write('stdout', 'Tests: 2 passed\r\n')
  log.write('stderr', 'led, 1 passed\x1b[0m\r')
  log.write('stdout', 'a'.repeat(100_000))
  log.write('stdout', 'Tests: 900 passed\n# fail 0\nend')
  const result = log.finish()
  expect(result.tests).toBe(3)
  expect(log.failuresReported).toBe(true)
  expect(result.output.length).toBeLessThanOrEqual(4096)
  expect(result.output.endsWith('end')).toBe(true)
  expect(log.finish()).toEqual(result)
})

test('rejects a green wrapper around a real node:test failure despite an unchanged pass count', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shrink-output-check-'))
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }))
  writeFileSync(join(root, 'feature.txt'), 'enabled')
  writeFileSync(
    join(root, 'smoke.test.cjs'),
    [
      "const test = require('node:test')",
      "const skip = require('node:fs').existsSync('feature.txt')",
      "test('smoke', () => {})",
      "test('optional', { skip }, () => { throw Error('failed check') })",
    ].join('\n'),
  )
  writeFileSync(
    join(root, 'wrapper.cjs'),
    "require('node:child_process').spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'smoke.test.cjs'], {stdio:'inherit'})",
  )
  const path = 'feature.txt'
  const change: Finding = {
    id: 'feature',
    path,
    kind: 'file',
    line: 1,
    title: 'remove feature',
    rule: 'fixture',
    risk: 'safe',
    bytes: 7,
    evidence: [],
    edits: [{ path, delete: true }],
  }
  const result = await verify(await discover(root), [change], {
    argv: [process.execPath, 'wrapper.cjs'],
    timeoutMs: 15_000,
    maxRuns: 1,
  })
  expect(result.baseline).toMatchObject({ ok: true, code: 0, tests: 1 })
  expect(result.trials[0].check).toMatchObject({
    ok: false,
    code: 0,
    tests: 1,
    reason: 'Check reported failing tests',
  })
  expect(result.accepted).toEqual([])
  expect(result.rejected).toEqual(['feature'])
}, 40_000)
