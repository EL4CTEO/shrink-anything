import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, realpath } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { tokens } from './baseline.js'
import { profile } from './scope.js'
import { media } from './inventory/assets.js'
import { discover, discoverTree, MAX_TEXT, sourceFile, type TreeEntry } from './discover.js'
import { fit, heading, labels, size, type Palette } from './display.js'
import { digest, fingerprint } from './edits.js'
import { analyze, kinds, summarize, VERSION, type ScanOptions, type Summary } from './engine.js'
import type { Finding, Kind, Project, SourceFile } from './model.js'

const MiB = 1024 * 1024
const execute = promisify(execFile)
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

function checkRef(ref: string) {
  const base = ref.split(/[~^]/, 1)[0]
  if (
    ref.length > 255 ||
    !/^[\w][\w./-]*(?:[~^][0-9]{0,5})*$/.test(ref) ||
    base.includes('..') ||
    base.split('/').some((s) => !s || s.startsWith('.') || s.endsWith('.') || s.endsWith('.lock'))
  )
    throw new Error('Choose a local branch, tag or commit, optionally followed by ~N or ^N.')
}

// Resolve an absolute executable before entering Git. In particular, never
// search the working tree for a git.exe or run a command through the shell.
async function localGit(root: string, signal?: AbortSignal) {
  let executable: string | undefined
  const outside = (path: string) => {
    const rel = relative(root, path)
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir) || !outside(dir)) continue
    try {
      const path = await realpath(join(dir, process.platform === 'win32' ? 'git.exe' : 'git'))
      if (!outside(path)) continue
      await access(path, constants.X_OK)
      executable = path
      break
    } catch {
      /* Missing PATH entry */
    }
  }
  if (!executable) throw new Error('Install Git and put it on PATH to compare local revisions.')
  const args = [
    '--no-pager',
    '--no-replace-objects',
    '--no-lazy-fetch',
    '--no-optional-locks',
    '--git-dir=' + join(root, '.git'),
    '--work-tree=' + root,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'maintenance.auto=false',
  ]
  // Avoid inherited Git overrides, credentials, trace file destinations,
  // pagers, and user/system configuration. Allow no transport protocols.
  const options = {
    cwd: dirname(executable),
    windowsHide: true,
    signal,
    timeout: 60_000,
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATH: dirname(executable),
      LANG: 'C',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: '',
    },
  }
  const read = async (command: string[], failure: string) => {
    signal?.throwIfAborted()
    try {
      const { stdout, stderr } = await execute(executable, [...args, ...command], {
        ...options,
        encoding: 'buffer',
        maxBuffer: 16 * MiB,
      })
      if (stderr.length) throw new Error()
      return stdout
    } catch (error) {
      signal?.throwIfAborted()
      if (String((error as { stderr?: Buffer }).stderr).includes('--no-lazy-fetch'))
        throw new Error('Install a version of Git that supports --no-lazy-fetch.')
      throw new Error(failure)
    }
  }
  return { executable, args, options, read }
}
type Git = Awaited<ReturnType<typeof localGit>>

// Git emits unquoted raw paths with -z. Require portable, unambiguous names
// even on a case-sensitive host. These paths never become filesystem writes.
const unsafe = /[\x00-\x1f\x7f-\x9f\\:*?"<>|\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|[ .]$|^\.git$/i
const reserved = /^(?:con|nul|prn|aux|conin\$|conout\$|(?:com|lpt)[\d¹²³]) *(?:\.|$)|^.{1,6}~\d+(?:\.|$)/i

function treeIndex(raw: Buffer) {
  const invalid = new Error('Unsafe, conflicting or unsupported path in Git revision.')
  let rows: string[]
  try {
    rows = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw).split('\0')
  } catch {
    throw new Error('Git revision contains a path that is not valid UTF-8.')
  }
  if (rows.pop() !== '') throw invalid
  if (rows.length > 100_000) throw new Error('Revision exceeds 100,000 tree entries.')
  const dirs = new Map<string, TreeEntry[]>([['', []]])
  const ids = new Map<string, string>()
  const seen = new Set<string>()
  for (const row of rows) {
    const tab = row.indexOf('\t')
    const [mode, type, id] = row.slice(0, tab).split(' ')
    const path = row.slice(tab + 1)
    const cut = path.lastIndexOf('/') + 1
    const parent = dirs.get(path.slice(0, cut))
    const name = path.slice(cut)
    const key = path.normalize().toUpperCase()
    if (
      tab < 0 ||
      !objectId.test(id) ||
      !parent ||
      !name ||
      unsafe.test(name) ||
      reserved.test(name) ||
      seen.has(key) ||
      Buffer.byteLength(name) > 255 ||
      Buffer.byteLength(path) > 4096 ||
      path.split('/').length > 128
    )
      throw invalid
    seen.add(key)
    if (mode === '040000' && type === 'tree') {
      dirs.set(path + '/', [])
      parent.push({ name, kind: 'directory' })
    } else if ((mode === '100644' || mode === '100755') && type === 'blob') {
      ids.set(path, id)
      parent.push({ name, kind: 'file' })
    } else if (mode === '120000' && type === 'blob') {
      parent.push({ name, kind: 'link' })
    } else if (mode === '160000' && type === 'commit') {
      // Use the ordinary nested repository exclusion and warning.
      dirs.set(path + '/', [{ name: '.git', kind: 'file' }])
      parent.push({ name, kind: 'directory' })
    } else throw invalid
  }
  return { dirs, ids }
}

/** One local object reader for both ignore lists and the resulting file queue.
 * Parse the length-framed binary protocol before allocating a content buffer. */
async function pastProject(
  root: string,
  git: Git,
  commit: string,
  options: ScanOptions,
  ignores: Map<string, string>,
) {
  const { dirs, ids } = treeIndex(
    await git.read(
      ['ls-tree', '-rtz', '--full-tree', commit],
      'Cannot list the local Git tree. Check object availability and the 16 MiB tree listing limit.',
    ),
  )
  const child = spawn(git.executable, [...git.args, 'cat-file', '--batch'], {
    ...git.options,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const stopped = new Promise<boolean>((resolve) => {
    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0))
  })
  child.stdin.on('error', () => child.kill())
  const failure = new Error('Cannot read Git blobs. Check that the selected commit is available locally.')
  const reader = child.stdout[Symbol.asyncIterator]()
  let chunk: Buffer = Buffer.alloc(0)
  let total = 0
  async function fill() {
    if (chunk.length) return
    const next = await reader.next()
    if (next.done) throw failure
    chunk = next.value
  }
  async function read(id: string, limit: number) {
    options.signal?.throwIfAborted()
    let header = ''
    for (;;) {
      await fill()
      const lf = chunk.indexOf(10)
      const count = lf < 0 ? chunk.length : lf
      if (header.length + count > 100) throw failure
      header += chunk.toString('latin1', 0, count)
      chunk = chunk.subarray(count + (lf < 0 ? 0 : 1))
      if (lf >= 0) break
    }
    const prefix = id + ' blob '
    if (!header.startsWith(prefix) || !/^\d+$/.test(header.slice(prefix.length))) throw failure
    const bytes = Number(header.slice(prefix.length))
    if (bytes > limit) throw new Error('Git blob exceeds ' + size(limit) + ' limit.')
    total += bytes
    if (total > 256 * MiB) throw new Error('Revision exceeds the 256 MiB read limit.')
    const data = Buffer.allocUnsafe(bytes)
    let offset = 0
    while (offset < bytes) {
      await fill()
      const count = chunk.copy(data, offset)
      chunk = chunk.subarray(count)
      offset += count
    }
    await fill()
    if (chunk[0] !== 10) throw failure
    chunk = chunk.subarray(1)
    return data
  }
  try {
    // Historical integrity checks may need SHA-384/512 for any removable media.
    // Retain one copy per Git blob within the same 256 MiB read cap as source.
    const binary = new Map<string, Buffer>()
    const keepMedia = !options.only || options.only.some((k) => k === 'asset' || k === 'duplicate')
    const project = await discoverTree(
      root,
      {
        async entries(base) {
          return dirs.get(base)!
        },
        async readRules(path) {
          const id = ids.get(path)
          if (!id) return
          child.stdin.write(id + '\n')
          return (await read(id, MAX_TEXT)).toString('utf8')
        },
        async readFiles(queue) {
          const files: SourceFile[] = []
          for (let i = 0; i < queue.length; i += 256) {
            const batch = queue.slice(i, i + 256)
            child.stdin.write(batch.map((entry) => ids.get(entry.path)).join('\n') + '\n')
            for (const entry of batch) {
              const id = ids.get(entry.path)!
              const data = await read(id, 64 * MiB)
              const file = sourceFile(entry, data)
              if (
                keepMedia &&
                !file.protected &&
                file.text === null &&
                media.has(file.ext) &&
                data.length <= 8 * MiB &&
                !binary.has(id)
              )
                binary.set(id, data)
              files.push(file)
            }
          }
          return files
        },
      },
      options,
      ignores,
    )
    child.stdin.end()
    // Drain the iterator through EOF before waiting for Node to close the
    // child's pipes. No trailing batch records are expected.
    if (chunk.length || !(await reader.next()).done || !(await stopped)) throw failure
    project.readBinary = async (path) => {
      const data = binary.get(ids.get(path)!)
      if (!data) throw new Error('Media unavailable in selected revision: ' + path)
      return data
    }
    return project
  } catch (error) {
    options.signal?.throwIfAborted()
    throw error
  } finally {
    child.kill()
    child.stdout.destroy()
    await stopped
  }
}

type PublicFinding = Omit<Finding, 'edits'>
export interface RevisionSnapshot {
  summary: Summary
  fingerprint: string
  warnings: string[]
  count: number
}
export interface RevisionReport {
  version: string
  ref: string
  commit: string
  before: RevisionSnapshot
  after: RevisionSnapshot
  added: PublicFinding[]
  changed: { before: PublicFinding; after: PublicFinding }[]
  resolved: PublicFinding[]
  unchanged: number
  byKind: { kind: Kind; added: number; resolved: number; changed: number; unchanged: number }[]
  warnings: string[]
}

async function inspect(project: Project, options: ScanOptions) {
  const findings = await analyze(project, options)
  options.signal?.throwIfAborted()
  const snapshot: RevisionSnapshot = {
    summary: summarize(project, findings),
    fingerprint: fingerprint(project),
    warnings: [...new Set(project.warnings)],
    count: findings.length,
  }
  // Keep the scanner's actual bytes, offsets, IDs and fingerprint in reports.
  // Only comparison keys use LF, including whole-file and delete findings.
  const files = project.files.map((file) =>
    file.text?.includes('\r\n') ? { ...file, hash: digest(file.text.replace(/\r\n/g, '\n')) } : file,
  )
  const keys = tokens({ project: { ...project, files }, findings })
  const hashes = new Map(files.map((file) => [file.path, file.hash]))
  const items = findings.map(({ edits: _, ...f }) => f)
  return { snapshot, keys, hashes, items }
}
type Inspection = Awaited<ReturnType<typeof inspect>>

function unique<T>(values: T[], key: (item: T) => string) {
  const one = new Map<string, T | undefined>()
  for (const value of values) {
    const id = key(value)
    one.set(id, one.has(id) ? undefined : value)
  }
  return one
}

function compareFindings(past: Inspection, current: Inspection) {
  const counts = new Map(
    kinds.map((kind) => [kind, { kind, added: 0, resolved: 0, changed: 0, unchanged: 0 }]),
  )
  // Match exact occurrences first so a rewritten duplicate cannot absorb
  // another copy that only moved to a different line.
  const slots = new Map<string, PublicFinding[]>()
  for (let i = past.items.length - 1; i >= 0; i--) {
    const key = past.keys[i]
    const group = slots.get(key) ?? []
    group.push(past.items[i])
    slots.set(key, group)
  }
  const remaining = new Set(past.items)
  const fresh = current.items.filter((item, index) => {
    const hit = slots.get(current.keys[index])?.pop()
    if (!hit) return true
    counts.get(item.kind)!.unchanged++
    remaining.delete(hit)
    return false
  })
  const unchanged = current.items.length - fresh.length
  // A file move needs one unique normalized content match across both
  // projects and a disappearance and appearance of the respective paths.
  const oldFiles = unique([...past.hashes.keys()], (path) => past.hashes.get(path)!)
  const newFiles = unique([...current.hashes.keys()], (path) => current.hashes.get(path)!)
  const moves = new Map<string, string>()
  for (const [hash, path] of oldFiles) {
    const next = newFiles.get(hash)
    if (path && next && !current.hashes.has(path) && !past.hashes.has(next)) moves.set(path, next)
  }
  const key = (f: PublicFinding, path = f.path) => JSON.stringify([f.kind, f.rule, path, f.name])
  const prior = unique([...remaining], (f) => key(f, moves.get(f.path)))
  const latest = unique(fresh, key)
  const added: PublicFinding[] = []
  const changed: RevisionReport['changed'] = []
  for (const after of fresh) {
    const id = key(after)
    const before = prior.get(id)
    const bucket = counts.get(after.kind)!
    if (before && latest.get(id)) {
      changed.push({ before, after })
      remaining.delete(before)
      bucket.changed++
    } else {
      added.push(after)
      bucket.added++
    }
  }
  const resolved = [...remaining]
  for (const f of resolved) counts.get(f.kind)!.resolved++
  const byKind = [...counts.values()].filter((c) => c.added || c.resolved || c.changed || c.unchanged)
  return { added, changed, resolved, unchanged, byKind }
}

/** Compare two complete fresh analyses. Never stage, fetch or check out files. */
export async function since(
  directory: string,
  ref = 'HEAD',
  options: ScanOptions = {},
): Promise<RevisionReport> {
  options = { ...options, ...profile(options) }
  options.signal?.throwIfAborted()
  checkRef(ref)
  if (options.cache) throw new Error('Revision comparisons require fresh scans. Omit --cache.')
  const root = await realpath(directory)
  const gitDir = await lstat(join(root, '.git')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  })
  if (parse(root).root === root || !(await lstat(directory)).isDirectory() || !gitDir?.isDirectory())
    throw new Error('Choose a Git repository root with its own .git directory.')
  const git = await localGit(root, options.signal)
  const missing = 'Choose an unambiguous commit available locally. Check the revision and Git installation.'
  const commit = (await git.read(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], missing))
    .toString()
    .trim()
  if (!objectId.test(commit)) throw new Error(missing)
  const previous = new Map<string, string>()
  const live = new Map<string, string>()
  options.progress?.('Reading local commit ' + commit.slice(0, 12))
  const past = await inspect(await pastProject(root, git, commit, options, previous), options)
  options.progress?.('Reading the working tree')
  const current = await inspect(await discover(root, options, live), options)
  const warnings: string[] = []
  if (previous.size !== live.size || [...previous].some(([path, hash]) => live.get(path) !== hash))
    warnings.push('Ignore rules differ. Added or resolved findings may reflect a change in scope.')
  return {
    version: VERSION,
    ref,
    commit,
    before: past.snapshot,
    after: current.snapshot,
    ...compareFindings(past, current),
    warnings,
  }
}

export function formatSince(result: RevisionReport, p: Palette, limit = 15, width = 98) {
  const { before, after, added, changed, resolved, unchanged } = result
  const a = before.summary,
    b = after.summary
  const lines = [
    '',
    heading(p) +
      '    ' +
      fit(result.ref, Math.max(12, width - 57)) +
      '  ' +
      p.muted(result.commit.slice(0, 12) + ' → working tree'),
    '  ' +
      a.files +
      ' → ' +
      b.files +
      ' files · ' +
      a.eligible +
      ' → ' +
      b.eligible +
      ' ready to test · ' +
      size(a.estimatedBytes) +
      ' → ' +
      size(b.estimatedBytes) +
      ' estimated',
    '',
    '  ' +
      p.warn(added.length + ' new') +
      ' · ' +
      changed.length +
      ' changed · ' +
      p.accent(resolved.length + ' resolved') +
      ' · ' +
      unchanged +
      ' unchanged',
  ]
  for (const c of result.byKind) {
    if (!c.added && !c.changed && !c.resolved) continue
    lines.push(
      p.muted('  ' + labels[c.kind].padEnd(10) + ' +' + c.added + '  ~' + c.changed + '  −' + c.resolved),
    )
  }
  const messages = [
    ...result.warnings,
    ...before.warnings.map((w) => 'Commit · ' + w),
    ...after.warnings.map((w) => 'Working tree · ' + w),
  ]
  if (messages.length) {
    lines.push('', ...messages.slice(0, 5).map((message) => p.warn('  ! ' + fit(message, width - 4))))
    if (messages.length > 5) lines.push(p.warn('  ! More warnings in --json.'))
  }
  const state = (f: PublicFinding) => (f.risk === 'safe' ? 'TEST' : 'REVIEW') + ' · ' + size(f.bytes)
  const location = (f: PublicFinding) => f.path + ':' + f.line
  let visible = 0
  function show(label: string, f: PublicFinding, old?: PublicFinding) {
    if (visible >= limit) return
    if (!visible) lines.push('')
    visible++
    const title = (label === 'RESOLVED' ? '' : f.id + '  ') + f.title
    const detail =
      (old ? state(old) + ' → ' : '') +
      state(f) +
      '  ' +
      (old && location(old) !== location(f) ? location(old) + ' → ' : '') +
      location(f)
    lines.push(
      '  ' +
        (label === 'NEW' ? p.warn : label === 'RESOLVED' ? p.accent : p.ink)(label.padEnd(10)) +
        fit(title, width - 12),
      '            ' + p.muted(fit(detail, width - 12)),
    )
  }
  for (const f of added) show('NEW', f)
  for (const pair of changed) show('CHANGED', pair.after, pair.before)
  for (const f of resolved) show('RESOLVED', f)
  const hidden = added.length + changed.length + resolved.length - visible
  if (hidden > 0) lines.push(p.muted('  +' + hidden + ' more. Use --limit or --json.'))
  return lines.join('\n') + '\n'
}
