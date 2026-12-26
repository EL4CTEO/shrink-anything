import { mkdirSync, mkdtempDisposableSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { check, type ScanOptions } from '../src/engine.js'
import { createReader } from '../src/reader.js'

function fixture() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'shrink-reader-'))
  onTestFinished(() => temp.remove())
  writeFileSync(join(temp.path, 'index.html'), '<main/>')
  writeFileSync(join(temp.path, 'old.svg'), '<svg/>')
  return temp.path
}

it('keeps fresh inputs and isolates cached findings, warnings and options from readers', async () => {
  const root = fixture()
  const scope: ScanOptions = { only: ['asset'], exclude: [], cache: true }
  const read = createReader(root, scope)
  const cold = await read()
  expect(cold.cached).toBe(false)
  expect(cold.summary.eligible).toBe(1)
  const expected = structuredClone(cold)
  cold.project.files[0].text = 'stale text'
  cold.project.warnings.push('injected')
  cold.summary.eligible = 0
  cold.findings[0].evidence.push('injected')
  cold.findings[0].edits![0].path = 'wrong.svg'
  cold.options.only!.pop()
  cold.options.exclude!.push('old.svg')

  const signal = new AbortController().signal
  const warm = await read(signal)
  expect(warm.cached).toBe(true)
  expect(warm.options.signal).toBe(signal)
  expect(warm.project).toEqual(expected.project)
  expect(warm.project.files[0]).not.toBe(cold.project.files[0])
  expect(warm.summary).toEqual(expected.summary)
  expect(warm.findings).toEqual(expected.findings)
  expect(warm.fingerprint).toBe(expected.fingerprint)
  expect(Number.isInteger(warm.elapsedMs)).toBe(true)
  expect(warm.elapsedMs).toBeGreaterThanOrEqual(0)
  await expect(check(warm, undefined, { argv: ['do-not-run'], timeoutMs: 1000, maxRuns: 1 })).rejects.toThrow(
    /fresh scan/,
  )
  warm.findings[0].edits!.length = 0
  warm.project.warnings.push('also injected')
  const next = await read()
  expect(next.findings).toEqual(expected.findings)
  expect(next.project.warnings).toEqual([])
  expect(readdirSync(root).sort()).toEqual(['index.html', 'old.svg'])
})

it('invalidates for protected consumers even when file size stays constant', async () => {
  const root = fixture()
  const consumer = join(root, 'test.html')
  writeFileSync(consumer, '<img src="new.svg">')
  const read = createReader(root, { only: ['asset'] })
  const before = await read()
  expect(before.summary).toMatchObject({ protected: 1, eligible: 1 })
  writeFileSync(consumer, '<img src="old.svg">')
  const after = await read()
  expect(after.cached).toBe(false)
  expect(after.fingerprint).not.toBe(before.fingerprint)
  expect(after.findings).toEqual([])
  expect((await read()).cached).toBe(true)
})

it('compares discovery warnings before reusing final analyzer warnings', async () => {
  const root = fixture()
  writeFileSync(join(root, 'broken.py'), 'def broken(\n')
  const read = createReader(root, { only: ['code'] })
  const first = await read()
  expect(first.project.warnings).toHaveLength(1)
  expect(first.project.warnings[0]).toContain('broken.py')
  const hit = await read()
  expect(hit.cached).toBe(true)
  expect(hit.project.warnings).toEqual(first.project.warnings)

  mkdirSync(join(root, 'vendor-copy', '.git'), { recursive: true })
  const changed = await read()
  expect(changed.project.files).toEqual(first.project.files)
  expect(changed.fingerprint).not.toBe(first.fingerprint)
  expect(changed.cached).toBe(false)
  expect(changed.project.warnings).toEqual([
    expect.stringContaining('nested repository'),
    ...first.project.warnings,
  ])
  const refreshed = await read()
  expect(refreshed.cached).toBe(true)
  expect(refreshed.fingerprint).toBe(changed.fingerprint)
  expect(refreshed.project.warnings).toEqual(changed.project.warnings)
})

it('keys the single latest result on the scope and honors cancellation on a hit', async () => {
  const root = fixture()
  const scope: ScanOptions = { only: ['asset'], exclude: [] }
  const read = createReader(root, scope)
  const first = await read()
  scope.exclude!.push('not-present.txt')
  const next = await read()
  expect(next.fingerprint).toBe(first.fingerprint)
  expect(next.cached).toBe(false)
  scope.only = ['dep']
  const dependencies = await read()
  expect(dependencies.cached).toBe(false)
  expect(dependencies.findings).toEqual([])
  scope.only = ['asset']
  expect((await read()).cached).toBe(false)
  await expect(read(AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled')
  expect((await read()).cached).toBe(true)
  expect((await createReader(root, scope)()).cached).toBe(false)
})
