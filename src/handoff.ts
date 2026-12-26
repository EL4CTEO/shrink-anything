import { constants, lstatSync, realpathSync, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { formatPatch, structuredPatch } from 'diff'
import { discover } from './discover.js'
import { changesFor, digest, fingerprint, indexOf, select } from './edits.js'
import { type Analysis, VERSION } from './engine.js'
import { profileKey } from './scope.js'
import type { Change, Finding, Project } from './model.js'
import { imagePatch } from './image-patch.js'
import { checkDirectory, createPrivate, prepare, validatePaths } from './transaction/files.js'

const maxIds = 10_000
const maxPlan = 256 * 1024
const maxPatch = 32 * 1024 * 1024
const token = (value: unknown) => digest(JSON.stringify(value))

function handoffPath(file: string) {
  // Windows may give the process an 8.3 working directory. Normalize only the
  // inherited cwd. Explicit parent links still have to pass checkDirectory.
  const path = isAbsolute(file) ? resolve(file) : resolve(realpathSync.native('.'), file)
  validatePaths([{ path: basename(path) }])
  checkDirectory(dirname(path))
  return path
}

function destination(file: string, project: Project) {
  const path = handoffPath(file)
  const rel = relative(project.root, path)
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
    throw new Error('Choose a new file outside the project. Writing inside can invalidate the scan.')
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Choose a new file without symbolic links.')
  return path
}

// Bound reads even if the file grows between stat and open. Never follow a
// link, read a pipe, or consume a different file from the one inspected.
async function readPlan(file: string) {
  const path = handoffPath(file)
  const st = await lstat(path, { bigint: true })
  if (!st.isFile() || st.nlink !== 1n || !st.size || st.size > maxPlan || (await realpath(path)) !== path)
    throw new Error('Expected a regular plan file of 1 byte to 256 KiB without links.')
  function unchanged(current: BigIntStats) {
    if (
      st.dev !== current.dev ||
      st.ino !== current.ino ||
      st.ctimeNs !== current.ctimeNs ||
      st.mtimeNs !== current.mtimeNs ||
      st.size !== current.size ||
      current.nlink !== 1n
    )
      throw new Error('Plan file changed while reading.')
  }
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    unchanged(await handle.stat({ bigint: true }))
    const data = Buffer.alloc(Number(st.size) + 1)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    unchanged(await lstat(path, { bigint: true }))
    if (offset !== Number(st.size)) throw new Error('Plan file changed while reading.')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, offset))
  } finally {
    await handle.close()
  }
}

function checkIds(ids: unknown): asserts ids is string[] {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > maxIds ||
    !ids.every((id) => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id)) ||
    new Set(ids).size !== ids.length
  )
    throw new Error('Expected 1 to 10,000 unique finding IDs in the plan.')
}

function decode(raw: string) {
  const invalid = new Error('Invalid plan. Use a file created by plan --save-plan.')
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw invalid
  }
  // Every permitted key and value is colon-free. A sixth separator catches
  // duplicate keys, including escaped spellings that JSON.parse would merge.
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).length !== 5 ||
    raw.split(':', 7).length !== 6
  )
    throw invalid
  const plan = data as Record<string, unknown>
  if (plan.version !== VERSION) throw new Error('Unsupported plan version. Save a new plan.')
  if (
    ![plan.scope, plan.fingerprint, plan.digest].every(
      (hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash),
    )
  )
    throw invalid
  checkIds(plan.ids)
  return { ids: plan.ids, scope: plan.scope, fingerprint: plan.fingerprint, digest: plan.digest }
}

function scope(a: Analysis) {
  // Glob text may itself contain sensitive names. Do not copy it into a plan.
  return token([a.options.only ?? null, a.options.exclude ?? [], ...profileKey(a.options)])
}

async function fresh(a: Analysis) {
  if (a.cached || a.options.cache) throw new Error('Handoffs require a fresh scan. Omit --cache.')
  checkDirectory(a.project.root)
  // In particular, a long verification may have outlived its original scan.
  if (
    fingerprint(a.project) !== a.fingerprint ||
    fingerprint(await discover(a.project.root, a.options)) !== a.fingerprint
  )
    throw new Error('Project changed since scanning. Review a new plan.')
  a.options.signal?.throwIfAborted()
}

function selection(a: Analysis, ids: string[], reviewed?: Finding[]) {
  checkIds(ids)
  const findings = select(a.findings, ids)
  if (
    findings.length !== ids.length ||
    findings.some(
      (f, i) =>
        f.id !== ids[i] ||
        (reviewed && (reviewed[i].risk !== 'safe' || !isDeepStrictEqual(f.edits, reviewed[i].edits))),
    )
  )
    throw new Error('Reviewed selection changed. Review a new plan.')
  const changes = changesFor(a.project, findings)
  validatePaths(changes)
  return { findings, changes }
}

function manifest(a: Analysis, ids: string[], reviewed?: Finding[]) {
  const { findings, changes } = selection(a, ids, reviewed)
  const header = { version: VERSION, fingerprint: a.fingerprint, scope: scope(a), ids }
  // Bind both the individual edits and their combined results. Identical
  // output bytes alone would not distinguish two different ranges or IDs.
  const checksum = token([
    'shrink-anything/plan/1',
    header,
    findings.map((f) => f.edits),
    changes.map((c) => [c.path, c.hash, c.after === null ? null : digest(c.after)]),
  ])
  return { ...header, digest: checksum }
}

export async function savePlan(file: string, a: Analysis, items: Finding[]): Promise<void> {
  const path = destination(file, a.project)
  await fresh(a)
  const ids = items.map((f) => f.id)
  const raw = JSON.stringify(manifest(a, ids, items), null, 2) + '\n'
  if (Buffer.byteLength(raw) > maxPlan) throw new Error('Plan exceeds 256 KiB. Select fewer IDs.')
  createPrivate(path, raw)
}

/** Reconstruct only a selection. The caller must run check with its own trusted command. */
export async function fromPlan(file: string, a: Analysis): Promise<string[]> {
  const plan = decode(await readPlan(file))
  if (plan.scope !== scope(a))
    throw new Error(
      'Plan scope mismatch. Repeat the same analysis options, entry points, --only and --exclude flags in order.',
    )
  if (plan.fingerprint !== a.fingerprint) throw new Error('Project changed. Review a new plan.')
  await fresh(a)
  if (manifest(a, plan.ids).digest !== plan.digest)
    throw new Error('Plan digest mismatch. Review a new plan.')
  return plan.ids
}

export async function savePatch(file: string, a: Analysis, items: Finding[]): Promise<void> {
  await fresh(a)
  const ids = items.map((f) => f.id)
  const { changes } = selection(a, ids, items)
  saveChangesPatch(file, a.project, changes)
}

export function saveChangesPatch(file: string, project: Project, changes: Change[]) {
  const path = destination(file, project)
  const files = indexOf(project)
  let bytes = 0
  for (const change of changes) {
    const source = files.get(change.path)!
    const png = source.ext === '.png' && source.text === null && !!change.after
    if (!png && (source.text === null || source.text.includes('\0') || change.after?.includes(0)))
      throw new Error('Cannot export binary, oversized or non-UTF-8 content in ' + change.path)
    bytes += source.bytes
  }
  if (bytes > maxPatch) throw new Error('Patch inputs exceed 32 MiB. Select fewer IDs.')
  // The transaction preflight checks links, hashes and special permissions.
  // It only reads files. Generate all hunks before creating the destination.
  const parts: string[] = []
  bytes = 0
  for (const { path, before, after } of prepare(project.root, changes)) {
    if (process.platform !== 'win32' && before.mode !== 0o644 && before.mode !== 0o755)
      throw new Error('Git cannot preserve the permissions of ' + path)
    if (after && files.get(path)?.text === null) {
      const binary = imagePatch(path, before.bytes, after.bytes, before.mode)
      bytes += Buffer.byteLength(binary)
      if (bytes > maxPatch) throw new Error('Patch exceeds 32 MiB. Select fewer IDs.')
      parts.push(binary)
      continue
    }
    const patch = structuredPatch(
      'a/' + path,
      after ? 'b/' + path : '/dev/null',
      before.bytes.toString('utf8'),
      after?.bytes.toString('utf8') ?? '',
      undefined,
      undefined,
      { context: 3, timeout: 1000 },
    )
    if (!patch?.hunks.length) throw new Error('Could not generate exact text hunks for ' + path)
    const text = formatPatch({
      ...patch,
      isGit: true,
      isDelete: !after,
      oldMode: before.mode & 0o100 ? '100755' : '100644',
    })
    bytes += Buffer.byteLength(text)
    if (bytes > maxPatch) throw new Error('Patch exceeds 32 MiB. Select fewer IDs.')
    parts.push(text)
  }
  createPrivate(path, parts.join(''))
}
