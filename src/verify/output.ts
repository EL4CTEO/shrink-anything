import { stripVTControlCharacters } from 'node:util'

interface Summary {
  passed?: number
  failed?: boolean
}

// Recognize runner summaries, not arbitrary mentions of errors in logs, test
// names or expected-failure diagnostics. A wrapper can swallow the exit code.
function summary(plain: string): Summary | undefined {
  if (/^(?:no (?:test files|tests) found|no tests ran|testing: warning: no tests to run)\b/i.test(plain))
    return { passed: 0 }
  // Maven prints one line per class with a timing suffix, then an aggregate.
  const maven =
    /^(?:\[(?:INFO|ERROR)\]\s+)?Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)/.exec(plain)
  if (maven) {
    const failures = Number(maven[2]) + Number(maven[3])
    return {
      failed: failures > 0,
      passed: /Time elapsed:/.test(plain) ? undefined : Number(maven[1]) - failures - Number(maven[4]),
    }
  }
  const ruby = /^(\d+) (?:examples?, \d+ failures?|runs?, \d+ assertions?|tests?, \d+ failures?)\b/.exec(
    plain,
  )
  if (ruby) {
    const failures =
      Number(/\b(\d+) failures?\b/.exec(plain)?.[1] ?? 0) + Number(/\b(\d+) errors?\b/.exec(plain)?.[1] ?? 0)
    return {
      failed: failures > 0,
      passed: Number(ruby[1]) - failures - Number(/\b(\d+) (?:pending|skips?)\b/.exec(plain)?.[1] ?? 0),
    }
  }
  // PHPUnit, Jest and Vitest. Suite counts must never inflate case counts.
  if (/^Tests:\s*\d+,\s*(?:Assertions|Failures|Errors):/i.test(plain))
    return { failed: /(?:Failures|Errors):\s*0*[1-9]\d*\b/i.test(plain) }
  const tests = /^(tests|test suites|test files|snapshots)\b\s*:?\s*(.*)$/i.exec(plain)
  if (tests) {
    const body = tests[2]
    const failed = /(?:^|[,|]\s*)0*[1-9]\d*\s+failed(?=\s*(?:[,|(]|$))/i.test(body)
    if (tests[1].toLowerCase() !== 'tests') return { failed }
    const passed = /\b(\d+) passed\b/i.exec(body)
    if (passed) return { passed: Number(passed[1]), failed }
    if (failed || /\b\d+ (?:skipped|pending|todo)\b/i.test(body)) return { passed: 0, failed }
    const total = /^(\d+)(?: total)?$/i.exec(body)
    if (total) return { passed: Number(total[1]) }
  }
  const dotnet = /^(?:failed|passed)!\s+-\s+failed:\s*(\d+),\s+passed:\s*(\d+)/i.exec(plain)
  if (dotnet) return { failed: Number(dotnet[1]) > 0, passed: Number(dotnet[2]) }
  const ctest = /^\d+(?:\.\d+)?% tests passed, (\d+) tests? failed out of (\d+)/.exec(plain)
  if (ctest) return { failed: Number(ctest[1]) > 0, passed: Number(ctest[2]) - Number(ctest[1]) }
  const completed =
    /^(\d+) tests? (completed|passed),\s*(\d+) (?:tests? )?failed(?:,\s*(\d+) skipped)?$/i.exec(plain)
  if (completed) {
    const failed = Number(completed[3])
    const omitted = completed[2].toLowerCase() === 'completed' ? failed + Number(completed[4] ?? 0) : 0
    return { failed: failed > 0, passed: Number(completed[1]) - omitted }
  }
  // Python unittest reports the total first, followed by any deductions.
  const unittest = /^(?:OK|FAILED) \(([^()]+)\)$/.exec(plain)
  if (unittest && /\b(?:failures|errors|unexpected successes|skipped)=\d+/.test(unittest[1])) {
    let deductions = 0,
      failed = false
    for (const field of unittest[1].split(/,\s*/)) {
      const match = /^(failures|errors|unexpected successes|skipped|expected failures)=(\d+)$/.exec(field)
      if (!match) continue
      deductions += Number(match[2])
      if (Number(match[2]) > 0 && !/^(skipped|expected failures)$/.test(match[1])) failed = true
    }
    return { passed: -deductions, failed }
  }
  // Bun, Mocha and go test.
  if (
    /^0*[1-9]\d* (?:fail|failing)$/.test(plain) ||
    /^--- FAIL: \S+(?: \([\d.]+s\))?$/.test(plain) ||
    /^FAIL\s+\S+\s+(?:[\d.]+s|\[build failed\])$/.test(plain)
  )
    return { failed: true }
  if (/^--- PASS: /.test(plain)) return { passed: 1 }
  if (/^--- SKIP: /.test(plain)) return { passed: 0 }
  const count =
    /^ran (\d+) tests? in\b/i.exec(plain) ??
    /^(\d+) (?:passing|pass|tests? passed)\b/i.exec(plain) ??
    /^(?:tests? )?passed:\s*(\d+)\b/i.exec(plain) ??
    /^OK \((\d+) tests?, \d+ assertions?\)/.exec(plain)
  if (count) return { passed: Number(count[1]) }
  // pytest, Deno, Rust and short custom summaries.
  // An ordinary compiler or linter also reports error and warning totals.
  if (
    /^\d+ (?:errors?|warnings?)\b/i.test(plain) &&
    !/(?:\bin [\d.]+s\b|,\s*\d+ (?:passed|failed|skipped|xfailed|xpassed|deselected)\b)/i.test(plain)
  )
    return
  const totals = plain.replace(/^(?:=+\s*|(?:ok|failed) \| |test result: (?:ok|failed)\. )/i, '')
  if (
    /^\d+ (?:passed|failed|skipped|pending|todo|xfailed|xpassed|deselected|errors?|warnings?)(?=\s*(?:[,;|=(]|in [\d.]+s|$))/i.test(
      totals,
    )
  ) {
    const failed = /(?:^|[,;|]\s*)0*[1-9]\d* (?:failed|errors?)(?=\s*(?:[,;|=(]|in [\d.]+s|$))/i.test(totals)
    return { passed: Number(/\b(\d+) passed\b/i.exec(totals)?.[1] ?? 0), failed }
  }
}

const limit = 4096
type Stream = 'stdout' | 'stderr'

export class CheckOutput {
  private tail = ''
  private lines: Record<Stream, string | null> = { stdout: '', stderr: '' }
  private passed?: number
  private tapPassed?: number
  private tapCases?: number
  private tapTotal?: number
  private tapFailure = false
  private tapDepth = Infinity
  private failure = false

  get failuresReported() {
    return this.failure
  }

  private add(count?: number) {
    if (count !== undefined) this.passed = (this.passed ?? 0) + count
  }

  // TAP can report individual cases, a plan and explicit totals. Choose the
  // best evidence for each suite independently before adding another suite.
  private endTap() {
    if (this.tapFailure && (this.tapTotal !== undefined || this.tapPassed !== undefined)) this.failure = true
    this.add(this.tapPassed ?? this.tapCases ?? this.tapTotal)
    this.tapPassed = this.tapCases = this.tapTotal = undefined
    this.tapFailure = false
    this.tapDepth = Infinity
  }

  private record(line: string) {
    const clean = stripVTControlCharacters(line)
    const plain = clean.trim()
    if (!plain) return
    if (/^TAP version \d+$/i.test(plain)) return this.endTap()
    const field = /^(?:#|ℹ) (tests|pass|fail)\s+(\d+)$/i.exec(plain)
    if (field) {
      const key = field[1].toLowerCase()
      const count = Number(field[2])
      if (key === 'fail') this.failure ||= count > 0
      else {
        if (this.tapPassed !== undefined) this.endTap()
        if (key === 'pass') this.tapPassed = count
        else this.tapTotal = count
      }
      return
    }
    const plan = /^1\.\.(\d+)\b/.exec(plain)
    if (plan) {
      this.tapTotal = Number(plan[1])
      return
    }
    if (/^(?:not )?ok \d+\b/.test(plain)) {
      if (this.tapPassed !== undefined) this.endTap()
      // A subtest can contain its own case lines before the parent result.
      const depth = clean.length - clean.trimStart().length
      if (depth > this.tapDepth) return
      if (depth < this.tapDepth) {
        this.tapDepth = depth
        this.tapCases = 0
        this.tapFailure = false
      }
      if (/#\s*(?:SKIP|TODO)\b/i.test(plain)) return
      if (plain.startsWith('not ')) this.tapFailure = true
      else this.tapCases = (this.tapCases ?? 0) + 1
      return
    }
    const result = summary(plain)
    if (result?.failed) this.failure = true
    this.add(result?.passed)
  }

  write(stream: Stream, chunk: string) {
    this.tail = (this.tail + chunk.slice(-limit)).slice(-limit)
    // An oversized partial line stays discarded until its delimiter. A log
    // suffix that happens to look like a test summary cannot become one.
    let line = this.lines[stream]
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== '\r' && chunk[i] !== '\n') continue
      if (line !== null && line.length + i - start <= limit) this.record(line + chunk.slice(start, i))
      line = ''
      start = i + 1
    }
    this.lines[stream] =
      line === null || line.length + chunk.length - start > limit ? null : line + chunk.slice(start)
  }

  finish(): { tests?: number; output: string } {
    for (const stream of ['stdout', 'stderr'] as const) {
      this.record(this.lines[stream] ?? '')
      this.lines[stream] = ''
    }
    this.endTap()
    const output = stripVTControlCharacters(this.tail)
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .trim()
    const tests = this.passed
    if (tests === undefined) return { output }
    return { tests: Number.isSafeInteger(tests) && tests > 0 ? tests : 0, output }
  }
}
