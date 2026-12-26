import { expect, test } from 'vitest'
import { CheckOutput } from '../src/verify/output.js'

test.each([
  ['Tests: 2 skipped, 4 passed, 6 total', 4],
  ['Tests  8 passed | 1 skipped (9)', 8],
  ['Tests  9 skipped (9)', 0],
  ['# tests 8\n# pass 6\n# skipped 2', 6],
  ['ℹ tests 3\nℹ pass 2', 2],
  ['TAP version 13\nok 1 - first\nok 2 - second # SKIP\n1..2', 1],
  ['ok 1 - suite\n1..1\n# tests 3\n# pass 2\n# skip 1', 2],
  ['    9 passing (138ms)', 9],
  ['Ran 1 test in 0.21s', 1],
  ['Ran 3 tests in 0.19s\nOK (skipped=2)', 1],
  ['3 pass\n1 skip\nRan 4 tests across 2 files.', 3],
  ['=== 4 passed, 3 skipped in 0.19s ===', 4],
  ['=== 1 skipped, 2 passed in 0.5s ===', 2],
  ['ok | 2 passed | 0 failed', 2],
  ['--- PASS: TestOne (0.00s)\n--- PASS: TestTwo (0.00s)\n--- SKIP: TestThree (0.01s)', 2],
  ['4 tests passed', 4],
  ['4 examples, 0 failures, 2 pending', 2],
  ['4 runs, 7 assertions, 0 failures, 0 errors, 1 skips', 3],
  [
    '[INFO] Tests run: 6, Failures: 0, Errors: 0, Skipped: 2, Time elapsed: 0.1s\n[INFO] Tests run: 6, Failures: 0, Errors: 0, Skipped: 2',
    4,
  ],
  ['OK (7 tests, 19 assertions)', 7],
  ['100% tests passed, 0 tests failed out of 5', 5],
  ['Passed! - Failed: 0, Passed: 8, Skipped: 3, Total: 11', 8],
  ['No tests found, exiting with code 0', 0],
  ['test result: ok. 6 passed; 0 failed; 1 ignored;', 6],
  ['Converted 4 files.\nCompilation successful.', undefined],
])('extracts passing count from %s', (output, tests) => {
  const log = new CheckOutput()
  log.write('stdout', output)
  expect(log.finish().tests).toBe(tests)
})

test('handles fragmented, interleaved streams, ANSI codes and long output', () => {
  const log = new CheckOutput()
  log.write('stdout', '\x1b[32mTes')
  log.write('stderr', '2 tests passed\n')
  log.write('stdout', 'ts 22 passed\x1b[0m\r\n')
  log.write('stdout', 'x'.repeat(100_000))
  log.write('stderr', '\n\x1b[31mend of log\x1b[0m')
  const check = log.finish()
  expect(check.tests).toBe(24)
  expect(check.output.length).toBeLessThanOrEqual(4096)
  expect(check.output.endsWith('end of log')).toBe(true)
  expect(check.output).not.toContain('\x1b')
})
