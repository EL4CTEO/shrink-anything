// Run after building Shrink. Never run the checkout's code or apply a patch to it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { discover } from '../dist/discover.js'
import { changesFor, compare, digest, fingerprint, select } from '../dist/edits.js'
import { scan, VERSION } from '../dist/engine.js'
import { fromPlan, savePatch, savePlan } from '../dist/handoff.js'

const revision = '69820b1eeba213891b8b32c113358c8b748801c6'
// The same full-tree hashes recorded by the independent TypeScript emission trial.
const original = '816e10af1e5de2bcc44573629b60db6f010c82c1c1e568aa93e5d553a7ed6cf6'
const reduced = 'c83b1f1c812bcee8408eebfc87cf8908f3edd8795b82b695ee1b3527e7b55da6'
const limits = { files: 1031, directories: 329, bytes: 6_666_043 }
const scope = { only: ['code'], exclude: ['**/__testfixtures__/**'] }
const usage = 'node scripts/handoff-field.mjs <pinned Redux Toolkit checkout>'
assert(process.argv.length === 3 && process.argv[2], usage)
const source = realpathSync.native(process.argv[2])
const temp = realpathSync.native(tmpdir())
const inside = relative(source, temp)
assert(
  isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep),
  'Keep temporary files outside the checkout.',
)
assert(
  lstatSync(join(source, '.git'), { throwIfNoEntry: false })?.isDirectory(),
  'Expected a standalone Git checkout.',
)

function snapshot(root) {
  const rows = []
  let bytes = 0
  function walk(prefix) {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      if (root === source && !prefix && entry.name === '.git') continue
      assert(rows.length < limits.files + limits.directories, 'Unexpected entries in the pinned tree.')
      const path = prefix + entry.name
      if (entry.isDirectory()) {
        rows.push([path + '/'])
        walk(path + '/')
      } else {
        const file = join(root, path)
        const st = lstatSync(file)
        bytes += st.size
        assert(
          st.isFile() && st.nlink === 1 && bytes <= limits.bytes,
          'Unexpected file or link in the pinned tree.',
        )
        rows.push([path, st.size, digest(readFileSync(file))])
      }
    }
  }
  walk('')
  rows.sort(([a], [b]) => compare(a, b))
  return { rows, sha256: digest(JSON.stringify(rows)) }
}

function info(file) {
  const data = readFileSync(file)
  return { bytes: data.length, sha256: digest(data) }
}

async function replay(dir) {
  const copy = join(dir, 'copy')
  const plan = join(dir, 'selection.json')
  const patch = join(dir, 'proposed.patch')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  Object.assign(env, {
    GIT_CEILING_DIRECTORIES: dir,
    GIT_CONFIG_GLOBAL: join(dir, 'absent-config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  })
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      env,
      windowsHide: true,
      timeout: 30000,
      encoding: 'utf8',
    }).trim()
  const head = () => git('-C', source, 'rev-parse', '--verify', 'HEAD')
  const apply = (...flags) => git('-C', copy, 'apply', ...flags, patch)
  assert.equal(head(), revision, 'Use the pinned Redux Toolkit revision.')
  const before = snapshot(source)
  assert.equal(before.sha256, original, 'Expected a clean checkout with matching line endings.')
  const first = await scan(source, scope)
  const items = select(first.findings)
  assert.equal(items.length, 12)
  await savePlan(plan, first, items)

  // Copy every pinned file, including those omitted by discovery. No Git
  // metadata, links or shared writable files pass into the scratch tree.
  mkdirSync(copy)
  for (const [path] of before.rows) {
    if (path.endsWith('/')) mkdirSync(join(copy, path))
    else copyFileSync(join(source, path), join(copy, path))
  }
  const copied = snapshot(copy).sha256
  assert.equal(copied, original)
  const second = await scan(copy, scope)
  assert.equal(second.fingerprint, first.fingerprint)
  const ids = await fromPlan(plan, second)
  assert.deepEqual(
    ids,
    items.map((item) => item.id),
  )
  const wrongScope = await scan(copy, { ...scope, only: ['asset'] })
  assert.equal(wrongScope.fingerprint, first.fingerprint)
  await assert.rejects(fromPlan(plan, wrongScope), /scope mismatch/)

  const replayed = select(second.findings, ids)
  const expected = changesFor(second.project, replayed)
  await savePatch(patch, second, replayed)
  apply('--check')
  apply()
  for (const change of expected) assert.deepEqual(readFileSync(join(copy, change.path)), change.after)
  const applied = snapshot(copy).sha256
  assert.equal(applied, reduced)
  await assert.rejects(fromPlan(plan, second), /changed/)
  apply('--reverse', '--check')
  apply('--reverse')
  const restored = snapshot(copy).sha256
  const sourceAfter = snapshot(source).sha256
  assert.equal(restored, original)
  assert.equal(sourceAfter, original)
  assert.equal(head(), revision)
  const restoredFingerprint = fingerprint(await discover(copy, scope))
  const sourceFingerprint = fingerprint(await discover(source, scope))
  assert.equal(restoredFingerprint, first.fingerprint)
  assert.equal(sourceFingerprint, first.fingerprint)
  return {
    ok: true,
    project: 'reduxjs/redux-toolkit',
    revision,
    version: VERSION,
    node: process.version,
    git: git('--version'),
    scope,
    checkoutFiles: before.rows.filter((row) => row.length === 3).length,
    scannedFiles: first.summary.files,
    warnings: first.project.warnings.length,
    replayedIds: ids,
    changedFiles: expected.map((change) => change.path),
    sourceReductionBytes: replayed.reduce((n, item) => n + item.bytes, 0),
    plan: info(plan),
    patch: info(patch),
    fingerprints: {
      source: first.fingerprint,
      copy: second.fingerprint,
      restored: restoredFingerprint,
      sourceAfter: sourceFingerprint,
    },
    treeHashMethod:
      'SHA-256 of JSON.stringify over sorted [relative path, length, SHA-256] and [directory + slash] rows excluding Git metadata.',
    trees: { source: before.sha256, copied, applied, restored, sourceAfter },
    checks: {
      scopeMismatchRejected: true,
      staleSnapshotRejected: true,
      gitApplyCheck: true,
      gitApplyReverseCheck: true,
      allEditedBytesMatched: true,
    },
    limitations:
      'Only the disposable copy received changes. No project scripts, runtime tests or upstream builds ran.',
  }
}

const scratch = mkdtempDisposableSync(join(temp, 'shrink-handoff-'))
try {
  console.log(JSON.stringify(await replay(scratch.path), null, 2))
} finally {
  scratch.remove()
}
