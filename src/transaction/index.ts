import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { digest } from '../edits.js'
import type { Change, Session } from '../model.js'
import {
  canonicalRoot,
  checkDirectory,
  createPrivate,
  prepare,
  read,
  recoverStage,
  retireDirectory,
  syncDirectory,
  transact,
  validatePaths,
  type Patch,
  type Prepared,
} from './files.js'
import { locked, store, type Published } from './lock.js'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const manifest = z.object({
  version: z.literal(1),
  id: z.string().regex(/^\d{15}-[a-f0-9]{12}$/),
  createdAt: z.iso.datetime(),
  summary: z.string(),
  files: z
    .array(
      z.object({
        path: z.string(),
        mode: z.number().int().min(0).max(0o777),
        before: hash,
        after: hash.nullable(),
      }),
    )
    .min(1),
})
type Manifest = z.infer<typeof manifest>
type State = 'applying' | 'applied' | 'undoing'

function marker(dir: string, id: string, state: State): string {
  return join(dir, `${id}.${state}.json`)
}

function sessions(dir: string, recovering = false): { id: string; state: State }[] {
  checkDirectory(dir)
  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .reverse()
  return names.map((name, index) => {
    const parts = /^(\d{15}-[a-f0-9]{12})\.(applying|applied|undoing)\.json$/.exec(name)
    if (!parts) throw new Error(`Unrecognized journal: ${name}`)
    const [, id, state] = parts
    if (state !== 'applied' && !recovering) {
      throw new Error(`Pending session ${id}. Run recover first.`)
    }
    if ((index > 0 && state !== 'applied') || names[index + 1]?.startsWith(id)) {
      throw new Error(`Inconsistent journal: ${name}`)
    }
    return { id, state: state as State }
  })
}

function load(file: string, id: string): Manifest {
  const contents = read(file)
  if (!contents) throw new Error(`Missing journal: ${file}`)
  let data: Manifest
  try {
    const record = JSON.parse(contents.bytes.toString('utf8'))
    data = manifest.parse(record.data)
    if (data.id !== id || digest(JSON.stringify(data)) !== record.checksum) {
      throw new Error('Journal checksum or session ID mismatch')
    }
  } catch (cause) {
    throw new Error(`Corrupt journal: ${file}`, { cause })
  }
  validatePaths(data.files)
  return data
}

function describe(data: Manifest): Session {
  const { id, createdAt, summary, files } = data
  return { id, createdAt, summary, paths: files.map((f) => f.path) }
}

/** Write and flush every preimage before making the pending session visible. */
function save(dir: string, data: Manifest, patches: Prepared[]): void {
  const backups = join(dir, data.id)
  checkDirectory(dir)
  mkdirSync(backups, { mode: 0o700 })
  const written: string[] = []
  function write(name: string, bytes: Buffer | string) {
    const file = join(backups, name)
    createPrivate(file, bytes)
    written.push(file)
    return file
  }
  try {
    patches.forEach(({ before }, i) => write(`${i}.bin`, before.bytes))
    const checksum = digest(JSON.stringify(data))
    const temp = write('manifest.tmp', JSON.stringify({ data, checksum }, null, 2) + '\n')
    checkDirectory(backups)
    syncDirectory(backups)
    renameSync(temp, marker(dir, data.id, 'applying'))
  } catch (error) {
    checkDirectory(backups)
    for (const file of written) unlinkSync(file)
    rmdirSync(backups)
    throw error
  }
  syncDirectory(dir)
}

/** Remove only our known files after the marker was retired. */
function discard(dir: string, data: Manifest): void {
  retireDirectory(
    join(dir, data.id),
    data.files.map((_, i) => `${i}.bin`),
  )
}

/** No journal in disposable verification workspaces. */
export async function applyEphemeral(root: string, changes: Change[]): Promise<void> {
  const base = canonicalRoot(root)
  transact(base, prepare(base, changes))
}

export async function commit(root: string, changes: Change[], summary: string): Promise<Session> {
  const base = canonicalRoot(root)
  if (!changes.length) throw new Error('No changes to commit')
  const patches = prepare(base, changes)
  const dir = store(base, true)
  return locked(dir, false, (published) => {
    const [latest] = sessions(dir)
    if (latest) load(marker(dir, latest.id, latest.state), latest.id)
    const sequence = Math.max(Date.now(), latest ? Number(latest.id.slice(0, 15)) + 1 : 0)
    const id = `${String(sequence).padStart(15, '0')}-${randomBytes(6).toString('hex')}`
    const data = manifest.parse({
      version: 1,
      id,
      summary,
      createdAt: new Date().toISOString(),
      files: patches.map(({ path, before, after }) => ({
        path,
        mode: before.mode,
        before: before.hash,
        after: after?.hash ?? null,
      })),
    })
    save(dir, data, patches)
    const pending = marker(dir, id, 'applying')
    transact(base, patches, {
      id,
      finish() {
        checkDirectory(dir)
        renameSync(pending, marker(dir, id, 'applied'))
      },
      cancel() {
        checkDirectory(dir)
        unlinkSync(pending)
        syncDirectory(dir)
        discard(dir, data)
      },
    })
    published(id, 'applied')
    syncDirectory(dir)
    return describe(data)
  })
}

export async function history(root: string): Promise<Session[]> {
  const dir = store(canonicalRoot(root), false)
  if (!dir) return []
  return sessions(dir).map(({ id, state }) => describe(load(marker(dir, id, state), id)))
}

/** Check the whole batch before restoring anything. During crash recovery any subset
 * may have been published. A third state always means a conflict. */
function restore(root: string, dir: string, data: Manifest, state: State, published: Published): void {
  const { id } = data
  const patches: Patch[] = []
  data.files.forEach(({ path, before, after, mode }, index) => {
    const saved = read(join(dir, id, `${index}.bin`))
    if (saved?.hash !== before) throw new Error(`Missing or corrupt backup for ${path}`)
    if (state !== 'applied') recoverStage(join(root, path), id, before, after)
    const current = read(join(root, path))
    const alreadyRestored = state !== 'applied' && current?.hash === before && current.mode === mode
    if (!alreadyRestored && ((current?.hash ?? null) !== after || (current && current.mode !== mode))) {
      throw new Error(`Undo conflict: ${path} has changed since session ${id}`)
    }
    patches.push({ path, before: current, after: { ...saved, mode } })
  })

  checkDirectory(dir)
  const active = marker(dir, id, state)
  const pending = state === 'applied' ? marker(dir, id, 'undoing') : active
  if (pending !== active) {
    renameSync(active, pending)
    syncDirectory(dir)
  }
  transact(root, patches, {
    id,
    finish() {
      checkDirectory(dir)
      unlinkSync(pending)
    },
    cancel() {
      checkDirectory(dir)
      if (pending !== active) renameSync(pending, active)
    },
  })
  published(id, 'restored')
  syncDirectory(dir)
  discard(dir, data)
}

export async function undo(root: string, expectedId?: string): Promise<Session> {
  const base = canonicalRoot(root)
  const dir = store(base, false)
  if (!dir) throw new Error('No session to undo')
  return locked(dir, false, (published) => {
    const [latest] = sessions(dir)
    if (!latest) throw new Error('No session to undo')
    const { id, state } = latest
    if (expectedId !== undefined && expectedId !== id) {
      throw new Error(`Undo conflict: expected session ${expectedId}, latest is ${id}`)
    }
    const data = load(marker(dir, id, state), id)
    restore(base, dir, data, state, published)
    return describe(data)
  })
}

export async function recover(root: string): Promise<string> {
  const base = canonicalRoot(root)
  const dir = store(base, false)
  if (!dir) return 'No pending session.'
  return locked(dir, true, (published) => {
    const [latest] = sessions(dir, true)
    if (!latest || latest.state === 'applied') return 'No pending session.'
    const { id, state } = latest
    restore(base, dir, load(marker(dir, id, state), id), state, published)
    return `Recovered session ${id}. Restored pre-session contents.`
  })
}
