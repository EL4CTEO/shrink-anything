import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { normalize, select } from '../src/edits.js'
import { check, scan, VERSION, type ScanOptions } from '../src/engine.js'
import { fromPlan, savePatch, savePlan } from '../src/handoff.js'
import type { Edit } from '../src/model.js'

const scope: ScanOptions = { only: ['asset'], exclude: ['private/**', 'service-token/**'] }
const originals = {
  'assets/a.svg': '<svg id="confidential"/>\r\n',
  'assets/b.svg': '<svg id="other"/>',
  'tests/protected.html': '<p>Consumer</p>\n',
}

function fixture(inputs: Record<string, string | Buffer> = originals) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'shrink handoff ')))
  onTestFinished(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }))
  const root = join(base, 'private checkout')
  const put = (name: string, value: string | Buffer) => {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, value)
    if (process.platform !== 'win32') chmodSync(path, 0o644)
  }
  for (const [name, value] of Object.entries(inputs)) put(name, value)
  return { root, base, put, plan: join(base, 'review.json'), patch: join(base, 'review.patch') }
}

// Use real discovery with controlled edit ranges independent of the current
// language analyzers. One finding may touch several files.
async function edited(root: string, edits: Edit[]) {
  const a = await scan(root, scope)
  a.findings = normalize(a.project, [
    {
      path: edits[0].path,
      line: 1,
      title: 'Private text',
      kind: 'code',
      rule: 'test.remove',
      evidence: [],
      risk: 'safe',
      edits,
    },
  ])
  return a
}

describe('saved selection', () => {
  it('replays a subset on a fresh checkout without leaking paths, filters, source or executable data', async () => {
    const { root, plan } = fixture()
    const other = fixture()
    const a = await scan(root, scope)
    const choices = select(a.findings)
    expect(choices).toHaveLength(2)
    const item = choices[1]
    await savePlan(plan, a, [item])
    const raw = readFileSync(plan, 'utf8')
    expect(JSON.parse(raw)).toEqual({
      version: VERSION,
      ids: [item.id],
      fingerprint: a.fingerprint,
      scope: expect.stringMatching(/^[a-f0-9]{64}$/),
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(raw).not.toMatch(/checkout|private|service-token|svg|confidential|other|asset|argv|receipt/)
    const copy = await scan(other.root, scope)
    const ids = await fromPlan(plan, copy)
    expect(ids).toEqual([item.id])
    await savePlan(other.plan, copy, select(copy.findings, ids))
    expect(readFileSync(other.plan, 'utf8')).toBe(raw)
    expect(existsSync(join(root, '.shrink'))).toBe(false)
  })

  it('requires the same ordered scope, protected files and a fresh uncached scan', async () => {
    const { root, plan, put } = fixture()
    const a = await scan(root, scope)
    await savePlan(plan, a, select(a.findings))
    const changed: ScanOptions[] = [
      { only: ['asset'] },
      { ...scope, only: undefined },
      { ...scope, exclude: scope.exclude!.toReversed() },
    ]
    for (const options of changed) await expect(fromPlan(plan, { ...a, options })).rejects.toThrow(/scope/)
    await expect(fromPlan(plan, { ...a, cached: true })).rejects.toThrow(/fresh/)
    await expect(fromPlan(plan, { ...a, options: { ...scope, cache: true } })).rejects.toThrow(/fresh/)
    put('tests/protected.html', '<p>changed</p>')
    await expect(fromPlan(plan, await scan(root, scope))).rejects.toThrow(/changed/)
    await expect(fromPlan(plan, a)).rejects.toThrow(/changed/)
  })

  it('rejects malformed, duplicate, oversized and altered plans before returning any IDs', async () => {
    const { root, plan } = fixture()
    const a = await scan(root, scope)
    await savePlan(plan, a, select(a.findings))
    const raw = readFileSync(plan, 'utf8')
    const data = JSON.parse(raw)
    const [first, second] = data.ids
    const invalid = [
      '',
      'null',
      '[]',
      '{}',
      'true',
      raw + '{}',
      raw.slice(0, -3),
      Buffer.from([255]),
      Buffer.alloc(256 * 1024 + 1, 32),
      raw.replace('{', '{"ids":[],'),
      raw.replace('{', '{"\\u0069ds":[],'),
      raw.replace('{', '{"digest":"wrong",'),
      ...[
        { version: '0.0.0' },
        { argv: ['node'] },
        { receipt: 'verified' },
        { edits: [] },
        { scope: [data.scope] },
        { fingerprint: '0'.repeat(64) },
        { digest: 'f'.repeat(64) },
        { ids: null },
        { ids: first },
        { ids: [] },
        { ids: [first, first] },
        { ids: ['abc'] },
        { ids: [123456789012] },
        { ids: [[first]] },
        { ids: ['0'.repeat(12)] },
        { ids: [second, first] },
        { ids: [first] },
        { ids: Array.from({ length: 10_001 }, (_, i) => i.toString(16).padStart(12, '0')) },
      ].map((change) => JSON.stringify({ ...data, ...change })),
    ]
    for (const [index, bytes] of invalid.entries()) {
      writeFileSync(plan, bytes)
      await expect(fromPlan(plan, a), 'case ' + index).rejects.toThrow()
    }
  })

  it('binds concrete edits even when both the short ID and resulting bytes are unchanged', async () => {
    const path = 'repeat.txt'
    const { root, plan, patch } = fixture({ [path]: 'aaaa' })
    const edit = { path, start: 0, end: 1, replacement: '' }
    const a = await edited(root, [edit])
    const other = { ...a.findings[0], edits: [{ ...edit, start: 1, end: 2 }] }
    await savePlan(plan, a, a.findings)
    await expect(savePatch(patch, a, [other])).rejects.toThrow(/selection/)
    await expect(fromPlan(plan, { ...a, findings: [other] })).rejects.toThrow(/digest/)
    await expect(fromPlan(plan, { ...a, findings: [] })).rejects.toThrow(/stale/)
    a.findings[0].risk = 'review'
    await expect(fromPlan(plan, a)).rejects.toThrow(/Review only/)
    expect(existsSync(patch)).toBe(false)
  })

  it('rejects empty or repeated selections, unsafe destinations and overwrites', async () => {
    const { root, plan, patch } = fixture()
    const a = await scan(root, scope)
    const items = select(a.findings)
    for (const save of [savePlan, savePatch]) {
      await expect(save(patch, a, [])).rejects.toThrow(/unique/)
      await expect(save(patch, a, [...items, items[0]])).rejects.toThrow(/unique/)
      await expect(save(join(root, 'export'), a, items)).rejects.toThrow(/outside/)
      await expect(save(patch + ':stream', a, items)).rejects.toThrow(/unsafe/i)
      expect(existsSync(patch)).toBe(false)
    }
    await savePlan(plan, a, items)
    const before = readFileSync(plan)
    await expect(savePatch(plan, a, items)).rejects.toThrow(/EEXIST/)
    await expect(savePlan(plan, a, items)).rejects.toThrow(/EEXIST/)
    expect(readFileSync(plan)).toEqual(before)
    await expect(fromPlan(root, a)).rejects.toThrow(/regular/)
    if (process.platform !== 'win32') expect(statSync(plan).mode & 0o777).toBe(0o600)
  })

  it('refuses linked parent directories for both input and output', async ({ skip }) => {
    const { root, base } = fixture()
    const alias = join(base, 'alias')
    const target = join(base, 'target')
    mkdirSync(target)
    try {
      symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires junction support')
      throw error
    }
    const a = await scan(root, scope)
    const items = select(a.findings)
    for (const save of [savePlan, savePatch]) {
      await expect(save(alias, a, items)).rejects.toThrow(/link/)
      await expect(save(join(alias, 'review.patch'), a, items)).rejects.toThrow(/link/)
      expect(existsSync(join(target, 'review.patch'))).toBe(false)
    }
    await savePlan(join(target, 'review.json'), a, items)
    await expect(fromPlan(join(alias, 'review.json'), a)).rejects.toThrow(/link/)
    if (process.platform !== 'win32') {
      const link = join(base, 'linked-plan')
      symlinkSync(join(target, 'review.json'), link)
      await expect(fromPlan(link, a)).rejects.toThrow(/link/)
      const dangling = join(base, 'dangling')
      symlinkSync(join(target, 'new.patch'), dangling)
      await expect(savePatch(dangling, a, items)).rejects.toThrow(/link/)
      expect(existsSync(join(target, 'new.patch'))).toBe(false)
    }
  })

  it('refuses hard-linked plan files', async ({ skip }) => {
    const { root, plan, patch } = fixture()
    const a = await scan(root, scope)
    await savePlan(plan, a, select(a.findings))
    try {
      linkSync(plan, patch)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires hardlink support')
      throw error
    }
    await expect(fromPlan(patch, a)).rejects.toThrow(/link/)
    await expect(fromPlan(plan, a)).rejects.toThrow(/link/)
  })
})

// Never inherit pointers to the caller's repository, index, config or hooks.
function git(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: join(dirname(root), 'no-git-config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1',
    },
  })
  expect(result.status, String(result.error ?? result.stderr)).toBe(0)
}

describe('Git patch export', () => {
  it('round-trips edits and text deletions byte for byte in a separate disposable Git checkout', async () => {
    const path = 'sub folder/雪 flower.txt'
    const tail = 'no newline.txt'
    const removed = 'old folder/large file.txt'
    const empty = 'kept empty.txt'
    const lines = Array.from({ length: 20 }, (_, n) => 'line ' + n + '\r\n').join('')
    const input = {
      [path]: '\uFEFF🌟 unused text\r\n' + lines + 'end unused',
      [tail]: 'top\nlast OLD',
      [removed]: '\uFEFF' + 'x'.repeat(20_000) + '\r\n雪',
      [empty]: 'remove entire line\n',
    }
    const { root, patch } = fixture(input)
    const copy = fixture(input)
    if (process.platform !== 'win32') {
      chmodSync(join(root, removed), 0o755)
      chmodSync(join(copy.root, removed), 0o755)
    }
    const a = await edited(root, [
      { path, start: 4, end: 15, replacement: 'kept' },
      { path, start: input[path].length - 7, end: input[path].length, replacement: '' },
      { path: tail, start: 8, end: 12, replacement: '' },
      { path: removed, delete: true },
      { path: empty, start: 0, end: input[empty].length, replacement: '' },
    ])
    await savePatch(patch, a, structuredClone(a.findings))
    const text = readFileSync(patch, 'utf8')
    expect(text).toContain('deleted file mode ' + (process.platform === 'win32' ? '100644' : '100755'))
    expect(text).toContain('+++ /dev/null')
    expect(text).toContain('\\ No newline at end of file')
    expect(text).not.toContain(root)
    git(copy.root, 'init', '--quiet', '--template=')
    git(copy.root, 'add', '--', '.')
    git(copy.root, 'apply', '--check', patch)
    git(copy.root, 'apply', '--index', patch)
    expect(readFileSync(join(copy.root, path))).toEqual(Buffer.from('\uFEFF🌟 kept\r\n' + lines + 'end'))
    expect(readFileSync(join(copy.root, tail), 'utf8')).toBe('top\nlast')
    expect(readFileSync(join(copy.root, empty)).length).toBe(0)
    expect(existsSync(join(copy.root, removed))).toBe(false)
    git(copy.root, 'apply', '--reverse', '--check', patch)
    git(copy.root, 'apply', '--reverse', '--index', patch)
    for (const [name, value] of Object.entries(input)) {
      expect(readFileSync(join(root, name))).toEqual(Buffer.from(value))
      expect(readFileSync(join(copy.root, name))).toEqual(Buffer.from(value))
    }
    if (process.platform !== 'win32') expect(statSync(join(copy.root, removed)).mode & 0o111).toBe(0o111)
  })

  it('exports exactly the passing subset after rechecking a saved selection', async () => {
    const { root, plan, patch } = fixture()
    const a = await scan(root, scope)
    await savePlan(plan, a, select(a.findings))
    const fresh = await scan(root, scope)
    const checked = await check(fresh, await fromPlan(plan, fresh), {
      argv: [process.execPath, '-e', "if(!require('node:fs').existsSync('assets/b.svg'))process.exit(1)"],
      maxRuns: 8,
      timeoutMs: 10_000,
    })
    expect(checked.verification.rejected).toHaveLength(1)
    await savePatch(patch, fresh, checked.accepted)
    const text = readFileSync(patch, 'utf8')
    expect(text).toContain('assets/a.svg')
    expect(text).not.toContain('assets/b.svg')
    expect(existsSync(join(root, 'assets/a.svg'))).toBe(true)
  })

  it('never emits partial patches for binary, ambiguous, stale or unrepresentable files', async () => {
    const { root, patch, put } = fixture({ 'a.txt': 'a', 'b.txt': Buffer.from([0, 255]) })
    const edits = [
      { path: 'a.txt', delete: true },
      { path: 'b.txt', delete: true },
    ] as const
    const a = await edited(root, [...edits])
    await expect(savePatch(patch, a, a.findings)).rejects.toThrow(/binary/)
    put('b.txt', '')
    await expect(savePatch(patch, a, a.findings)).rejects.toThrow(/changed/)
    const b = await edited(root, [...edits])
    await expect(savePatch(patch, b, b.findings)).rejects.toThrow(/hunks/)
    if (process.platform !== 'win32') {
      chmodSync(join(root, 'a.txt'), 0o600)
      await expect(savePatch(patch, b, b.findings)).rejects.toThrow(/permissions/)
    }
    expect(existsSync(patch)).toBe(false)
  })
})
