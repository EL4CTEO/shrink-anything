// Read-only exercise of the MCP inspection reader. No persisted cache or project scripts.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { basename, resolve } from 'node:path'
import { strict as assert } from 'node:assert'
import { createReader } from '../dist/reader.js'
import { report, VERSION } from '../dist/engine.js'

if (!process.argv[2]) throw Error('Usage: node scripts/inspect-bench.mjs <clean-checkout> [repeated-reads]')
const root = resolve(process.argv[2])
const repeats = Number(process.argv[3] ?? 5)
assert(Number.isInteger(repeats) && repeats > 0 && repeats <= 50)
const git = (...args) =>
  execFileSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8' }).trim()
assert.equal(git('status', '--porcelain'), '', 'Expected a clean checkout')
const read = createReader(root, {})
const data = {
  version: VERSION,
  node: process.version,
  platform: process.platform,
  checkout: basename(root),
  revision: git('rev-parse', 'HEAD'),
  samples: [],
}
for (let i = 0; i <= repeats; i++) {
  const start = performance.now()
  const a = await read()
  const wallMs = Math.round(performance.now() - start)
  const { fingerprint, summary, findings, warnings, cached } = report(a)
  const digest = createHash('sha256')
    .update(JSON.stringify([summary, findings, warnings]))
    .digest('hex')
  assert.equal(cached, i > 0, 'Expected a fresh first read, followed by cache hits')
  if (i === 0)
    Object.assign(data, {
      fingerprint,
      digest,
      files: summary.files,
      findings: findings.length,
      warnings: warnings.length,
    })
  assert.equal(fingerprint, data.fingerprint, 'Inputs changed')
  assert.equal(digest, data.digest, 'Evidence changed')
  data.samples.push({ cached, wallMs })
}
assert.equal(git('status', '--porcelain'), '', 'Checkout changed')
console.log(JSON.stringify(data, null, 2))
