import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  copyFileSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { digest } from '../edits.js'
import type { Change } from '../model.js'

export interface Image {
  bytes: Buffer
  hash: string
  mode: number
}

export interface Patch {
  path: string
  before: Image | null
  after: Image | null
}

export type Prepared = Patch & { before: Image }

interface Journal {
  id: string
  finish: () => void
  cancel: () => void
}

export function canonicalRoot(root: string): string {
  const full = resolve(root)
  if (!lstatSync(full).isDirectory()) throw new Error(`Expected a real project directory: ${full}`)
  const base = realpathSync.native(full)
  if (parse(base).root === base) throw new Error('Choose a project folder instead of the filesystem root.')
  return base
}

/** Enforce one portable spelling, even when reading an untrusted journal. */
export function validatePaths(entries: { path: string }[]): void {
  const seen = new Set<string>()
  for (const { path } of entries) {
    for (const part of path.split('/')) {
      if (
        !part ||
        !part.isWellFormed() ||
        /[\\:<>"|?*\x00-\x1f\x7f]|[. ]$/u.test(part) ||
        /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(part) ||
        /^(\.git|\.svn|\.hg|\.shrink|node_modules)$/i.test(part)
      ) {
        throw new Error(`Unsafe project path: ${JSON.stringify(path)}`)
      }
    }
    const key = path.normalize('NFC').toLowerCase()
    if (seen.has(key)) throw new Error(`Duplicate edit path: ${path}`)
    seen.add(key)
  }
}

/** Every directory must resolve to itself. This also catches parent junctions on Windows. */
export function checkDirectory(dir: string): void {
  if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir) {
    throw new Error(`Unsafe directory or symbolic link: ${dir}`)
  }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.nlink === b.nlink &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs
  )
}

export function read(file: string, linkedTarget?: string): Image | null {
  checkDirectory(dirname(file))
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!st) return null
  const twin =
    linkedTarget && st.nlink === 2n
      ? lstatSync(linkedTarget, { bigint: true, throwIfNoEntry: false })
      : undefined
  const linked = twin?.isFile() && twin.dev === st.dev && twin.ino === st.ino
  if (!st.isFile() || (st.nlink !== 1n && !linked) || realpathSync.native(file) !== file) {
    throw new Error(`Refusing non-regular file, alias or link: ${file}`)
  }
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const current = fstatSync(fd, { bigint: true })
    if (!sameFile(st, current)) {
      throw new Error(`File changed while opening: ${file}`)
    }
    if (Number(current.mode) & 0o7000) throw new Error(`Refusing special permission bits: ${file}`)
    const bytes = readFileSync(fd)
    const hash = digest(bytes)
    if (BigInt(bytes.length) !== st.size || !sameFile(st, lstatSync(file, { bigint: true }))) {
      throw new Error(`File changed while reading: ${file}`)
    }
    return { bytes, mode: Number(current.mode) & 0o777, hash }
  } finally {
    closeSync(fd)
  }
}

export function syncDirectory(dir: string): void {
  if (process.platform === 'win32') return // Windows does not support fsync on directories.
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Only for retiring named journal files. A Windows indexer can briefly hold a
 * handle open. Never retry a project edit, change attributes or delete recursively. */
export function retireDirectory(dir: string, names: string[]): void {
  const delays = [20, 60]
  function remove(name?: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        checkDirectory(dir)
        if (name === undefined) rmdirSync(dir)
        else unlinkSync(join(dir, name))
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // A contender may have replaced our empty lock with its own nonempty claim.
        if (name === undefined && code === 'ENOTEMPTY') return
        const transient = code === 'EBUSY' || (process.platform === 'win32' && code === 'EPERM')
        if (!transient || attempt >= delays.length) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt])
      }
    }
  }
  for (const name of names) remove(name)
  remove()
}

export function createPrivate(file: string, data: Buffer | string, mode = 0o600, durable = true): void {
  checkDirectory(dirname(file))
  const fd = openSync(file, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, data)
      if (process.platform !== 'win32') fchmodSync(fd, mode)
      if (durable) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    checkDirectory(dirname(file))
    unlinkSync(file)
    throw error
  }
}

export function prepare(root: string, changes: Change[]): Prepared[] {
  validatePaths(changes)
  return changes.map(({ path, hash, after }) => {
    const before = read(join(root, path))
    if (!before || before.hash !== hash) {
      throw new Error(`Stale edit: ${path} changed or disappeared since scanning`)
    }
    if (process.platform === 'win32' && !(before.mode & 0o200)) {
      throw new Error(`Refusing read-only file: ${path}`)
    }
    if (after !== null && !Buffer.isBuffer(after)) throw new Error(`Expected bytes or deletion: ${path}`)
    return { path, before, after: after && { bytes: after, hash: digest(after), mode: before.mode } }
  })
}

function expectImage(file: string, image: Image | null): void {
  const actual = read(file)
  if (actual?.hash !== image?.hash || actual?.mode !== image?.mode) {
    throw new Error(`Conflict: contents or permissions changed at ${file}`)
  }
}

function restoreDeleted(tmp: string, file: string): void {
  try {
    linkSync(tmp, file)
  } catch (error) {
    // Restricted Windows processes and some filesystems cannot create hardlinks.
    const code = (error as NodeJS.ErrnoException).code
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code ?? '')) throw error
    checkDirectory(dirname(file))
    copyFileSync(tmp, file, constants.COPYFILE_EXCL)
  }
}

function stagePath(file: string, id?: string): string {
  const token = id ? digest(id + '\0' + basename(file)).slice(0, 32) : randomUUID()
  return join(dirname(file), `.shrink-${token}.tmp`)
}

/** A crash can leave staging bytes beside the target, including the momentary
 * second link from restoreDeleted. Only remove a known image for this session. */
export function recoverStage(file: string, id: string, before: string, after: string | null): void {
  const tmp = stagePath(file, id)
  const stage = read(tmp, file)
  if (!stage) return
  if (stage.hash !== before && stage.hash !== after) {
    throw new Error(`Recovery conflict: inspect unexpected staging file ${tmp}`)
  }
  checkDirectory(dirname(file))
  unlinkSync(tmp)
  syncDirectory(dirname(file))
}

/** Recheck after staging, immediately before publishing each file. Restoring a deletion
 * uses create-if-absent semantics so a concurrent recreation cannot be overwritten. */
function publish(
  file: string,
  from: Image | null,
  to: Image | null,
  journal: Journal | undefined,
  installed: () => void,
): void {
  const dir = dirname(file)
  if (to === null) {
    expectImage(file, from)
    checkDirectory(dir)
    unlinkSync(file)
    installed()
  } else {
    const tmp = stagePath(file, journal?.id)
    createPrivate(tmp, to.bytes, to.mode, !!journal)
    let moved = false
    try {
      expectImage(file, from)
      checkDirectory(dir)
      if (from) {
        renameSync(tmp, file)
        moved = true
      } else {
        restoreDeleted(tmp, file)
      }
      installed()
    } finally {
      if (!moved) {
        checkDirectory(dir)
        unlinkSync(tmp)
      }
    }
  }
  if (journal) syncDirectory(dir)
}

/** The journal makes a group of individual publications recoverable across crashes. */
export function transact(root: string, patches: Patch[], journal?: Journal): void {
  const applied: Patch[] = []
  try {
    for (const p of patches) {
      if (p.before?.hash === p.after?.hash && p.before?.mode === p.after?.mode) continue
      publish(join(root, p.path), p.before, p.after, journal, () => applied.push(p))
    }
    for (const p of patches) expectImage(join(root, p.path), p.after)
    journal?.finish()
  } catch (error) {
    const failures: unknown[] = []
    for (const p of applied.reverse()) {
      try {
        publish(join(root, p.path), p.after, p.before, journal, () => {})
      } catch (rollbackError) {
        failures.push(rollbackError)
      }
    }
    if (failures.length) {
      throw new AggregateError(
        [error, ...failures],
        `Rollback incomplete. Resolve conflicts and run recover. ${failures.join(', ')}`,
      )
    }
    journal?.cancel()
    throw error
  }
}
