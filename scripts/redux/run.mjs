// Node 26: node scripts/redux/run.mjs <checkout> [output-parent]
// Use a clean, pinned Redux Toolkit checkout. No package manager is invoked.
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { sha, emit, compiler, compilerOptions, verifyEmission } from './emit-check.mjs'
import { VERSION, scan, check, deliver } from '../../dist/engine.js'
import { patch } from '../../dist/display.js'
import { undo } from '../../dist/transaction/index.js'

const here = await realpath(import.meta.dirname)
if (!process.argv[2] || process.argv.length > 4) {
  throw new Error('Usage: node scripts/redux/run.mjs <checkout> [output-parent]')
}
const original = await realpath(process.argv[2])
const outputParent = await realpath(process.argv[3] ?? tmpdir())
const relativeOutput = relative(original, outputParent)
assert(
  isAbsolute(relativeOutput) || relativeOutput === '..' || relativeOutput.startsWith('..' + sep),
  'Choose an output directory outside the Redux checkout',
)
const pilot = JSON.parse(await readFile(join(here, 'selection.json'), 'utf8'))
const revision = '69820b1eeba213891b8b32c113358c8b748801c6'
assert.equal(pilot.revision, revision)
const git = join(original, '.git')
const head = (await readFile(join(git, 'HEAD'), 'utf8')).trim()
let commit = head
if (head.startsWith('ref: ')) {
  const ref = head.slice(5)
  assert(/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(ref) && !ref.includes('..'), 'Unsupported Git ref')
  try {
    commit = (await readFile(join(git, ref), 'utf8')).trim()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const packed = await readFile(join(git, 'packed-refs'), 'utf8')
    commit = packed
      .split(/\r?\n/)
      .find((line) => line.endsWith(' ' + ref))
      ?.split(' ')[0]
  }
}
assert.equal(commit, revision, 'Use the Redux Toolkit revision listed in selection.json')
const home = await mkdtemp(join(outputParent, 'shrink-redux-'))
const root = join(home, 'project')
const temp = join(home, 'tmp')
await mkdir(temp)
process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp
const progress = (message) => console.error(new Date().toISOString(), message)
const json = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n')
const scope = pilot.selected.filter(
  ([, rule, path]) => rule === 'ts.unused-import' && path.startsWith('packages/toolkit/src/query/core/'),
)
assert.equal(scope.length, 12)
const paths = [...new Set(scope.map((entry) => entry[2]))].sort()
assert.equal(paths.length, 7)
const result = {
  ok: false,
  project: pilot.project,
  revision,
  run: basename(home),
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  shrink: VERSION,
  compiler,
  compilerOptions,
  target: 'ES2024',
  module: 'ESNext',
  verificationScope:
    'Isolated transpilation with TypeScript 7.1.2. Compare every emitted JS byte and SHA-256, with source maps disabled. No Redux code, package manager, project tests, declaration emit or full type check.',
  excluded: pilot.excluded,
  treeHashMethod:
    'SHA-256 of JSON.stringify(sorted [slash-relative path, byte count, SHA-256] records, with [directory + slash] records for all subdirectories). Git metadata omitted from source copy. Generated Shrink journal archived separately after undo.',
  trees: {},
}
assert.equal(result.excluded.length, 2)

async function tree(dir, skipGit = false) {
  const rows = []
  async function visit(prefix) {
    for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
      if (skipGit && entry.name === '.git') continue
      const path = prefix + entry.name
      if (entry.isDirectory()) {
        rows.push([path + '/'])
        await visit(path + '/')
      } else {
        assert(entry.isFile(), 'Unexpected special file or link: ' + path)
        const bytes = await readFile(join(dir, path))
        rows.push([path, bytes.length, sha(bytes)])
      }
    }
  }
  await visit('')
  rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return rows
}
function summary(rows) {
  return {
    directories: rows.filter((row) => row.length === 1).length,
    files: rows.filter((row) => row.length === 3).length,
    bytes: rows.reduce((n, [, bytes]) => n + (bytes ?? 0), 0),
    sha256: sha(JSON.stringify(rows)),
  }
}
function typeImports(text) {
  const bindings = []
  const rest = text.replace(
    /^import type\s*\{([^}]+)\}\s+from\s+['"]([^'"\r\n]+)['"];?[ \t]*\r?\n/gm,
    (_all, list, source) => {
      for (const name of list
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean))
        bindings.push({ source, name })
      return ''
    },
  )
  return { bindings, rest }
}

async function run() {
  progress('Copying the source tree without Git metadata into ' + home)
  result.trees.source = summary(await tree(original, true))
  await cp(original, root, {
    recursive: true,
    errorOnExist: true,
    force: false,
    filter: (path) => basename(path) !== '.git',
  })
  const before = await tree(root)
  assert(!before.some(([path]) => path.startsWith('.shrink/')))
  const hashes = new Map(before.map(([name, , digest]) => [name, digest]))
  for (const file of paths) assert.equal(hashes.get(file), pilot.hashes[file], 'Input bytes differ: ' + file)
  result.trees.before = summary(before)
  assert.deepEqual(result.trees.before, result.trees.source)
  await json(join(home, 'before-tree.json'), before)
  progress('Fresh full scan')
  const analysis = await scan(root, { progress })
  result.scan = {
    summary: analysis.summary,
    fingerprint: analysis.fingerprint,
    warnings: analysis.project.warnings,
    elapsedMs: analysis.elapsedMs,
  }
  const candidates = scope.map(([pilotId, rule, path, line, name]) => {
    const matches = analysis.findings.filter(
      (f) => f.rule === rule && f.path === path && f.line === line && f.name === name,
    )
    assert.equal(matches.length, 1, 'Expected exactly one current finding for ' + pilotId)
    const candidate = matches[0]
    assert.equal(candidate.risk, 'safe', pilotId)
    assert(candidate.edits?.length && candidate.edits.every((edit) => edit.path === path && !edit.delete))
    return candidate
  })
  result.candidates = candidates
  result.currentIdsMatchPilot = candidates.every((item, index) => item.id === scope[index][0])
  await json(join(home, 'scan.json'), result)
  const raw = patch(analysis, candidates)
  await writeFile(join(home, 'changes.patch'), raw)
  result.patchSha256 = sha(raw)
  const sourceTexts = new Map(
    analysis.project.files.filter((file) => paths.includes(file.path)).map((file) => [file.path, file.text]),
  )
  const imports = []
  for (const file of paths) {
    const text = sourceTexts.get(file)
    const source = typeImports(text)
    const names = candidates.filter((f) => f.path === file).flatMap((f) => f.name.split(', '))
    for (const name of names) {
      assert.match(name, /^\w+$/)
      const occurrences = [...text.matchAll(new RegExp('\\b' + name + '\\b', 'g'))].length
      const matches = source.bindings.filter((item) => item.name === name)
      assert.equal(matches.length, 1, 'Missing explicit type import for ' + name)
      assert.equal(occurrences, 1, 'Unexpected additional occurrence of ' + name + ' in ' + file)
      imports.push({ file, ...matches[0], occurrences })
    }
  }
  assert.equal(imports.length, 15)
  result.removedTypeBindings = imports
  progress('Recording independent pre-edit JavaScript bytes for all seven files')
  const reference = join(home, 'oracle.json')
  const entries = await emit(root, paths)
  await json(reference, { compiler, compilerOptions, entries })
  result.emittedBytes = entries.reduce((sum, item) => sum + item.jsBytes, 0)
  const argv = [process.execPath, join(here, 'emit-check.mjs'), reference]
  result.harnessSha256 = sha(await readFile(argv[1]))
  result.runnerSha256 = sha(await readFile(join(here, 'run.mjs')))
  const checked = await check(
    analysis,
    candidates.map((f) => f.id),
    { argv, timeoutMs: 300000, maxRuns: 1, onProgress: progress },
  )
  const v = checked.verification
  result.verification = v
  result.bytesSaved = checked.bytes
  await json(join(home, 'verification.json'), result)
  assert(v.baseline.ok && v.trials.length === 1 && v.trials[0].check.ok)
  assert.equal(checked.accepted.length, candidates.length)
  assert.equal(v.rejected.length + v.skipped.length, 0)
  const baseline = JSON.parse(v.baseline.output)
  const trial = JSON.parse(v.trials[0].check.output)
  assert.deepEqual(
    baseline.entries,
    entries.map(({ base64, ...row }) => row),
  )
  assert.equal(trial.filesCompared, paths.length)
  assert(trial.byteIdentical && baseline.byteIdentical)
  for (const [index, item] of trial.entries.entries()) {
    assert.notEqual(item.inputSha256, entries[index].inputSha256)
    assert.equal(item.jsSha256, entries[index].jsSha256)
  }
  result.emission = { baseline, trial }
  progress('Delivering only to the disposable checkout')
  const session = await deliver(analysis, checked)
  result.session = session
  try {
    assert.deepEqual([...session.paths].sort(), paths)
    const applied = await tree(root)
    await json(join(home, 'applied-tree.json'), applied)
    result.trees.applied = summary(applied.filter(([path]) => !path.startsWith('.shrink/')))
    assert.equal(result.trees.before.bytes - result.trees.applied.bytes, checked.bytes)
    const untouched = (rows) => rows.filter(([path]) => !paths.includes(path) && !path.startsWith('.shrink/'))
    assert.deepEqual(untouched(applied), untouched(before))
    for (const file of paths) {
      const beforeImports = typeImports(sourceTexts.get(file))
      const afterImports = typeImports(await readFile(join(root, file), 'utf8'))
      const removed = imports.filter((item) => item.file === file).map((item) => item.name)
      assert.equal(beforeImports.rest, afterImports.rest, file)
      assert.deepEqual(
        afterImports.bindings,
        beforeImports.bindings.filter((item) => !removed.includes(item.name)),
      )
    }
    result.onlyExpectedTypeImportsChanged = true
    result.emission.delivered = await verifyEmission(root, reference)
    assert.deepEqual(result.emission.delivered, trial)
  } finally {
    progress('Restoring the same session and checking all original files')
    result.undo = await undo(root, session.id)
    const restored = await tree(root)
    result.trees.afterUndoIncludingJournal = summary(restored)
    const journal = join(root, '.shrink')
    assert.equal(await realpath(journal), journal)
    assert.deepEqual(
      restored.filter(([path]) => path.startsWith('.shrink/')).map(([path]) => path),
      ['.shrink/', '.shrink/v1/', '.shrink/v1/.gitignore'],
    )
    await rename(journal, join(home, 'archived-journal'))
    const after = await tree(root)
    await json(join(home, 'after-tree.json'), after)
    result.trees.afterUndo = summary(after)
    assert.deepEqual(after, before)
    result.trees.sourceAfter = summary(await tree(original, true))
    assert.deepEqual(result.trees.sourceAfter, result.trees.source)
  }
  result.ok = true
}

try {
  await run()
} catch (error) {
  result.error = String(error.stack ?? error)
  throw error
} finally {
  await json(join(home, 'results.json'), result)
  console.log(
    JSON.stringify(
      {
        ok: result.ok,
        run: home,
        bytesSaved: result.bytesSaved,
        emittedBytes: result.emittedBytes,
        trees: result.trees,
        error: result.error,
      },
      null,
      2,
    ),
  )
}
