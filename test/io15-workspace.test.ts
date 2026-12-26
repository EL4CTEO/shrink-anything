import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { discover } from '../src/discover.js'
import { guardInputs, inCopy } from '../src/verify/workspace.js'

// Inject delays and errors around individual copies. The filesystem, guard
// checks and teardown all run against real disposable directories.
const io = vi.hoisted(() => ({
  before: vi.fn<(dest: string) => Promise<void>>(),
  after: vi.fn<(dest: string) => void>(),
}))
vi.mock(import('node:fs/promises'), async (original) => {
  const fs = await original()
  return {
    ...fs,
    async copyFile(src, dest, mode) {
      await io.before(String(dest))
      await fs.copyFile(src, dest, mode)
      io.after(String(dest))
    },
  }
})
afterEach(() => {
  io.before.mockReset()
  io.after.mockReset()
})

async function fixture(names: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'shrink-io-'))
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }))
  for (const name of names) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), name)
  }
  return discover(root)
}

test('one bounded pool serves many sparse package directories', async () => {
  const files = Array.from({ length: 64 }, (_, i) => 'node_modules/pkg-' + i + '/index.js')
  const project = await fixture(files)
  let active = 0
  let peak = 0
  const overlap = Promise.withResolvers<void>()
  // Hold the first file until a different package starts. Release the wait
  // even on regression so a serial copier fails the assertion cleanly.
  const timeout = setTimeout(overlap.resolve, 5_000)
  onTestFinished(() => clearTimeout(timeout))
  io.before.mockImplementation(async () => {
    peak = Math.max(peak, ++active)
    if (active > 1) overlap.resolve()
    await overlap.promise
  })
  io.after.mockImplementation(() => {
    active--
  })
  await inCopy(project, undefined, async (cwd) => {
    for (const file of files) expect(readFileSync(join(cwd, file), 'utf8')).toBe(file)
  })
  expect(active).toBe(0)
  expect(peak).toBeGreaterThan(1)
  expect(peak).toBeLessThanOrEqual(32)
})

test('an access error stops scheduling and drains sibling writes before teardown', async () => {
  const project = await fixture(Array.from({ length: 64 }, (_, i) => i + '.js'))
  const failure = Object.assign(new Error('locked file'), { code: 'EACCES' })
  io.before.mockRejectedValueOnce(failure).mockImplementation(async () => {
    await delay(20)
  })
  const run = vi.fn(async () => {})
  await expect(inCopy(project, undefined, run)).rejects.toBe(failure)
  expect(run).not.toHaveBeenCalled()
  expect(io.before.mock.calls.length).toBeLessThanOrEqual(32)
  expect(io.after.mock.calls.length).toBeGreaterThan(0)
  expect(io.after.mock.calls.length).toBe(io.before.mock.calls.length - 1)
  expect(existsSync(dirname(io.before.mock.calls[0][0]))).toBe(false)
})

test('aborting the final write prevents command execution and removes the workspace', async () => {
  const project = await fixture(['one.js'])
  const controller = new AbortController()
  const reason = new Error('cancel during copy')
  io.after.mockImplementation(() => controller.abort(reason))
  const run = vi.fn(async () => {})
  await expect(inCopy(project, controller.signal, run)).rejects.toBe(reason)
  expect(run).not.toHaveBeenCalled()
  expect(existsSync(dirname(io.after.mock.calls[0][0]))).toBe(false)
})

test('a nested build starts clean and guards adjacent inputs even with installed packages', async () => {
  const output = 'app/dist'
  const excluded = ['app/dist/stale.js', 'node_modules/.vite/old', 'app/.git/HEAD', 'app/.env']
  const dependency = 'node_modules/pkg/dist/index.js'
  const source = 'app/src/index.ts'
  const project = await fixture([...excluded, source, dependency])
  await inCopy(
    project,
    undefined,
    async (cwd) => {
      for (const name of excluded) expect(existsSync(join(cwd, name))).toBe(false)
      expect(readFileSync(join(cwd, dependency), 'utf8')).toBe(dependency)
      const mutation = await guardInputs(cwd, project, [], undefined, output)
      mkdirSync(join(cwd, output))
      writeFileSync(join(cwd, output, 'built.js'), 'artifact')
      expect(await mutation()).toBeUndefined()
      writeFileSync(join(cwd, source), 'changed')
      expect(await mutation()).toBe(source)
    },
    output,
  )
})
