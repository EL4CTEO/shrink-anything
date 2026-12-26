// Reproduce docs/deps.md on a trusted, single-package npm checkout.
// Never launch npm or project code. Only 'prepare' writes, to a new directory.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scan, select, changesFor, dependencyImpact, VERSION } from '../dist/index.js'

const [mode, original, reduced] = process.argv.slice(2)
if (!original || !reduced || !['prepare', 'compare'].includes(mode)) {
  throw new Error('Usage: node scripts/deps-bench.mjs prepare|compare ORIGINAL REDUCED')
}

const { project, findings } = await scan(original, { only: ['dep'], deps: true })
const selected = select(findings).filter((f) => f.rule === 'deps.npm-prune')
const changes = changesFor(project, selected)
assert.deepEqual(
  changes.map((c) => c.path),
  ['package-lock.json', 'package.json'],
  'Expected locked pruning edits for a single root package',
)
const manifest = JSON.parse(readFileSync(join(original, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))
assert.equal(manifest.workspaces, undefined, 'Use a single-package app')

if (mode === 'prepare') {
  mkdirSync(reduced)
  for (const change of changes) writeFileSync(join(reduced, change.path), change.after, { flag: 'wx' })
} else {
  for (const change of changes)
    assert(
      readFileSync(join(reduced, change.path)).equals(change.after),
      'Unexpected changes to ' + change.path,
    )
  const { packages, ...impact } = await dependencyImpact(project, selected)
  const baseline = measure(original)
  const candidate = measure(reduced)
  const removed = [...baseline.packages.keys()].filter((p) => !candidate.packages.has(p))
  assert.deepEqual(removed.sort(), packages.map((pkg) => pkg.path).sort())
  for (const [path, digest] of candidate.packages)
    assert.equal(digest, baseline.packages.get(path), 'Added or changed package ' + path)
  assert.equal(impact.installedBytes, baseline.bytes - candidate.bytes)
  console.log(
    JSON.stringify(
      {
        version: VERSION,
        name: manifest.name,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        lockfileVersion: JSON.parse(changes[0].after.toString().replace(/^\uFEFF/, '')).lockfileVersion,
        selected: selected.map((f) => f.name),
        editedBytes: Object.fromEntries(
          changes.map((c) => [c.path, project.files.find((f) => f.path === c.path).bytes - c.after.length]),
        ),
        before: { files: baseline.files, bytes: baseline.bytes },
        after: { files: candidate.files, bytes: candidate.bytes },
        declarations: impact.declarations,
        removedPackages: removed.length,
        transitive: removed.length - impact.declarations,
        measuredBytes: impact.installedBytes,
        matchedRemovalPaths: true,
        identicalRetainedPackages: true,
      },
      null,
      2,
    ),
  )
}

// Ignore npm's hidden lock and generated executable shims. Assign each file
// to the actual package directory, independently of both lockfile graphs.
function measure(root) {
  const result = { packages: new Map(), files: 0, bytes: 0 }
  function walk(dir, owner, fingerprints) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = dir + '/' + entry.name
      if (!owner && entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (dir === owner && entry.name === 'node_modules') walk(path)
        else if (owner || entry.name.startsWith('@')) walk(path, owner, fingerprints)
        else {
          const files = []
          walk(path, path, files)
          result.packages.set(
            path,
            hash('sha256', JSON.stringify(files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))),
          )
        }
      } else {
        assert(owner && entry.isFile(), 'Unexpected entry ' + path)
        const data = readFileSync(join(root, path))
        fingerprints.push([path, hash('sha256', data)])
        result.files++
        result.bytes += data.length
      }
    }
  }
  walk('node_modules')
  return result
}
