// npm run build && node scripts/field-undo.mjs <clean-nanoid> <clean-more-itertools> <clean-google-uuid>
// Executes these projects' test suites. Use trusted checkouts. JSON goes to stdout.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { VERSION, check, deliver, scan } from '../dist/engine.js'
import { undo } from '../dist/transaction/index.js'

const [js, py, go] = process.argv.slice(2)
assert(js && py && go, 'Pass the nanoid, more-itertools and google/uuid checkout paths in that order')
process.env.GOPROXY = 'off'
const sha = (data) => hash('sha256', data)
const elapsed = (start) => Math.round(performance.now() - start)
const git = (root, ...args) =>
  execFileSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8' })

// Include ignored and protected project files. Exclude only the local undo journal.
function snapshot(root, paths) {
  paths ??= readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((path) => !path.startsWith('.shrink/'))
    .sort()
  return sha(
    JSON.stringify(
      paths.map((path) => {
        const file = join(root, path)
        const stat = lstatSync(file)
        assert(stat.isFile(), `Expected a regular file at ${path}`)
        return [path, stat.mode & 0o777, sha(readFileSync(file))]
      }),
    ),
  )
}

function counts(result) {
  assert(result.ok, [result.reason, result.output].join('\n'))
  assert(result.tests > 0, result.output)
  const reported = /(?:Ran |(?:ℹ|#) tests )(\d+)/i.exec(result.output)?.[1]
  // Go -v emits individual passes without a suite-wide total.
  const total = reported && Number(reported)
  const skipped = total && Number(/(?:skipped=|skipped\s+)(\d+)/i.exec(result.output)?.[1] ?? 0)
  if (total) assert.equal(result.tests + skipped, total, result.output)
  return { total, passed: result.tests, skipped, durationMs: result.durationMs, exit: result.code }
}

async function trial(base, source, name, path, probe, declaration, argv) {
  const checkout = realpathSync.native(source)
  assert.equal(git(checkout, 'status', '--porcelain', '--untracked-files=all'), '', 'Expected clean checkout')
  const revision = git(checkout, 'rev-parse', 'HEAD').trim()
  const tracked = git(checkout, 'ls-files', '-z').split('\0').filter(Boolean).sort()
  assert(tracked.includes(path), `Unexpected checkout for ${name}`)
  const clean = snapshot(checkout, tracked)
  const root = join(base, name)
  for (const file of tracked) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(join(checkout, file), join(root, file))
  }
  assert.equal(snapshot(root), clean)
  const options = {
    argv,
    timeoutMs: 360_000,
    maxRuns: 1,
    onProgress: (message) => console.error(name, message),
  }
  console.error(`${name} ${revision} — scanning the untouched copy`)
  const original = await scan(root)
  const untouched = counts((await check(original, [], options)).verification.baseline)
  assert.equal(snapshot(root), clean)
  assert(original.project.files.every((file) => !file.text?.includes(probe)))

  const target = join(root, path)
  const originalText = readFileSync(target, 'utf8')
  assert(originalText.endsWith('\n'))
  const synthetic = declaration.replaceAll('\n', originalText.includes('\r\n') ? '\r\n' : '\n')
  appendFileSync(target, synthetic)
  const seeded = snapshot(root)
  assert.notEqual(seeded, clean)
  const analysis = await scan(root)
  const found = analysis.findings.filter(
    (f) => f.path === path && (f.name === probe || f.title.includes(probe)),
  )
  assert.equal(found.length, 1, JSON.stringify(analysis.findings.filter((f) => f.path === path)))
  const [{ id, rule, risk }] = found
  const record = {
    name,
    revision,
    trackedFiles: tracked.length,
    command: argv,
    timeoutMs: options.timeoutMs,
    untouched: { ...original.summary, warnings: original.project.warnings, scanMs: original.elapsedMs },
    synthetic: { path, probe, declaration: synthetic, id, rule, risk, scanMs: analysis.elapsedMs },
  }
  if (name === 'more-itertools') {
    // The pinned repository uses __all__ and dynamic lookups. A correctly
    // detected, review-only declaration must never reach automatic delivery.
    assert.equal(risk, 'review')
    await assert.rejects(check(analysis, [id], options), /review only/i)
    const empty = await check(analysis, [], options)
    const baseline = counts(empty.verification.baseline)
    assert.equal(baseline.passed, untouched.passed)
    assert.equal(baseline.skipped, untouched.skipped)
    await assert.rejects(deliver(analysis, empty), /no verified changes/i)
    const unchanged = snapshot(root)
    assert.equal(unchanged, seeded)
    assert.equal(snapshot(checkout, tracked), clean)
    return {
      ...record,
      outcome: 'review-only',
      evidence: found[0].evidence,
      tests: { untouched, baseline },
      treeSha256: { clean, seeded, unchanged },
    }
  }
  assert.equal(risk, 'safe', JSON.stringify(found))
  console.error(`${name} — testing only the synthetic declaration ${probe}`)
  const start = performance.now()
  const checked = await check(analysis, [id], options)
  const verifiedMs = elapsed(start)
  const baseline = counts(checked.verification.baseline)
  assert.deepEqual(checked.verification.accepted, [id], JSON.stringify(checked.verification))
  const candidate = counts(checked.verification.trials[0].check)
  for (const run of [baseline, candidate]) {
    assert.equal(run.passed, untouched.passed)
    assert.equal(run.skipped, untouched.skipped)
  }
  assert.equal(snapshot(root), seeded)
  const applyStart = performance.now()
  const session = await deliver(analysis, checked)
  const applyMs = elapsed(applyStart)
  assert.deepEqual(session.paths, [path])
  const applied = snapshot(root)
  const undoStart = performance.now()
  assert.equal((await undo(root, session.id)).id, session.id)
  const undoMs = elapsed(undoStart)
  const restored = snapshot(root)
  assert.equal(restored, seeded, 'Undo must restore the exact seeded tree')
  assert.equal(applied, clean, 'Apply must restore the exact clean tree')
  assert.equal(snapshot(checkout, tracked), clean)
  return {
    ...record,
    outcome: 'verified-applied-undone',
    bytesRemoved: checked.bytes,
    tests: { untouched, baseline, candidate },
    verifiedMs,
    applyMs,
    undoMs,
    treeSha256: { clean, seeded, applied, restored },
  }
}

const temp = mkdtempDisposableSync(join(tmpdir(), 'field-undo-'))
try {
  const nanoid = await trial(
    temp.path,
    js,
    'nanoid',
    'index.js',
    'shrinkSyntheticProbe714',
    'function shrinkSyntheticProbe714() { return 714 }\n',
    ['node', '--test', 'test/*.test.js'],
  )
  const more = await trial(
    temp.path,
    py,
    'more-itertools',
    'more_itertools/more.py',
    '_shrink_synthetic_probe_714',
    'def _shrink_synthetic_probe_714():\n    return 714\n',
    ['python', '-B', '-m', 'unittest', 'discover', '-s', 'tests', '-q'],
  )
  const uuid = await trial(
    temp.path,
    go,
    'google-uuid',
    'uuid.go',
    'shrinkSyntheticProbe714',
    'func shrinkSyntheticProbe714() int { return 7 }\n',
    ['go', 'test', '-v', '-count=1', './...'],
  )
  const python = execFileSync('python', ['--version'], { encoding: 'utf8' }).trim()
  const golang = execFileSync('go', ['version'], { encoding: 'utf8' }).trim()
  console.log(
    JSON.stringify(
      {
        version: VERSION,
        node: process.version,
        python,
        golang,
        platform: process.platform,
        recorded: new Date().toISOString(),
        projects: [nanoid, more, uuid],
      },
      null,
      2,
    ),
  )
} finally {
  temp.remove()
}
