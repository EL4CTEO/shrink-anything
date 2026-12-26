import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discover } from './discover.js'
import { fingerprint } from './edits.js'
import { check, deliver, scan, type ScanOptions } from './engine.js'
import { undo } from './transaction/index.js'

export const sample = {
  'package.json':
    JSON.stringify(
      { name: 'orchard', private: true, type: 'module', dependencies: { 'tiny-invariant': '^1.0.0' } },
      null,
      2,
    ) + '\n',
  'src/cart.js': [
    'export function total(items) {',
    '  return items.reduce((sum, item) => sum + item.price, 0)',
    '}',
    '',
    'function oldTax(price) {',
    '  return round(price * 0.18)',
    '}',
    '',
    'function round(value) {',
    '  return Math.round(value * 100) / 100',
    '}',
    '',
    'export function hasItems(items) {',
    '  if (items.length > 0) return true',
    '  return false',
    '}',
    '',
  ].join('\n'),
  'tests/cart.test.js': [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { total, hasItems } from '../src/cart.js'",
    "test('sums prices', () => assert.equal(total([{ price: 3 }, { price: 7 }]), 10))",
    "test('empty cart', () => assert.equal(total([]), 0))",
    "test('has items', () => assert.equal(hasItems([1]), true))",
    '',
  ].join('\n'),
  'assets/previous-badge.svg':
    '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><circle cx="36" cy="36" r="32" fill="#49e7ad"/></svg>\n',
}

export async function demo(progress?: ScanOptions['progress']) {
  const dir = await mkdtemp(join(tmpdir(), 'shrink-demo-'))
  try {
    for (const folder of ['src', 'tests', 'assets']) await mkdir(join(dir, folder))
    for (const [name, text] of Object.entries(sample)) await writeFile(join(dir, name), text)
    const a = await scan(dir, { progress })
    const plan = await check(a, undefined, {
      argv: [process.execPath, '--test'],
      timeoutMs: 30000,
      maxRuns: 8,
      onProgress: progress,
    })
    if (!plan.accepted.length)
      throw new Error(
        'Demo verification failed: ' +
          (plan.verification.baseline.reason ?? plan.verification.trials.at(-1)?.check.reason),
      )
    progress?.('Applying in a throwaway folder')
    await deliver(a, plan)
    const reduced = await discover(dir)
    progress?.('Restoring every original byte')
    await undo(dir)
    if (fingerprint(await discover(dir)) !== a.fingerprint)
      throw new Error('Demo failed to restore originals.')
    return {
      name: 'Orchard',
      findings: a.findings.map((f) => ({ title: f.title, risk: f.risk, bytes: f.bytes })),
      tests: plan.verification.baseline.tests,
      accepted: plan.accepted.length,
      before: a.summary.bytes,
      after: reduced.files.reduce((n, f) => n + f.bytes, 0),
      restored: true,
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
