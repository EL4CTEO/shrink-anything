import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import type { Finding, Session, Verification } from '../src/model.js'

const cli = join(import.meta.dirname, '..', 'dist', 'cli.js')
const first = 'assets/obsolete.svg'
const second = 'assets/spare.svg'
const scope = ['--only', 'asset', '--exclude', 'assets/pinned.svg', '--exclude', 'index.html']
const check = (mode = 'pass') => ['--', process.execPath, 'tests/check.cjs', mode, first, '--child-option']
type Verified = Verification & { applied: boolean; bytes: number; session?: Session }
type Plan = { ids: string[]; fingerprint: string; bytes: number; diff: string }

// Keep CLI startup inexpensive by filtering to inventory checks. This fixture has
// two candidates, one explicitly protected asset and a reference in protected HTML.
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'shrink cli '))
  onTestFinished(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }))
  const root = join(base, 'small app')
  const file = (name: string) => join(root, name)
  const outside = join(base, 'outside.txt')
  writeFileSync(outside, 'untouched')
  const originals: Record<string, string> = {
    'index.html': '<img src="assets/current.svg">\n',
    'assets/current.svg': '<svg id="current"/>\n',
    'assets/pinned.svg': '<svg id="pinned"/>\n',
    [first]: '\ufeff<svg id="obsolete"/>\r\n',
    [second]: '<svg id="spare"/>\n',
    'tests/check.cjs': `
      const { existsSync } = require('node:fs')
      const [mode, file, option] = process.argv.slice(2)
      if (option !== '--child-option') throw new Error('check argument lost')
      console.error('child diagnostic')
      console.log('child stdout')
      const missing = !existsSync(file)
      if (mode === 'fail' || (mode === 'reject' && missing)) process.exitCode = 7
      const count = mode === 'loss' && missing ? 1 : 2
      console.log('Tests: ' + count + ' passed')
    `,
  }
  for (const [name, text] of Object.entries(originals)) {
    mkdirSync(dirname(file(name)), { recursive: true })
    writeFileSync(file(name), text)
  }
  function unchanged() {
    for (const [name, text] of Object.entries(originals)) {
      expect(readFileSync(file(name))).toEqual(Buffer.from(text))
    }
    expect(readFileSync(outside, 'utf8')).toBe('untouched')
  }

  // Every invocation starts a new process. No imported CLI internals or shared
  // in-memory state may influence reporting, selection, sessions or restoration.
  async function run<T = { error: string }>(args: string[], expected = 0): Promise<T> {
    const argv = [cli, '--dir', root, '--json', ...args]
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        argv,
        { cwd: base, windowsHide: true, timeout: 45_000 },
        (error, stdout, stderr) => {
          if (error && (error.killed || typeof error.code !== 'number')) return reject(error)
          resolve({ code: Number(error?.code ?? 0), stdout, stderr })
        },
      )
    })
    expect(result.code, [args.join(' '), result.stdout, result.stderr].join('\n')).toBe(expected)
    const data = JSON.parse(result.stdout)
    expect(result.stdout).toBe(JSON.stringify(data) + '\n')
    return data
  }
  return { file, run, unchanged, originals }
}

test('scan, explain, plan and cut agree on one ID, and a fresh process restores its bytes', async () => {
  const { run, file, unchanged, originals } = fixture()
  const scan = await run<{ findings: Finding[]; fingerprint: string; summary: { eligible: number } }>(
    ['scan', ...scope, '--fail-on', 'safe'],
    2,
  )
  expect(scan.summary.eligible).toBe(2)
  expect(scan.findings.map((f) => f.path).sort()).toEqual([first, second])
  const target = scan.findings.find((f) => f.path === first)!
  expect(target.id).toMatch(/^[a-f0-9]{12}$/)
  expect(target.evidence.length).toBeGreaterThan(0)
  expect(target).not.toHaveProperty('edits')
  const explain = await run<{ finding: Finding; diff: string }>(['explain', target.id, ...scope])
  expect(explain.finding).toEqual(target)
  expect(explain.diff).toContain(first)
  const selected = [...scope, '--id', target.id]
  const plan = await run<Plan>(['plan', ...selected])
  expect(plan).toMatchObject({
    ids: [target.id],
    fingerprint: scan.fingerprint,
    diff: explain.diff,
    bytes: Buffer.byteLength(originals[first]),
  })
  expect(plan.diff).not.toContain(second)
  unchanged()
  expect(existsSync(file('.shrink'))).toBe(false)

  const cut = await run<Verified>(['cut', ...selected, '--expect', plan.fingerprint, ...check()])
  expect(cut).toMatchObject({
    applied: true,
    accepted: plan.ids,
    bytes: plan.bytes,
    session: { paths: [first] },
    baseline: { ok: true, tests: 2 },
  })
  expect(cut.baseline.output).toContain('child diagnostic')
  expect(cut.baseline.output).toContain('child stdout')
  expect(existsSync(file(first))).toBe(false)
  expect(readFileSync(file(second), 'utf8')).toBe(originals[second])
  expect(await run(['status'])).toEqual({ sessions: [cut.session] })
  const conflict = await run(['undo', '--session', '../outside.txt'], 1)
  expect(conflict.error).toMatch(/session/i)
  expect(existsSync(file(first))).toBe(false)
  expect(await run(['undo', '--session', cut.session!.id])).toEqual({ restored: cut.session })
  unchanged()
  expect(await run(['status'])).toEqual({ sessions: [] })
}, 120_000)

test('scope filters apply before a dry run, and changing a protected consumer invalidates the plan', async () => {
  const { file, run, unchanged, originals } = fixture()
  expect(await run(['scan', '--only', 'dep'])).toMatchObject({ findings: [], summary: { eligible: 0 } })
  const plan = await run<Plan>(['plan', ...scope])
  const dryRun = await run<Verified>(['verify', ...scope, '--expect', plan.fingerprint, ...check()])
  expect(dryRun.applied).toBe(false)
  expect(dryRun.accepted).toEqual(plan.ids)
  expect(dryRun.accepted).toHaveLength(2)
  unchanged()
  writeFileSync(file('index.html'), originals['index.html'] + '<!-- newly reviewed content -->')
  const stale = await run(['cut', ...scope, '--expect', plan.fingerprint, ...check()], 1)
  expect(stale.error).toMatch(/project changed/i)
  expect(readFileSync(file(first), 'utf8')).toBe(originals[first])
  expect(readFileSync(file(second), 'utf8')).toBe(originals[second])
  expect(existsSync(file('.shrink'))).toBe(false)
}, 90_000)

test('baseline failure, a falling test count and exhausted trial budget are distinct failures', async () => {
  const { file, run, unchanged } = fixture()
  const failed = await run<Verified>(['cut', ...scope, ...check('fail')], 1)
  expect(failed).toMatchObject({ applied: false, baseline: { code: 7, ok: false }, trials: [], accepted: [] })
  expect(failed.skipped).toHaveLength(2)
  const loss = await run<Verified>(['cut', ...scope, '--exclude', second, ...check('loss')], 1)
  expect(loss).toMatchObject({
    applied: false,
    baseline: { ok: true, tests: 2 },
    trials: [{ check: { ok: false, code: 0, tests: 1 } }],
  })
  expect(loss.rejected).toEqual(loss.trials[0].ids)
  const limited = await run<Verified>(['cut', ...scope, '--max-runs', '1', ...check('reject')], 1)
  expect(limited).toMatchObject({ applied: false, baseline: { ok: true }, accepted: [], rejected: [] })
  expect(limited.trials).toHaveLength(1)
  expect(limited.trials[0].check.code).toBe(7)
  expect(limited.skipped).toEqual(limited.trials[0].ids)
  unchanged()
  expect(existsSync(file('.shrink'))).toBe(false)
}, 90_000)

test('a partial cut returns exit 1 and journals only the passing change', async () => {
  const { file, run, originals } = fixture()
  const cut = await run<Verified>(['cut', ...scope, '--max-runs', '3', ...check('reject')], 1)
  expect(cut.applied).toBe(true)
  expect(cut.accepted).toHaveLength(1)
  expect(cut.rejected).toHaveLength(1)
  expect(cut.skipped).toEqual([])
  expect(cut.session?.paths).toEqual([second])
  expect(cut.bytes).toBe(Buffer.byteLength(originals[second]))
  expect(readFileSync(file(first), 'utf8')).toBe(originals[first])
  expect(existsSync(file(second))).toBe(false)
}, 60_000)

test('a saved CI baseline filters old findings and --fail-on any catches a new review item', async () => {
  const { run, file, originals } = fixture()
  const path = file('.shrink-baseline.json')
  const saved = await run<{ savedBaseline: string; findings: Finding[] }>([
    'scan',
    ...scope,
    '--save-baseline',
    path,
  ])
  expect(saved.savedBaseline).toBe(path)
  expect(saved.findings).toHaveLength(2)
  const before = readFileSync(path, 'utf8')
  expect(before).not.toContain(first)
  const compare = ['scan', ...scope, '--baseline', path, '--fail-on', 'any']
  expect(await run(compare)).toMatchObject({
    findings: [],
    baseline: { unchanged: 2, resolved: 0 },
    summary: { eligible: 0, review: 0 },
  })

  // Resolve the spare asset by referencing it, and add an unreferenced file in
  // a public directory. Review-only findings must still trigger the "any" gate.
  writeFileSync(file('index.html'), originals['index.html'] + '<img src="assets/spare.svg">')
  mkdirSync(file('public'))
  writeFileSync(file('public/fresh.svg'), '<svg id="fresh"/>')
  expect(await run(compare, 2)).toMatchObject({
    findings: [{ path: 'public/fresh.svg', risk: 'review' }],
    baseline: { unchanged: 1, resolved: 1 },
    summary: { eligible: 0, review: 1 },
  })
  expect(readFileSync(path, 'utf8')).toBe(before)
}, 90_000)

test.each([
  { argv: ['scan', '--unknown-option'], message: /unknown option/i },
  { argv: ['scan', '--fail-on=', ...scope], message: /--fail-on/i },
  { argv: ['verify', '--expect=', ...scope, ...check()], message: /project changed|fingerprint/i },
  { argv: ['cut', ...scope, '--id', '../outside.txt', ...check()], message: /12-character ID/i },
  { argv: ['verify', '--max-runs', '0', ...check()], message: /expected 1 through/i },
  { argv: ['cut', ...scope], message: /trusted check/i },
  { argv: ['scan', '--cache', '--fail-on', 'any'], message: /fresh scan/i },
])(
  'invalid CLI request returns one JSON error without writing: $argv',
  async ({ argv, message }) => {
    const { run, unchanged, file } = fixture()
    expect((await run(argv, 1)).error).toMatch(message)
    unchanged()
    expect(existsSync(file('.shrink'))).toBe(false)
  },
  60_000,
)
