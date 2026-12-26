import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { checkDirectory, createPrivate, read, retireDirectory, syncDirectory } from './files.js'

function directory(parent: string, name: string, create: boolean): string | null {
  const dir = join(parent, name)
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    if (!create) return null
    checkDirectory(parent)
    try {
      mkdirSync(dir, { mode: 0o700 })
      syncDirectory(parent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  checkDirectory(dir)
  return dir
}

export function store(root: string, create: true): string
export function store(root: string, create: false): string | null
export function store(root: string, create: boolean): string | null {
  const parent = directory(root, '.shrink', create)
  const dir = parent && directory(parent, 'v1', create)
  if (dir && create) {
    const ignore = join(dir, '.gitignore')
    const rules = read(ignore)
    if (!rules) createPrivate(ignore, '*\n')
    else if (rules.bytes.toString().trim() !== '*') {
      throw new Error(`Expected "*" in ${ignore} to keep local backups out of Git`)
    }
  }
  return dir
}

/** Only an explicit recovery can reclaim a lock. Never guess based on age. */
function releaseDeadOwner(lock: string): void {
  checkDirectory(lock)
  const names = readdirSync(lock)
  if (names.length === 0) return rmdirSync(lock)
  const [owner] = names
  const match = /^([1-9]\d*)-[\da-f-]{36}$/.exec(owner)
  if (names.length !== 1 || !match || read(join(lock, owner))?.bytes.toString() !== hostname()) {
    throw new Error(`Unknown or remote writer lock. Check ${lock}`)
  }
  const pid = Number(match[1])
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return retireDirectory(lock, [owner])
  }
  throw new Error(`Project locked by live process ${pid}`)
}

export type Published = (id: string, state: 'applied' | 'restored') => void

/** A nonempty directory can be claimed by rename without replacing a live writer.
 * The unique owner name prevents two recoveries removing one another's locks. */
export function locked<T>(dir: string, recovery: boolean, action: (published: Published) => T): T {
  const lock = join(dir, 'lock')
  if (recovery && lstatSync(lock, { throwIfNoEntry: false })) releaseDeadOwner(lock)
  const token = `${process.pid}-${randomUUID()}`
  const claim = join(dir, token)
  checkDirectory(dir)
  mkdirSync(claim, { mode: 0o700 })
  createPrivate(join(claim, token), hostname())
  try {
    renameSync(claim, lock)
  } catch (error) {
    retireDirectory(claim, [token])
    if (lstatSync(lock, { throwIfNoEntry: false })) {
      throw new Error('Project locked. If the writer stopped unexpectedly, run recover.')
    }
    throw error
  }
  // Once the marker changes, retrying undo could pop the preceding session.
  // Preserve the actual outcome even if directory sync or lock release fails.
  let outcome = ''
  let result!: T
  const failures: unknown[] = []
  try {
    result = action((id, state) => {
      outcome = `Session ${id} already ${state}.`
    })
  } catch (error) {
    failures.push(error)
  }
  try {
    retireDirectory(lock, [token])
  } catch (error) {
    failures.push(error)
  }
  if (!failures.length) return result
  const cause = failures.length === 1 ? failures[0] : new AggregateError(failures, failures.join(' / '))
  if (!outcome) throw cause
  throw new Error(`${outcome} Journal cleanup or sync failed. Inspect status before retrying. ${cause}`, {
    cause,
  })
}
