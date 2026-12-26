// Join separate field batches only after verifying checkout, digest and evidence parity.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'

const [first, second, output, ...extras] = process.argv.slice(2)
assert(
  first && second && output && !extras.length,
  'Usage: node scripts/field-merge.mjs first.json second.json combined.json',
)
const read = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const a = read(first)
const b = read(second)
for (const key of ['shrink', 'node', 'platform', 'arch', 'processor'])
  assert.equal(a[key], b[key], key + ' changed across batches')
assert(!a.batches && !b.batches, 'Use two independent runs')
assert(
  a.started && a.updated && b.started && b.updated && Date.parse(a.updated) <= Date.parse(b.started),
  'Expected two non-overlapping batches in chronological order',
)
const batches = [a, b].map(({ started, updated, workloads }) => {
  const runs = workloads[0]?.samples.length
  assert(runs > 0 && workloads.every((w) => w.samples.length === runs), 'Missing samples')
  assert.equal(new Set(workloads.map((w) => w.project)).size, workloads.length, 'Duplicate projects')
  return { started, updated, runs }
})
assert.equal(a.workloads.length, b.workloads.length, 'Project list changed')
const workloads = a.workloads.map(({ samples, ...item }) => {
  const match = b.workloads.find((w) => w.project === item.project)
  assert(match, 'Missing ' + item.project)
  const { samples: extra, ...properties } = match
  assert.deepEqual(
    item,
    properties,
    'Changed revision, fingerprint, report digest or evidence for ' + item.project,
  )
  return { ...item, samples: [...samples, ...extra] }
})
writeFileSync(output, JSON.stringify({ ...a, updated: b.updated, batches, workloads }, null, 2) + '\n', {
  flag: 'wx',
})
console.log(
  workloads.length +
    ' identical reports · ' +
    workloads.reduce((n, w) => n + w.samples.length, 0) +
    ' samples',
)
