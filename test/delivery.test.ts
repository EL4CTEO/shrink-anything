import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { check, deliver, scan, type Analysis } from '../src/engine.js'
import { patch } from '../src/display.js'
import { undo } from '../src/transaction/index.js'
import { interactive } from '../src/ui/index.js'
import { Terminal } from '../src/ui/keys.js'

const options = {
  argv: [
    process.execPath,
    '-e',
    "require('node:assert').ok(require('node:fs').existsSync('index.html')); console.log('Tests: 1 passed')",
  ],
  timeoutMs: 30_000,
  maxRuns: 1,
}

function project() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'shrink-delivery-'))
  onTestFinished(() => temp.remove())
  const root = temp.path
  const path = (file: string) => join(root, file)
  const put = (file: string, value: string) => writeFileSync(path(file), value)
  put('index.html', '<p>Home</p>\n')
  put('first.svg', '<svg id="A"/>\r\n')
  put('other.svg', '<svg id="B"/>\r\n')
  const refresh = () => scan(root, { only: ['asset'], exclude: ['index.html'] })
  const intact = () => {
    expect(readFileSync(path('first.svg'), 'utf8')).toBe('<svg id="A"/>\r\n')
    expect(readFileSync(path('other.svg'), 'utf8')).toBe('<svg id="B"/>\r\n')
  }
  return { root, path, put, refresh, intact }
}

async function verifyFirst(analysis: Analysis) {
  const first = analysis.findings.find((f) => f.path === 'first.svg')!
  const checked = await check(analysis, [first.id], options)
  expect(checked.verification.accepted).toEqual([first.id])
  expect(patch(analysis, checked.accepted)).not.toContain('other.svg')
  return checked
}

test('a verification belongs to one checkout, even with identical paths and bytes', async () => {
  const left = project()
  const right = project()
  const original = await left.refresh()
  const twin = await right.refresh()
  expect(twin.fingerprint).toBe(original.fingerprint)
  const checked = await verifyFirst(original)
  await expect(deliver(twin, checked)).rejects.toThrow(/changed|verified|receipt/i)
  left.intact()
  right.intact()
  expect(existsSync(right.path('.shrink'))).toBe(false)
}, 90_000)

test('refreshing a scan cannot transfer an earlier verification to changed inputs', async () => {
  const app = project()
  const original = await app.refresh()
  const checked = await verifyFirst(original)
  // A new reference in a protected consumer can invalidate an otherwise identical deletion.
  app.put('index.html', '<img src="first.svg">\n')
  const refreshed = await app.refresh()
  expect(refreshed.fingerprint).not.toBe(original.fingerprint)
  expect(refreshed.findings.some((f) => f.path === 'first.svg')).toBe(false)
  await expect(deliver(refreshed, checked)).rejects.toThrow(/changed|verified|receipt/i)
  app.intact()
  expect(existsSync(app.path('.shrink'))).toBe(false)
}, 90_000)

test('a verified ID cannot be retargeted to a different file of the same size', async () => {
  const app = project()
  const analysis = await app.refresh()
  const checked = await verifyFirst(analysis)
  checked.accepted[0].edits = [{ path: 'other.svg', delete: true }]
  await expect(deliver(analysis, checked)).rejects.toThrow(/changed|verified|receipt/i)
  app.intact()
}, 90_000)

test('cancelling while delivery rechecks the project leaves no edit or journal', async () => {
  const app = project()
  const analysis = await app.refresh()
  const checked = await verifyFirst(analysis)
  const controller = new AbortController()
  const applying = deliver(
    { ...analysis, options: { ...analysis.options, signal: controller.signal } },
    checked,
  )
  controller.abort()
  await expect(applying).rejects.toMatchObject({ name: 'AbortError' })
  app.intact()
  expect(existsSync(app.path('.shrink'))).toBe(false)
}, 90_000)

test('changing a selection during an asynchronous check or delivery cannot redirect the edit', async () => {
  const app = project()
  const analysis = await app.refresh()
  const selected = analysis.findings.find((f) => f.path === 'first.svg')!
  const original = patch(analysis, [selected])
  const checking = check(analysis, [selected.id], options)
  // A frontend may still own the array it passed to the operation.
  selected.edits = [{ path: 'other.svg', delete: true }]
  const checked = await checking
  expect(patch(analysis, checked.accepted)).toEqual(original)
  const applying = deliver(analysis, checked)
  checked.accepted[0].edits = [{ path: 'other.svg', delete: true }]
  const session = await applying
  expect(session.paths).toEqual(['first.svg'])
  expect(existsSync(app.path('first.svg'))).toBe(false)
  expect(readFileSync(app.path('other.svg'), 'utf8')).toBe('<svg id="B"/>\r\n')
}, 90_000)

test('undo restores the inputs, but does not reactivate the consumed verification', async () => {
  const app = project()
  const analysis = await app.refresh()
  const checked = await verifyFirst(analysis)
  await expect(deliver(analysis, structuredClone(checked))).rejects.toThrow(/changed|verified|receipt/i)
  const session = await deliver(analysis, checked)
  expect(session.paths).toEqual(['first.svg'])
  expect(existsSync(app.path('first.svg'))).toBe(false)
  await undo(app.root, session.id)
  app.intact()
  await expect(deliver(analysis, checked)).rejects.toThrow(/changed|verified|receipt/i)
  const repeated = await verifyFirst(analysis)
  expect(repeated.receipt).not.toBe(checked.receipt)
  app.intact()
}, 120_000)

test('the console asks to apply only the passing subset and writes exactly that diff', async () => {
  const app = project()
  // Replace only terminal I/O. Use actual scanning, child checks, bisection and delivery.
  onTestFinished(() => {
    vi.restoreAllMocks()
  })
  const term = Terminal.prototype
  for (const method of ['open', 'close', 'draw'] as const) {
    vi.spyOn(term, method).mockImplementation(() => {})
  }
  const keys = ['1', 'a', 'v', 'q', 'q']
  vi.spyOn(term, 'key').mockImplementation(async () => {
    const name = keys.shift()
    if (!name) throw new Error('Unexpected console prompt')
    return { name, str: name }
  })
  const confirmations: string[] = []
  vi.spyOn(term, 'page').mockImplementation(async (_title, body, confirm) => {
    if (confirm) confirmations.push(body)
    return !!confirm
  })
  await interactive(app.root, {
    only: ['asset'],
    maxRuns: 3,
    timeoutMs: 30_000,
    argv: [
      process.execPath,
      '-e',
      "require('node:assert').ok(require('node:fs').existsSync('first.svg')); console.log('Tests: 1 passed')",
    ],
  })
  expect(confirmations).toHaveLength(2)
  expect(confirmations[0]).toContain('--- a/first.svg')
  expect(confirmations[0]).toContain('--- a/other.svg')
  expect(confirmations[1]).not.toContain('--- a/first.svg')
  expect(confirmations[1]).toContain('--- a/other.svg')
  expect(readFileSync(app.path('first.svg'), 'utf8')).toBe('<svg id="A"/>\r\n')
  expect(existsSync(app.path('other.svg'))).toBe(false)
  expect((await undo(app.root)).paths).toEqual(['other.svg'])
  app.intact()
}, 120_000)
