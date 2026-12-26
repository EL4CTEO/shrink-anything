import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'

const cli = join(import.meta.dirname, '..', 'dist', 'cli.js')
const check = ['--', process.execPath, 'test/verify.cjs', 'assets/other.svg']
const only = ['--only', 'asset']
const staged = ['--from-plan', 'selection.json']
const files = {
  'index.html': '<img src="assets/live.svg">',
  'assets/live.svg': '<svg id="live"/>\n',
  'assets/missing.svg': '\uFEFF<svg id="first"/>\r\n',
  'assets/other.svg': '<svg id="second"/>',
  'test/verify.cjs': [
    "const {existsSync} = require('node:fs')",
    "if (!existsSync('assets/live.svg') || !existsSync(process.argv[2])) process.exitCode = 4",
    "console.log('Tests: 1 passed')",
  ].join('\n'),
}

function fixture(input: Record<string, string> = files) {
  const parent = mkdtempSync(join(tmpdir(), 'shrink expanded '))
  onTestFinished(() => rmSync(parent, { recursive: true, force: true, maxRetries: 4 }))
  const root = join(parent, 'app')
  const path = (value: string) => join(parent, value)
  function put(value: string, text: string) {
    const file = join(root, value)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  for (const [target, text] of Object.entries(input)) put(target, text)
  function git(...args: string[]) {
    return execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'core.autocrlf=false',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=' + join(parent, 'no-hooks'),
        ...args,
      ],
      { windowsHide: true, encoding: 'utf8' },
    )
  }
  function unchanged() {
    for (const [target, text] of Object.entries(input))
      expect(readFileSync(join(root, target))).toEqual(Buffer.from(text))
  }
  async function run(args: string[], expected = 0, json = true) {
    const argv = [cli, '-C', root, ...(json ? ['--json'] : []), ...args]
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        argv,
        { cwd: parent, windowsHide: true, timeout: 90000 },
        (error, stdout, stderr) => {
          if (error && (error.killed || typeof error.code !== 'number')) return reject(error)
          resolve({ code: Number(error?.code ?? 0), stdout, stderr })
        },
      )
    })
    expect(result.code, [args.join(' '), result.stdout, result.stderr].join('\n')).toBe(expected)
    if (!json) return result.stdout
    expect(result.stderr).toBe('')
    const data = JSON.parse(result.stdout)
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1)
    return data
  }
  return { root, path, put, run, git, unchanged }
}

test('language discovery and the deep analysis scope survive a saved plan', async () => {
  const { run, unchanged } = fixture({
    'Calc.java':
      'public final class Calc {\n  private static int unused(int x) { return x * 2; }\n  public int live() { return 1; }\n}\n',
  })
  expect((await run(['languages'])).languages).toHaveLength(25)
  const plan = await run(['plan', '--deep', '--only', 'code', '--save-plan', 'deep.json'])
  expect(plan.ids).toHaveLength(1)
  const replay = ['plan', '--only', 'code', '--from-plan', 'deep.json']
  await run(replay, 1)
  expect((await run([...replay, '--deep'])).ids).toEqual(plan.ids)
  unchanged()
})

test('a saved plan travels across processes, verification exports only the passing subset and undo restores it', async () => {
  const { run, git, path, unchanged } = fixture()
  git('init', '-q')
  git('add', '.')
  const plan = await run(['plan', ...only, '--save-plan', 'selection.json'])
  expect(plan.savedPlan).toBe('selection.json')
  expect(plan.ids).toHaveLength(2)
  expect(await run(['plan', ...only, ...staged])).toMatchObject({
    ids: plan.ids,
    fingerprint: plan.fingerprint,
    diff: plan.diff,
  })
  const saved = readFileSync(path('selection.json'), 'utf8')
  expect(saved).not.toContain('assets/')
  expect(saved).not.toContain('test/verify')
  const proposed = await run(['plan', ...only, '--patch', 'before.patch'])
  expect(proposed.patch).toBe('before.patch')
  const all = readFileSync(path('before.patch'), 'utf8')
  expect(all).toContain('assets/other.svg')
  expect(all).toContain('assets/missing.svg')
  git('apply', '--check', path('before.patch'))
  const trial = await run(['verify', ...only, ...staged, '--patch', 'after.patch', ...check], 1)
  expect(trial).toMatchObject({ applied: false, patch: 'after.patch', baseline: { ok: true, tests: 1 } })
  expect(trial.accepted).toHaveLength(1)
  expect(trial.rejected).toHaveLength(1)
  const accepted = readFileSync(path('after.patch'), 'utf8')
  expect(accepted).toContain('assets/missing.svg')
  expect(accepted).not.toContain('assets/other.svg')
  git('apply', '--check', path('after.patch'))
  unchanged()
  const cut = await run(['cut', ...only, ...staged, '--expect', plan.fingerprint, ...check], 1)
  expect(cut).toMatchObject({
    applied: true,
    accepted: trial.accepted,
    session: { paths: ['assets/missing.svg'] },
  })
  expect(existsSync(path('app/assets/missing.svg'))).toBe(false)
  expect(existsSync(path('app/assets/other.svg'))).toBe(true)
  await run(['undo', '--session', cut.session.id])
  unchanged()
}, 150_000)

test('an old selection, conflicting flags or failed check cannot create a usable patch', async () => {
  const { run, path, put, unchanged } = fixture()
  const data = await run(['plan', ...only, '--save-plan', 'selection.json'])
  const prev = readFileSync(path('selection.json'))
  expect((await run(['plan', ...only, '--save-plan', 'selection.json'], 1)).error).toBeTruthy()
  expect(readFileSync(path('selection.json'))).toEqual(prev)
  expect((await run(['plan', '--save-plan', 'a', '--patch', 'b'], 1)).error).toMatch(/choose/i)
  expect((await run(['plan', ...staged, '--save-plan', 'b'], 1)).error).toMatch(/choose/i)
  expect((await run(['cut', ...staged, '--id', data.ids[0], ...check], 1)).error).toMatch(/choose/i)
  expect((await run(['verify', ...staged, '--only', 'asset,dep', ...check], 1)).error).toMatch(
    /scope|filter/i,
  )
  const failed = await run(
    [
      'verify',
      ...only,
      ...staged,
      '--patch',
      'failed.patch',
      '--',
      process.execPath,
      '-e',
      'process.exitCode=9',
    ],
    1,
  )
  expect(failed.baseline.ok).toBe(false)
  expect(failed).not.toHaveProperty('patch')
  expect(existsSync(path('failed.patch'))).toBe(false)
  unchanged()
  put('new.html', '<img src="assets/missing.svg">')
  expect((await run(['cut', ...only, ...staged, ...check], 1)).error).toMatch(
    /changed|fingerprint|stale|different/i,
  )
  unchanged()
  expect(existsSync(path('app/.shrink'))).toBe(false)
}, 120_000)

test('weigh in CI uses exact byte budgets, implied gzip and the same compression setting for comparison', async () => {
  const js = 'const active = true\n'
  const { run, path, put } = fixture({ 'dist/app.js': js, 'previous/app.js': js })
  const saved = await run(['weigh', 'dist', '--gzip', '--save-budget', 'limits.json'])
  const limits = JSON.parse(readFileSync(path('limits.json'), 'utf8'))
  expect(limits).toEqual(saved.savedBudget)
  expect(limits.groups.JavaScript.gzipBytes).toBeGreaterThan(0)
  const command = ['weigh', 'dist', '--budget', 'limits.json', '--against', 'previous']
  expect(await run(command)).toMatchObject({ budget: { ok: true }, change: { bytes: 0, gzipBytes: 0 } })
  put('dist/app.js', js + ' ')
  const larger = await run(command, 2)
  expect(larger.change.bytes).toBe(1)
  expect(larger.budget.ok).toBe(false)
  expect(larger.budget.violations).toContainEqual({
    metric: 'bytes',
    actual: js.length + 1,
    limit: js.length,
    over: 1,
  })
  expect(await run(command, 2, false)).toMatch(/Gzip[\s\S]*[Bb]udget/)
  expect(await run([...command, '--html', 'weight.html'], 2)).toMatchObject({
    html: 'weight.html',
    budget: { ok: false },
  })
  expect(readFileSync(path('weight.html'), 'utf8')).toContain('app.js')
  expect((await run([...command, '--html', 'app/previous/report.html'], 1)).error).toMatch(/outside/i)
  expect(existsSync(path('app/previous/report.html'))).toBe(false)
  expect((await run([...command, '--save-budget', 'replaced.json'], 1)).error).toMatch(/choose/i)
  expect((await run(['weigh', 'dist', '--save-budget', 'app/dist/output.json'], 1)).error).toMatch(/outside/i)
  expect(existsSync(path('app/dist/output.json'))).toBe(false)
  expect(existsSync(path('replaced.json'))).toBe(false)
}, 100_000)

test('since defaults to HEAD, gates on added and changed findings and leaves the index alone', async () => {
  const { run, git, put } = fixture({
    'index.html': '<img src="assets/live.svg">',
    'assets/live.svg': files['assets/live.svg'],
  })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Shrink suite', '-c', 'user.email=suite@example.invalid', 'commit', '-qm', 'first')
  const commit = git('rev-parse', 'HEAD').trim()
  const cmd = ['since', ...only, '--fail-on', 'safe']
  expect(await run(cmd)).toMatchObject({ commit, added: [], resolved: [], changed: [] })
  put('assets/old.svg', '<svg id="old"/>')
  const added = await run(cmd, 2)
  expect(added.added).toMatchObject([{ risk: 'safe', path: 'assets/old.svg' }])
  expect(added.added[0]).not.toHaveProperty('edits')
  git('add', '.')
  git('-c', 'user.name=Shrink suite', '-c', 'user.email=suite@example.invalid', 'commit', '-qm', 'add file')
  put('assets/old.svg', '<svg id="changing"/>')
  const status = git('status', '--porcelain')
  const changed = await run(cmd, 2)
  expect(changed.changed).toMatchObject([{ after: { path: 'assets/old.svg' } }])
  expect(git('status', '--porcelain')).toEqual(status)
  put('index.html', '<img src="assets/live.svg"><img src="assets/old.svg">')
  expect((await run(cmd)).resolved).toMatchObject([{ path: 'assets/old.svg' }])
  expect((await run(['since', commit, ...only, '--fail-on', 'any'])).added).toEqual([])
  expect((await run(['since', '--fail-on', 'bad'], 1)).error).toMatch(/safe or any/)
}, 120_000)

test('surface IDs lead to review-only evidence in the terminal, brief and reports', async () => {
  const { run, path, unchanged } = fixture({
    'numbers.ts': 'export const live = 1, hidden = 2',
    'main.ts': 'import {live} from "./numbers.js"\nconsole.log(live)',
  })
  const result = await run(['surface'])
  expect(result.findings).toMatchObject([{ rule: 'ts.unused-export', name: 'hidden', risk: 'review' }])
  const id = result.findings[0].id
  expect(await run(['explain', id, '--surface'])).toMatchObject({ finding: result.findings[0], diff: null })
  expect(await run(['surface'], 0, false)).toContain('explain ' + id + ' --surface')
  expect(await run(['surface', '--format', 'agent'], 0, false)).toContain('explain ' + id + ' --surface')
  expect(await run(['surface', '--format', 'html', '--out', 'exports.html'])).toEqual({
    format: 'html',
    path: 'exports.html',
  })
  const html = readFileSync(path('exports.html'), 'utf8')
  expect(html).toContain(id)
  expect(html).toMatch(/<html/i)
  expect((await run(['surface', '--format', 'html'], 1)).error).toMatch(/--out/)
  expect((await run(['report', '--format', 'html', '--out', 'app.html'])).format).toBe('html')
  expect(readFileSync(path('app.html'), 'utf8')).toMatch(/<html/i)
  expect((await run(['surface', ...only], 1)).error).toMatch(/only code/i)
  unchanged()
}, 180_000)
