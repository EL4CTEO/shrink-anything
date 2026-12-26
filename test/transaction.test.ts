import { randomUUID, createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Change } from '../src/model.js'
import { applyEphemeral, commit, history, recover, undo } from '../src/transaction/index.js'
import { canonicalRoot, prepare, transact } from '../src/transaction/files.js'

// Simulate a scanner holding only the specified journal file open. All other
// operations still use real files in the disposable fixture.
const { beforeUnlink } = vi.hoisted(() => ({ beforeUnlink: vi.fn<(file: string) => void>() }))
vi.mock(import('node:fs'), async (original) => {
  const fs = await original()
  return {
    ...fs,
    unlinkSync(path) {
      beforeUnlink(String(path))
      fs.unlinkSync(path)
    },
  }
})

function holdFile(matches: (path: string) => boolean, failures = Infinity) {
  let attempts = 0
  beforeUnlink.mockImplementation((path) => {
    if (matches(path) && ++attempts <= failures) {
      throw Object.assign(new Error('simulated open handle'), { code: 'EBUSY' })
    }
  })
  return () => attempts
}

let sandbox: string
let root: string
let journal: string
const file = (path: string) => join(root, path)
const bytes = (path: string) => readFileSync(file(path))
const put = (path: string, value: string | Buffer) => writeFileSync(file(path), value)
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

function change(path: string, after: string | Buffer | null): Change {
  return { path, hash: sha(bytes(path)), after: after === null ? null : Buffer.from(after) }
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'shrink-transaction-'))
  root = join(sandbox, 'project')
  journal = join(root, '.shrink', 'v1')
  mkdirSync(root)
  put('a', 'original')
  put('b', 'second')
})

afterEach(() => {
  beforeUnlink.mockReset()
  vi.restoreAllMocks()
  rmSync(sandbox, { force: true, recursive: true })
})

test('a failed lock release reports the actual applied session', async () => {
  const attempts = holdFile((path) => basename(dirname(path)) === 'lock')
  const result = await commit(root, [change('a', 'one')], 'one').catch((error) => error as Error)
  const [session] = await history(root)
  expect(result).toBeInstanceOf(Error)
  expect(String(result)).toContain(`Session ${session.id} already applied`)
  expect(String(result)).toMatch(/inspect status/i)
  expect(bytes('a').toString()).toBe('one')
  expect(attempts()).toBe(3)
})

test.each(['undo', 'recover'])(
  'a cleanup error after %s identifies the restored session',
  async (operation) => {
    const prior = await commit(root, [change('a', 'prior')], 'prior')
    const { id } = await commit(root, [change('a', 'latest')], 'latest')
    if (operation === 'recover') {
      renameSync(join(journal, `${id}.applied.json`), join(journal, `${id}.applying.json`))
    }
    const attempts = holdFile((path) => path.endsWith(join(id, '0.bin')))
    const action = operation === 'undo' ? undo(root) : recover(root)
    await expect(action).rejects.toThrow(new RegExp(`Session ${id} already restored.*Inspect status`, 'i'))
    expect(attempts()).toBe(3)
    expect(bytes('a').toString()).toBe('prior')
    expect(await history(root)).toEqual([prior])
    expect(existsSync(join(journal, 'lock'))).toBe(false)
  },
)

test('brief contention on a retired backup is retried without replaying the undo', async () => {
  const session = await commit(root, [change('a', 'trim')], 'trim')
  const attempts = holdFile((path) => path.endsWith(join(session.id, '0.bin')), 1)
  expect(await undo(root)).toEqual(session)
  expect(attempts()).toBe(2)
  expect(bytes('a').toString()).toBe('original')
  expect(readdirSync(journal)).toEqual(['.gitignore'])
})

test('failure before marker retirement rolls back instead of reporting a completed undo', async () => {
  const session = await commit(root, [change('a', 'trim')], 'trim')
  const attempts = holdFile((path) => path.endsWith('.undoing.json'))
  await expect(undo(root)).rejects.toThrow(/^simulated open handle$/)
  expect(attempts()).toBe(1)
  expect(bytes('a').toString()).toBe('trim')
  expect(await history(root)).toEqual([session])
})

test('inspection does not create metadata and ephemeral changes leave no journal', async () => {
  expect(await history(root)).toEqual([])
  await expect(undo(root)).rejects.toThrow(/no session/i)
  expect(await recover(root)).toMatch(/no pending/i)
  await applyEphemeral(root, [change('a', ''), change('b', null)])
  expect(bytes('a')).toEqual(Buffer.alloc(0))
  expect(readdirSync(root)).toEqual(['a'])
})

test('restores BOM, line endings, binary files, empty files and permissions byte for byte', async () => {
  const script = 'src/файл.sh'
  mkdirSync(file('src'))
  put(script, '\ufeff#!/bin/sh\r\nexit 0')
  put('a', Buffer.from([255, 0, 0, 127, 254, 192, 194, 13, 10]))
  put('b', '')
  if (process.platform !== 'win32') {
    chmodSync(file(script), 0o751)
    chmodSync(file('a'), 0o640)
  }
  const paths = [script, 'a', 'b']
  const snapshot = () => paths.map((path) => [bytes(path), statSync(file(path)).mode])
  const originals = snapshot()
  const session = await commit(
    root,
    [change(script, '#!/bin/sh\n'), change('a', null), change('b', null)],
    'trim',
  )
  expect(session.paths).toEqual(paths)
  expect(bytes(script).toString()).toBe('#!/bin/sh\n')
  expect(statSync(file(script)).mode).toEqual(originals[0][1])
  expect(existsSync(file('a'))).toBe(false)
  expect(await history(root)).toEqual([session])
  expect(await undo(root)).toEqual(session)
  expect(snapshot()).toEqual(originals)
  expect(await history(root)).toEqual([])
  expect(readdirSync(journal)).toEqual(['.gitignore'])
})

test('undo is strictly LIFO, including when clocks go backwards', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(2000)
  const first = await commit(root, [change('a', 'shorter')], 'one')
  clock.mockReturnValue(1000)
  const second = await commit(root, [change('a', null)], 'two')
  expect(await history(root)).toEqual([second, first])
  await expect(undo(root, first.id)).rejects.toThrow(/undo conflict/i)
  expect(existsSync(file('a'))).toBe(false)
  expect(await history(root)).toEqual([second, first])
  expect(await undo(root, second.id)).toEqual(second)
  expect(bytes('a').toString()).toBe('shorter')
  expect(await undo(root)).toEqual(first)
  expect(bytes('a').toString()).toBe('original')
})

test('stale hashes abort both kinds of batch before the first publication', async () => {
  const edits = [change('a', null), change('b', 'new')]
  put('b', 'edited during analysis')
  await expect(applyEphemeral(root, edits)).rejects.toThrow(/stale/i)
  await expect(commit(root, edits, 'stale')).rejects.toThrow(/stale/i)
  expect(bytes('a').toString()).toBe('original')
  expect(bytes('b').toString()).toBe('edited during analysis')
  expect(await history(root)).toEqual([])
  expect(existsSync(file('.shrink'))).toBe(false)
})

test('portable path validation rejects aliases, traversal, reserved names and duplicate writes', async () => {
  const good = change('a', null)
  for (const path of [
    '',
    '.',
    '/a',
    '../a',
    '..\\a',
    'd/../a',
    'd//a',
    './a',
    'd\\a',
    'a.',
    'a ',
    'C:a',
    'C:/a',
    'a:stream',
    'a\0',
    'CON.txt',
    'CONOUT$',
    'COM1 .txt',
    '.Git/config',
    '.SHRINK/v1/a',
    'node_modules/foo/a',
    file('a'),
  ]) {
    await expect(applyEphemeral(root, [{ ...good, path }])).rejects.toThrow(/unsafe/i)
  }
  await expect(applyEphemeral(root, [good, { ...good, path: 'A' }])).rejects.toThrow(/duplicate/i)
  expect(bytes('a').toString()).toBe('original')
})

test('directory junctions cannot redirect source edits or the journal outside the root', async ({ skip }) => {
  const outside = join(sandbox, 'elsewhere')
  mkdirSync(outside)
  writeFileSync(join(outside, 'b'), 'second')
  try {
    symlinkSync(outside, file('linked'), 'junction')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires junction support')
    throw error
  }
  await expect(commit(root, [change('linked/b', 'new')], 'unsafe')).rejects.toThrow(/unsafe/i)
  expect(readFileSync(join(outside, 'b'), 'utf8')).toBe('second')
  const other = join(sandbox, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'b'), 'second')
  symlinkSync(outside, join(other, '.shrink'), 'junction')
  await expect(commit(other, [change('b', null)], 'unsafe')).rejects.toThrow(/unsafe/i)
  expect(readdirSync(outside)).toEqual(['b'])
})

test('hard-linked files and symbolic links are never edit targets', async ({ skip }) => {
  try {
    linkSync(file('a'), join(sandbox, 'alias'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires hardlink support')
    throw error
  }
  await expect(commit(root, [change('a', null)], 'unsafe')).rejects.toThrow(/link/i)
  if (process.platform !== 'win32') {
    symlinkSync(file('b'), file('link'))
    await expect(applyEphemeral(root, [change('link', 'bad')])).rejects.toThrow(/link/i)
  }
  expect(bytes('a').toString()).toBe('original')
})

test('a recreated deletion blocks the entire undo until the conflict is resolved', async () => {
  const session = await commit(root, [change('a', 'edited'), change('b', null)], 'trim')
  put('b', 'new work')
  await expect(undo(root)).rejects.toThrow(/conflict/i)
  expect(bytes('a').toString()).toBe('edited')
  expect(bytes('b').toString()).toBe('new work')
  expect(await history(root)).toEqual([session])
  rmSync(file('b'))
  await undo(root)
  expect(bytes('b').toString()).toBe('second')
})

test.skipIf(process.platform === 'win32')('undo detects chmod independently of bytes', async () => {
  chmodSync(file('b'), 0o644)
  await commit(root, [change('a', null), change('b', 'edited')], 'trim')
  chmodSync(file('b'), 0o755)
  await expect(undo(root)).rejects.toThrow(/conflict/i)
  expect(existsSync(file('a'))).toBe(false)
})

test('corrupt backup bytes cannot be restored, even if a different file matches', async () => {
  const { id } = await commit(root, [change('a', null), change('b', 'edited')], 'trim')
  writeFileSync(join(journal, id, '1.bin'), 'tampered')
  await expect(undo(root)).rejects.toThrow(/corrupt/i)
  expect(existsSync(file('a'))).toBe(false)
  expect(bytes('b').toString()).toBe('edited')
})

test('even a journal with a recomputed checksum cannot escape the root', async () => {
  const { id } = await commit(root, [change('a', null)], 'trim')
  const path = join(journal, `${id}.applied.json`)
  const data = JSON.parse(readFileSync(path, 'utf8')).data
  data.files[0].path = '../outside'
  writeFileSync(path, JSON.stringify({ data, checksum: sha(JSON.stringify(data)) }))
  await expect(undo(root)).rejects.toThrow(/unsafe/i)
  expect(existsSync(join(sandbox, 'outside'))).toBe(false)
})

test('a tampered marker fails closed for undo and subsequent commits', async () => {
  const { id } = await commit(root, [change('a', 'trim')], 'trim')
  const path = join(journal, `${id}.applied.json`)
  const record = JSON.parse(readFileSync(path, 'utf8'))
  record.data.files[0].mode = 0
  writeFileSync(path, JSON.stringify(record))
  await expect(undo(root)).rejects.toThrow(/corrupt journal/i)
  await expect(commit(root, [change('b', null)], 'next')).rejects.toThrow(/corrupt journal/i)
  expect(bytes('a').toString()).toBe('trim')
  expect(bytes('b').toString()).toBe('second')
})

test('recovery removes a temporary second link only for the matching interrupted restore', async ({
  skip,
}) => {
  const { id } = await commit(root, [change('a', null)], 'trim')
  renameSync(join(journal, `${id}.applied.json`), join(journal, `${id}.undoing.json`))
  const tmp = `.shrink-${sha(id + '\0a').slice(0, 32)}.tmp`
  put(tmp, 'original')
  try {
    linkSync(file(tmp), file('a'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires hardlink support')
    throw error
  }
  expect(await recover(root)).toContain(id)
  expect(bytes('a').toString()).toBe('original')
  expect(existsSync(file(tmp))).toBe(false)
  expect(statSync(file('a')).nlink).toBe(1)
})

test.each(['applying', 'undoing'])(
  'recovers interrupted %s without clobbering later edits',
  async (state) => {
    const { id } = await commit(root, [change('a', 'trim'), change('b', null)], 'trim')
    renameSync(join(journal, `${id}.applied.json`), join(journal, `${id}.${state}.json`))
    put('a', 'new work')
    await expect(undo(root)).rejects.toThrow(/recover/i)
    await expect(commit(root, [change('a', 'test')], 'next')).rejects.toThrow(/recover/i)
    await expect(recover(root)).rejects.toThrow(/conflict/i)
    expect(bytes('a').toString()).toBe('new work')
    expect(existsSync(file('b'))).toBe(false)
    put('a', 'original') // An interrupted session can contain either side of a patch.
    expect(await recover(root)).toContain(id)
    expect(bytes('a').toString()).toBe('original')
    expect(bytes('b').toString()).toBe('second')
    expect(await history(root)).toEqual([])
    expect(await recover(root)).toMatch(/no pending/i)
  },
)

test.each(['staging', 'commit', 'undo'])(
  'recovers a process that exits during %s',
  async (operation) => {
    const edits = [change('a', 'edited'), change('b', null)]
    if (operation === 'undo') await commit(root, edits, 'trim')
    // Node's native TS loader needs .ts extensions. Keep the loader hook and fault
    // injection entirely in the disposable process, using the actual production code.
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import fs from 'node:fs'
    import { registerHooks, syncBuiltinESMExports } from 'node:module'
    import { join } from 'node:path'
    const [url, root, action, hashA, hashB] = process.argv.slice(1)
    const source = new URL('../', url).href
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(source) && specifier.startsWith('.')) {
        specifier = specifier.replace(/\\.js$/, '.ts')
      }
      return next(specifier, context)
    } })
    const rename = fs.renameSync
    fs.renameSync = (src, dest) => {
      if (action === 'staging' && dest === join(fs.realpathSync.native(root), 'a')) process.exit(51)
      rename(src, dest)
      if (dest === join(fs.realpathSync.native(root), 'a')) process.exit(51)
    }
    syncBuiltinESMExports()
    const api = await import(url)
    if (action !== 'undo') await api.commit(root, [
      { path: 'a', after: Buffer.from('edited'), hash: hashA },
      { path: 'b', after: null, hash: hashB }
    ], 'trim')
    else await api.undo(root)
  `,
        new URL('../src/transaction/index.ts', import.meta.url).href,
        root,
        operation,
        edits[0].hash,
        edits[1].hash,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    )
    expect(child.status, child.stderr).toBe(51)
    expect(bytes('a').toString()).toBe(operation === 'commit' ? 'edited' : 'original')
    expect(existsSync(file('b'))).toBe(operation !== 'undo')
    expect(readdirSync(root).some((name) => name.endsWith('.tmp'))).toBe(operation === 'staging')
    expect(await recover(root)).toMatch(/recovered/i)
    expect(bytes('a').toString()).toBe('original')
    expect(bytes('b').toString()).toBe('second')
    expect(await history(root)).toEqual([])
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([])
  },
  15_000,
)

test('writers respect a live lock and explicit recovery can reclaim a dead local owner', async () => {
  await commit(root, [change('a', 'one')], 'one')
  const lock = join(journal, 'lock')
  mkdirSync(lock)
  const live = join(lock, `${process.pid}-${randomUUID()}`)
  writeFileSync(live, hostname())
  await expect(commit(root, [change('b', null)], 'two')).rejects.toThrow(/locked/i)
  await expect(undo(root)).rejects.toThrow(/locked/i)
  await expect(recover(root)).rejects.toThrow(/live process/i)
  const dead = spawnSync(process.execPath, ['-e', ''])
  expect(dead.status).toBe(0)
  renameSync(live, join(lock, `${dead.pid}-${randomUUID()}`))
  await recover(root)
  expect(existsSync(lock)).toBe(false)
  await undo(root)
  expect(bytes('a').toString()).toBe('original')
})

test('a stale second write rolls back the first without overwriting the racing edit', () => {
  const base = canonicalRoot(root)
  const patches = prepare(base, [change('a', null), change('b', 'new')])
  put('b', 'racing edit')
  expect(() => transact(base, patches)).toThrow(/conflict/i)
  expect(bytes('a').toString()).toBe('original')
  expect(bytes('b').toString()).toBe('racing edit')
  expect(readdirSync(root).sort()).toEqual(['a', 'b'])
})

test('journal finalization failure rolls back both replacements and deletions', () => {
  const base = canonicalRoot(root)
  const patches = prepare(base, [change('a', null), change('b', 'new')])
  const cancel = vi.fn()
  const finish = () => {
    throw new Error('injected failure')
  }
  expect(() => transact(base, patches, { id: 'test', finish, cancel })).toThrow(/injected/)
  expect(cancel).toHaveBeenCalledOnce()
  expect(bytes('a').toString()).toBe('original')
  expect(bytes('b').toString()).toBe('second')
})

test('rollback preserves subsequent work and keeps the pending marker if incomplete', () => {
  const base = canonicalRoot(root)
  const patches = prepare(base, [change('a', null), change('b', 'new')])
  const cancel = vi.fn()
  const finish = () => {
    put('b', 'new work')
    throw new Error('injected failure')
  }
  expect(() => transact(base, patches, { id: 'test', finish, cancel })).toThrow(/rollback incomplete/i)
  expect(cancel).not.toHaveBeenCalled()
  expect(bytes('a').toString()).toBe('original')
  expect(bytes('b').toString()).toBe('new work')
})
