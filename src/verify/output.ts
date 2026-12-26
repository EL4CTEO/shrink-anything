import { stripVTControlCharacters } from 'node:util'

// Keep summaries even if the runner prints many lines after them. Count passes
// in preference to totals, so converting a test to "skipped" cannot mask a cut.
function summary(plain: string): number | undefined {
  if (/^(?:no (?:test files|tests) found|no tests ran|testing: warning: no tests to run)\b/i.test(plain))
    return 0
  // Maven prints one line per class with a timing suffix, then an aggregate.
  const maven = /^(?:\[INFO\]\s+)?Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)/.exec(
    plain,
  )
  if (maven) {
    if (/Time elapsed:/.test(plain)) return
    return Number(maven[1]) - Number(maven[2]) - Number(maven[3]) - Number(maven[4])
  }
  const ruby = /^(\d+) (?:examples?, \d+ failures?|runs?, \d+ assertions?)/.exec(plain)
  if (ruby) return Number(ruby[1]) - Number(/\b(\d+) (?:pending|skips?)\b/.exec(plain)?.[1] ?? 0)
  const tests = /^tests\b\s*:?\s*(.*)$/i.exec(plain)
  if (tests) {
    const body = tests[1]
    const passed = /\b(\d+) passed\b/i.exec(body)
    if (passed) return Number(passed[1])
    if (/\b(?:skipped|pending|todo|failed)\b/i.test(body)) return 0
    const total = /^(\d+)(?: total)?$/i.exec(body)
    if (total) return Number(total[1])
  }
  // Bun, Mocha, unittest, PHPUnit, CTest and .NET.
  const count =
    /^ran (\d+) tests? in\b/i.exec(plain) ??
    /^(\d+) (?:passing|pass|tests? passed|tests?, \d+ failures?)\b/i.exec(plain) ??
    /^(?:tests? )?passed:\s*(\d+)\b/i.exec(plain) ??
    /^OK \((\d+) tests?, \d+ assertions?\)/.exec(plain) ??
    /^100% tests passed, 0 tests failed out of (\d+)/.exec(plain) ??
    /^passed!\s+-\s+failed:\s*\d+,\s+passed:\s*(\d+)/i.exec(plain)
  if (count) return Number(count[1])
  const skipped = /^OK \(skipped=(\d+)\)/.exec(plain)
  if (skipped) return -Number(skipped[1])
  if (/^--- PASS: /.test(plain)) return 1 // go test -v
  if (/^--- SKIP: /.test(plain)) return 0
  // pytest, Deno, Rust and short custom summaries.
  if (
    /^(?:=+\s*|ok \| |test result: ok\. )?\d+ (?:passed|failed|skipped|pending|todo|xfailed|xpassed|deselected)\b/i.test(
      plain,
    )
  ) {
    return Number(/\b(\d+) passed\b/i.exec(plain)?.[1] ?? 0)
  }
}

const limit = 4096

export class CheckOutput {
  private tail = ''
  private lines = { stdout: '', stderr: '' }
  private passed?: number
  private tapPassed?: number
  private tapCases?: number
  private tapTotal?: number

  private record(line: string) {
    const plain = stripVTControlCharacters(line).trim()
    // TAP and node --test can emit individual cases, a plan and a summary.
    // Count each suite once, preferring explicit passes over nested case lines.
    const passed = /^(?:#|ℹ) pass\s+(\d+)\b/i.exec(plain)
    if (passed) {
      this.tapPassed = (this.tapPassed ?? 0) + Number(passed[1])
      return
    }
    const total = /^(?:(?:#|ℹ) tests\s+|1\.\.)(\d+)\b/i.exec(plain)
    if (total) {
      this.tapTotal = Number(total[1])
      return
    }
    if (/^ok \d+\b/.test(plain)) {
      this.tapCases = (this.tapCases ?? 0) + (/#\s*(?:SKIP|TODO)\b/i.test(plain) ? 0 : 1)
      return
    }
    const count = summary(plain)
    if (count !== undefined) this.passed = (this.passed ?? 0) + count
  }

  write(stream: 'stdout' | 'stderr', chunk: string) {
    this.tail = (this.tail + chunk).slice(-limit)
    const lines = (this.lines[stream] + chunk).split(/[\r\n]/)
    this.lines[stream] = lines.pop()!.slice(-limit)
    for (const line of lines) this.record(line)
  }

  finish(): { tests?: number; output: string } {
    this.record(this.lines.stdout)
    this.record(this.lines.stderr)
    const output = stripVTControlCharacters(this.tail)
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .trim()
    const tap = this.tapPassed ?? this.tapCases ?? this.tapTotal
    if (tap === undefined && this.passed === undefined) return { output }
    const tests = (tap ?? 0) + (this.passed ?? 0)
    return { tests: Number.isSafeInteger(tests) && tests > 0 ? tests : 0, output }
  }
}
