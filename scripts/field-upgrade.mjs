// Compare complete pinned source trees in fresh processes. No package install,
// execution of target code, edits, or timing claims. Baseline is the 1.0 release.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [directory, baseline, output, ...names] = process.argv.slice(2)
const digest = (data) => hash('sha256', JSON.stringify(data), 'hex')
const git = (dir, ...args) =>
  execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], { encoding: 'utf8' }).trim()
if (directory === '--one') {
  const tool = await import(pathToFileURL(resolve(baseline, 'dist/index.js')).href)
  const current = tool.VERSION === '1.5.0'
  if (!current) assert.equal(tool.VERSION, '1.0.0')
  const analysis = await tool.scan(output, current ? { full: true } : { deep: true })
  const { project, findings, summary } = analysis
  const files = new Map(project.files.map((f) => [f.path, f]))
  const selected = tool.select(findings)
  const edits = tool.changesFor(project, selected)
  const bytes = edits.reduce((n, e) => n + files.get(e.path).bytes - (e.after?.length ?? 0), 0)
  assert.equal(bytes, summary.estimatedBytes)
  assert.equal(selected.length, summary.eligible)
  const byRule = {}
  for (const finding of selected) {
    const row = (byRule[finding.rule] ??= { count: 0, bytes: 0 })
    row.count++
    row.bytes += finding.bytes
  }
  const sources = digest(project.files.map((f) => [f.path, f.hash]))
  const changeDigest = digest(edits.map((e) => [e.path, e.hash, e.after && hash('sha256', e.after, 'hex')]))
  let compiler
  if (current && edits.some((e) => /\.[cm]?[jt]sx?$/.test(e.path) && e.after)) {
    const { checkSyntax } = await import('../dist/semantic/compiler.js')
    const issues = await checkSyntax(project, edits)
    compiler = issues.length ? 'failed' : 'passed'
    if (issues.length) throw Error(JSON.stringify(issues.slice(0, 6)))
  }
  process.stdout.write(
    JSON.stringify({
      version: tool.VERSION,
      sources,
      files: summary.files,
      bytes: summary.bytes,
      protected: summary.protected,
      eligible: summary.eligible,
      review: summary.review,
      near: findings.filter((f) => f.rule === 'duplicate.near').length,
      reducedFiles: edits.length,
      proposedBytes: bytes,
      byRule,
      changeDigest,
      compiler,
      warnings: project.warnings.length,
    }),
  )
} else {
  if (!output)
    throw Error(
      'Usage: node scripts/field-upgrade.mjs <checkouts> <built-v1-directory> <new-results.json> [names...]',
    )
  const records = JSON.parse(
    readFileSync(new URL('../docs/evidence/combined.json', import.meta.url)),
  ).workloads
  const rows = []
  for (const { project, revision } of records) {
    const name = project.split('/').at(-1)
    if (names.length && !names.includes(name)) continue
    const path = resolve(directory, name)
    assert.equal(git(path, 'rev-parse', 'HEAD'), revision)
    assert.equal(git(path, 'status', '--porcelain'), '')
    function run(root) {
      return JSON.parse(
        execFileSync(process.execPath, [import.meta.filename, '--one', root, path], {
          encoding: 'utf8',
          timeout: 360000,
          windowsHide: true,
        }),
      )
    }
    const before = run(resolve(baseline))
    const after = run(resolve(import.meta.dirname, '..'))
    assert.equal(before.version, '1.0.0')
    assert.equal(after.version, '1.5.0')
    assert.equal(before.sources, after.sources)
    assert.equal(git(path, 'status', '--porcelain'), '')
    rows.push({ project, revision, before, after })
    console.log(
      project,
      after.files,
      'files',
      before.proposedBytes,
      '→',
      after.proposedBytes,
      'proposed bytes',
      after.eligible,
      'changes',
    )
  }
  assert.ok(rows.length)
  const total = (key) =>
    Object.fromEntries(
      ['files', 'bytes', 'eligible', 'review', 'near', 'reducedFiles', 'proposedBytes', 'warnings'].map(
        (field) => [field, rows.reduce((s, r) => s + r[key][field], 0)],
      ),
    )
  const result = {
    node: process.version,
    platform: process.platform,
    scope: '1.0.0 --deep vs 1.5.0 --full',
    before: total('before'),
    after: total('after'),
    rows,
  }
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
  console.log(result.before, result.after)
}
