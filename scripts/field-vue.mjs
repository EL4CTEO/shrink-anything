// Build Shrink first. Run from the Shrink repository with a clean LF checkout.
// node scripts/field-vue.mjs [checkout] --out-dir vue-evidence
// The only project check is node --check scripts/release.js. Never import or execute the release script.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { VERSION, changesFor, history, scan } from '../dist/index.js'
import { check, deliver } from '../dist/engine.js'
import { undo } from '../dist/transaction/index.js'
import { patch } from '../dist/display.js'
import { inspect } from '../dist/semantic/compiler.js'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'out-dir': { type: 'string', default: 'vue-evidence' }, help: { type: 'boolean', short: 'h' } },
})
const usage = 'node scripts/field-vue.mjs [checkout] [--out-dir directory]'
if (values.help) {
  console.log(usage + '\nDefaults to ../field/core and vue-evidence. Use a fresh output directory.')
  process.exit(0)
}
assert(positionals.length <= 1 && values['out-dir'], usage)
const checkout = realpathSync.native(positionals[0] ?? '../field/core')
const output = resolve(values['out-dir'])
const revision = '2f58b13776679d67f1de87f45e148d72ea73ef9e'
const expectedTree = 'a970bd6ca3083d76408d876b654a0a1af1c627554e54083e05078e296af4fd4c'
const expectedCut = 'f354280a99553b0b78d3925d6662043d9ebecd7f2c6dc7be332f0997e5240b98'
const target = 'scripts/release.js'
const name = 'isCorePackage'
const id = 'f22164facab6'
const patchName = 'isCorePackage.patch'
const sha = (data) => hash('sha256', data)
const info = (data) => ({ bytes: data.length, sha256: sha(data) })
const progress = (text) => console.error(text)
delete process.env.NODE_OPTIONS
delete process.env.NODE_COMPILE_CACHE

function outsideCheckout(dir) {
  let existing = dir
  while (!existsSync(existing)) {
    const parent = dirname(existing)
    assert.notEqual(parent, existing, 'The output drive is unavailable')
    existing = parent
  }
  const canonical = resolve(realpathSync.native(existing), relative(existing, dir))
  const rel = relative(checkout, canonical)
  assert(
    isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep),
    'Keep temporary files and outputs outside the Vue checkout',
  )
}
outsideCheckout(tmpdir())
outsideCheckout(output)
for (const file of ['evidence.json', patchName])
  assert(!existsSync(join(output, file)), 'Use a fresh output directory')

// Compare the index with HEAD and the actual bytes with a pinned digest.
// Avoid Git clean filters, working-tree hooks, external diff drivers and lazy fetching.
function trackedFiles() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  const git = (...args) =>
    execFileSync(
      'git',
      ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-C', checkout, ...args],
      { env, encoding: 'utf8', windowsHide: true },
    )
  assert.equal(git('rev-parse', '--show-prefix').trim(), '', 'Expected the root of a Git checkout')
  assert.equal(git('rev-parse', 'HEAD').trim(), revision, 'Expected the pinned vuejs/core commit')
  assert.equal(git('ls-files', '--others', '--exclude-standard', '-z'), '', 'Untracked files in Vue checkout')
  const entries = git('ls-tree', '-r', '-z', 'HEAD').split('\0').filter(Boolean)
  const staged = git('ls-files', '--stage', '-z').split('\0').filter(Boolean)
  const paths = []
  const expected = entries.map((entry) => {
    const row = /^(100644|100755) blob ([a-f0-9]{40})\t(.*)$/.exec(entry)
    assert(row, 'Expected regular tracked files only')
    const [, mode, oid, file] = row
    const absolute = join(checkout, file)
    assert.equal(realpathSync.native(absolute), absolute, 'Expected a regular checkout without links')
    const stat = lstatSync(absolute)
    assert(stat.isFile())
    if (process.platform !== 'win32')
      assert.equal(Boolean(stat.mode & 0o100), mode === '100755', 'Changed executable mode')
    paths.push(file)
    return mode + ' ' + oid + ' 0\t' + file
  })
  assert.deepEqual(staged.sort(), expected.sort(), 'Index differs from HEAD')
  return paths.sort()
}

function snapshot(root, files) {
  files ??= readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((file) => !file.startsWith('.shrink/'))
    .sort()
  return new Map(
    files.map((file) => {
      assert(lstatSync(join(root, file)).isFile(), 'Unexpected non-file in snapshot')
      return [file, readFileSync(join(root, file))]
    }),
  )
}
function summary(tree) {
  const records = Array.from(tree, ([file, data]) => [file, data.length, sha(data)])
  return {
    files: records.length,
    bytes: records.reduce((n, row) => n + row[1], 0),
    sha256: sha(JSON.stringify(records)),
  }
}
function compare(actual, expected) {
  assert.deepEqual([...actual.keys()], [...expected.keys()], 'File list changed')
  for (const [file, data] of expected) assert(actual.get(file).equals(data), 'Unexpected content in ' + file)
}

async function audit(text, edit) {
  assert(!/\beval\b|\bwith\s*\(|\bexport\s+/.test(text))
  return inspect(new Map([[target, text]]), async (program, issues) => {
    assert.deepEqual(issues, [])
    const ast = await program.getSourceFile(target)
    const checker = program.getProject().checker
    const statement = ast.statements.find((s) => s.declarationList?.declarations[0]?.name?.text === name)
    assert.equal(statement.getStart(ast), edit.start)
    const binding = statement.declarationList.declarations[0].name
    const symbol = await checker.getSymbolAtLocation(binding)
    assert.equal(symbol.declarations.length, 1)
    const handles = await checker.getReferencesToSymbolInFile(target, symbol)
    const positions = await Promise.all(
      handles.map(async (handle) => {
        const node = await handle.resolve()
        const pos = ast.getLineAndCharacterOfPosition(node.getStart(ast))
        return {
          line: pos.line + 1,
          column: pos.character + 1,
          declaration: node.getStart(ast) === binding.getStart(ast),
        }
      }),
    )
    assert.deepEqual(positions, [{ line: 92, column: 7, declaration: true }])
    return { declarations: 1, positions, nonDeclarationReferences: 0 }
  })
}

// Replay the unified deletion independently of Shrink's UTF-16 range edits.
function replay(raw, input) {
  const [from, to, header, ...body] = raw.split('\n')
  assert.equal(from, '--- a/' + target)
  assert.equal(to, '+++ b/' + target)
  const [, start, count, newStart, newCount] = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(header)
  assert.equal(start, newStart)
  assert.equal(body.pop(), '')
  assert(body.every((line) => line.startsWith(' ') || line.startsWith('-')))
  const before = body.map((line) => line.slice(1))
  const after = body.filter((line) => line.startsWith(' ')).map((line) => line.slice(1))
  assert.equal(before.length, Number(count))
  assert.equal(after.length, Number(newCount))
  const rows = input.split('\n')
  assert.deepEqual(rows.splice(Number(start) - 1, before.length, ...after), before)
  return Buffer.from(rows.join('\n'))
}

async function trial(root) {
  const original = snapshot(checkout, trackedFiles())
  const clean = summary(original)
  assert.equal(clean.sha256, expectedTree, 'Expected the pinned tracked files with LF line endings')
  const hits = []
  for (const [file, data] of original) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), data, { flag: 'wx' })
    if (data.includes(name))
      data
        .toString('utf8')
        .split('\n')
        .forEach((row, i) => {
          for (const match of row.matchAll(/isCorePackage/g))
            hits.push({ path: file, line: i + 1, column: match.index + 1 })
        })
  }
  assert.deepEqual(hits, [{ path: target, line: 92, column: 7 }])
  assert.equal(JSON.parse(original.get('package.json').toString('utf8')).type, 'module')
  const beforeCopy = snapshot(root)
  compare(beforeCopy, original)
  const analysis = await scan(root, { only: ['code'], progress })
  assert.deepEqual(analysis.project.warnings, [])
  const found = analysis.findings.filter((item) => item.path === target && item.name === name)
  assert.equal(found.length, 1)
  const [finding] = found
  assert.equal(finding.id, id)
  assert.equal(finding.rule, 'ts.unreachable-group')
  assert.equal(finding.risk, 'safe')
  assert.equal(finding.edits.length, 1)
  assert.equal(finding.edits[0].replacement, '')
  const source = original.get(target)
  const text = source.toString('utf8')
  const semanticReferences = await audit(text, finding.edits[0])
  const changes = changesFor(analysis.project, found)
  assert.deepEqual(
    changes.map((item) => item.path),
    [target],
  )
  const after = changes[0].after
  assert.equal(sha(after), expectedCut)
  assert.equal(source.length - after.length, 265)
  const raw = patch(analysis, found)
  assert(replay(raw, text).equals(after), 'Patch differs from planned edit')

  // Use the current Node executable directly. No shell, package manager or project-supplied executable.
  const options = {
    argv: [process.execPath, '--check', target],
    timeoutMs: 300000,
    maxRuns: 1,
    onProgress: progress,
  }
  const checked = await check(analysis, [id], options)
  const verification = checked.verification
  assert(verification.baseline.ok)
  assert.deepEqual(verification.accepted, [id])
  assert.equal(verification.trials.length, 1)
  assert(verification.trials[0].check.ok)
  assert.equal(checked.bytes, 265)
  compare(snapshot(root), original)
  const session = await deliver(analysis, checked)
  let applied
  try {
    assert.deepEqual(session.paths, [target])
    applied = snapshot(root)
    compare(applied, new Map(original).set(target, after))
  } finally {
    assert.equal((await undo(root, session.id)).id, session.id)
  }
  const restored = snapshot(root)
  compare(restored, original)
  assert.equal((await history(root)).length, 0)
  const finalSource = snapshot(checkout, trackedFiles())
  compare(finalSource, original)
  const result = (run) => ({ ok: run.ok, code: run.code, durationMs: run.durationMs })
  const evidence = {
    source: {
      project: 'vuejs/core',
      revision,
      sourceUrl: 'https://github.com/vuejs/core/blob/' + revision + '/' + target + '#L92-L103',
    },
    environment: { engine: VERSION, node: process.version, platform: process.platform, arch: process.arch },
    scan: {
      only: ['code'],
      elapsedMs: analysis.elapsedMs,
      fingerprint: analysis.fingerprint,
      warnings: [],
      summary: analysis.summary,
    },
    candidate: finding,
    staticAudit: {
      textOccurrences: hits,
      semanticReferences,
      moduleType: 'ES module via package.json',
      exported: false,
      directEvalOrWithDetected: false,
    },
    patch: {
      path: patchName,
      sha256: sha(raw),
      bytes: Buffer.byteLength(raw),
      removedSourceBytes: 265,
      removedLines: 12,
      sourceLineEnding: 'LF',
      replay: { matchesAppliedFile: true, sha256: sha(after) },
    },
    verification: {
      command: 'node --check scripts/release.js',
      timeoutMs: options.timeoutMs,
      maxRuns: 1,
      typescriptPreflight: 'passed',
      baseline: result(verification.baseline),
      trials: [{ ids: [id], check: result(verification.trials[0].check) }],
      accepted: verification.accepted,
      rejected: verification.rejected,
      skipped: verification.skipped,
    },
    file: {
      path: target,
      before: info(source),
      planned: info(after),
      afterCut: info(applied.get(target)),
      afterUndo: info(restored.get(target)),
    },
    tree: {
      hashMethod:
        'SHA-256 of JSON.stringify(sorted [path, byteCount, fileSha256] entries). Tracked files only, excluding the local .shrink journal.',
      originalBefore: clean,
      copyBefore: summary(beforeCopy),
      copyAfterCut: summary(applied),
      copyAfterUndo: summary(restored),
      originalAfter: summary(finalSource),
    },
    transaction: {
      scope: 'disposable copy only',
      session,
      changedPaths: [target],
      undo: {
        restoredSession: session.id,
        historyEntriesRemaining: 0,
        restoredFileBytesIdentical: true,
        restoredTreeBytesIdentical: true,
        originalTreeBytesIdentical: true,
      },
    },
    limitations: [
      'Only syntax and file integrity were checked. No application tests, release workflow or Vue scripts were executed.',
      'This trial cannot establish runtime equivalence. The deletion leaves two adjacent blank lines. Formatting was not checked.',
    ],
  }
  return { raw, evidence }
}

const temp = mkdtempDisposableSync(join(tmpdir(), 'vue-undo-'))
try {
  const { raw, evidence } = await trial(join(temp.path, 'core'))
  const json = JSON.stringify(evidence, null, 2) + '\n'
  mkdirSync(output, { recursive: true })
  outsideCheckout(output)
  writeFileSync(join(output, patchName), raw, { flag: 'wx' })
  writeFileSync(join(output, 'evidence.json'), json, { flag: 'wx' })
  process.stdout.write(json)
} finally {
  temp.remove()
}
