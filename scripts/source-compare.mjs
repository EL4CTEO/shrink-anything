#!/usr/bin/env node
// Compare source edits on the pinned field corpus. No project imports, builds or writes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import { discover } from '../dist/discover.js'
import { changesFor, fingerprint, select } from '../dist/edits.js'
import { analyze } from '../dist/engine.js'
import { checkSyntax, isCode } from '../dist/semantic/compiler.js'
import pkg from '../package.json' with { type: 'json' }

if (process.argv.length !== 4)
  throw new Error('Usage: node scripts/source-compare.mjs <checkouts directory> <trusted esbuild executable>')
const [root, binary] = process.argv.slice(2).map((p) => realpathSync(p))
const executable = relative(root, binary)
assert(isAbsolute(executable) || executable.startsWith('..' + sep), 'Use esbuild outside the checkouts')
const run = (file, args, input) =>
  execFileSync(file, args, {
    cwd: import.meta.dirname,
    input,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
const checked = run(process.execPath, ['field-setup.mjs', '--check', root]).toString()
const pins = [
  ...checked.matchAll(/^verified ([\w-]+) ([a-f0-9]{40}) https:\/\/github\.com\/([\w/-]+)\.git\r?$/gm),
]
assert.equal(pins.length, 14, 'Expected the complete pinned field set')
const esbuild = run(binary, ['--version']).toString().trim()
const common = ['--target=esnext', '--platform=node', '--jsx=preserve', '--legal-comments=inline']
const direct = ['--minify-syntax', '--minify-whitespace', '--tree-shaking=false']
const shake = ['--tree-shaking=true', '--format=esm']
function transform(path, source, treeShaking = false) {
  const loader = extname(path).slice(1).toLowerCase().replace(/^[cm]/, '')
  const base = [...common, '--loader=' + loader, '--sourcefile=' + path]
  if (treeShaking) source = run(binary, [...base, ...shake], source)
  return run(binary, [...base, ...direct], source)
}

const options = { deep: true, graph: true, only: ['code', 'file', 'simplify'] }
const projects = []
for (const [, name, revision, repo] of pins) {
  const project = await discover(join(root, name))
  const sources = new Map(project.files.filter((file) => isCode(file.path)).map((f) => [f.path, f.text]))
  const results = sources.size ? await analyze(project, options) : []
  const findings = select(results).filter((f) => isCode(f.path))
  const changes = changesFor(project, findings)
  if (changes.length)
    assert.equal((await checkSyntax(project, changes)).length, 0, repo + ' syntax or binding failure')
  const fallback = []
  const digest = createHash('sha256')
  for (const { path, after } of changes) {
    const before = sources.get(path)
    assert(before != null && after != null, 'Expected JS/TS text edits: ' + path)
    let output = transform(path, before)
    if (!output.equals(transform(path, after))) {
      output = transform(path, before, true)
      assert(output.equals(transform(path, after, true)), repo + ' output changed: ' + path)
      fallback.push(path)
    }
    digest.update(path).update('\0').update(createHash('sha256').update(output).digest())
  }
  projects.push({
    repo,
    revision,
    fingerprint: fingerprint(project),
    jsTsFiles: sources.size,
    selected: findings.length,
    bytes: findings.reduce((n, f) => n + f.bytes, 0),
    changed: changes.length,
    direct: changes.length - fallback.length,
    afterTreeShaking: fallback.length,
    fallback,
    matchedSha256: changes.length ? digest.digest('hex') : null,
    ids: findings.map((f) => f.id),
    warnings: project.warnings.length,
  })
}
const totals = Object.fromEntries(
  ['jsTsFiles', 'selected', 'bytes', 'changed', 'direct', 'afterTreeShaking'].map((key) => [
    key,
    projects.reduce((n, p) => n + p[key], 0),
  ]),
)
console.log(
  JSON.stringify(
    {
      version: pkg.version,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      esbuild,
      scope:
        'All selected JS/TS edits, applied in memory per checkout. No project execution or manual exclusions.',
      options,
      common,
      direct,
      fallbackFirstPass: shake,
      matchedSha256:
        'SHA-256 of concatenated relative path, NUL and raw SHA-256 of matching output in change order.',
      totals,
      projects,
    },
    null,
    2,
  ),
)
