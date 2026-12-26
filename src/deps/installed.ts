import { lstat, mkdir, readdir, realpath, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { changesFor, normalize } from '../edits.js'
import type { Project, Proposal } from '../model.js'
import { read } from '../transaction/files.js'
import { ensure } from './json.js'
import { installPath, manifestPath, nameOf } from './lock.js'

export interface DependencyPackage {
  name: string
  version: string
  /** Physical path in package-lock.json, relative to the project root. */
  path: string
  /** Bytes of regular installed files excluding child packages, or unknown. */
  installedBytes: number | null
}

export interface DependencyImpact {
  declarations: number
  packages: DependencyPackage[]
  /** Null unless all removed installations were measured. */
  installedBytes: number | null
  /** Sum across complete measurements only. */
  measuredBytes: number
  unmeasured: number
}

const parse = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ''))
const invalid = 'Invalid dependency change. Rescan the project.'

// Derive the exact set from the selected edits, including a verifier's subset.
// No reliance on display strings, semver guesses or untrusted package names.
function delta(project: Project, selected: Proposal[]) {
  const pruning = selected.filter((item) => item.rule === 'deps.npm-prune' && item.risk === 'safe')
  const findings = normalize(project, pruning)
  const ids = new Set(findings.map((item) => item.id))
  for (const item of pruning)
    if ('id' in item) ensure(typeof item.id === 'string' && ids.has(item.id), invalid)
  const changes = changesFor(project, findings)
  const packages: DependencyPackage[] = []
  let declarations = 0
  for (const change of changes) {
    const file = project.files.find((f) => f.path === change.path)
    ensure(file?.text && change.after, invalid)
    const before = parse(file.text)
    const after = parse(change.after.toString())
    if (change.path === 'package-lock.json') {
      for (const path of Object.keys(before.packages)) {
        if (Object.hasOwn(after.packages, path)) continue
        const row = before.packages[path]
        ensure(installPath(path) && !row.link && !row.bin && typeof row.version === 'string', invalid)
        packages.push({ path, name: nameOf(path), version: row.version, installedBytes: null })
      }
    } else {
      ensure(manifestPath(change.path), invalid)
      for (const field of ['dependencies', 'devDependencies'])
        for (const name of Object.keys(before[field] ?? {}))
          if (!Object.hasOwn(after[field] ?? {}, name)) declarations++
    }
  }
  ensure(!pruning.length || (declarations && packages.length), invalid)
  return { changes, packages, declarations }
}

const unsafe = 'Unverifiable dependency in the verification copy.'

async function existing(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

/** Refuse links at every path component, including scope and workspace folders. */
async function directory(root: string, path: string) {
  let dir = root
  for (const segment of path.split('/')) {
    dir = join(dir, segment)
    const stat = await existing(dir)
    if (!stat) return
    ensure(stat.isDirectory() && !stat.isSymbolicLink(), unsafe)
  }
  return dir
}

async function regular(file: string, max: number) {
  const info = await lstat(file)
  ensure(info.isFile() && info.nlink === 1 && info.size <= max, unsafe)
  const image = read(file)
  ensure(image && image.bytes.length === info.size, unsafe)
  return image.bytes
}

async function installed(root: string, pkg: DependencyPackage) {
  const dir = await directory(root, pkg.path)
  if (!dir) return
  const meta = parse((await regular(join(dir, 'package.json'), 1024 * 1024)).toString())
  ensure(meta.name === pkg.name && meta.version === pkg.version, unsafe)
  return { dir, meta }
}

async function measure(root: string, pkg: DependencyPackage) {
  const local = await installed(root, pkg)
  if (!local) return null
  const pending = [local.dir]
  let bytes = 0
  while (pending.length) {
    const dir = pending.pop()!
    const entries = await readdir(dir, { withFileTypes: true })
    for (let i = 0; i < entries.length; i += 16) {
      await Promise.all(
        entries.slice(i, i + 16).map(async (entry) => {
          if (entry.name === 'node_modules' && dir === local.dir) return
          const path = join(dir, entry.name)
          const stat = await lstat(path)
          if (stat.isDirectory()) pending.push(path)
          else {
            ensure(stat.isFile() && stat.nlink === 1, unsafe)
            bytes += stat.size
          }
        }),
      )
    }
  }
  return bytes
}

/** Read-only, local measurement. Never fetch, install or load a package. */
export async function dependencyImpact(project: Project, selected: Proposal[]): Promise<DependencyImpact> {
  const { declarations, packages } = delta(project, selected)
  for (let i = 0; !project.readBinary && i < packages.length; i += 4) {
    await Promise.all(
      packages.slice(i, i + 4).map(async (pkg) => {
        pkg.installedBytes = await measure(project.root, pkg).catch(() => null)
      }),
    )
  }
  const measuredBytes = packages.reduce((sum, pkg) => sum + (pkg.installedBytes ?? 0), 0)
  const unmeasured = packages.filter((pkg) => pkg.installedBytes === null).length
  return {
    declarations,
    packages,
    measuredBytes,
    unmeasured,
    installedBytes: unmeasured ? null : measuredBytes,
  }
}

function outside(base: string, path: string) {
  const part = relative(base, path)
  return part === '..' || part.startsWith('..' + sep) || isAbsolute(part)
}

/** Internal verifier helper. Only quarantine in an inCopy directory with the
 * exact proposed metadata already installed. No recursive deletion, package
 * execution, symlink traversal, .bin changes or writes to the checkout. */
export async function pruneInstalledCopy(copy: string, project: Project, selected: Proposal[]) {
  const { changes, packages } = delta(project, selected)
  if (!packages.length) return
  const [temp, source, cwd] = await Promise.all([realpath(tmpdir()), realpath(project.root), realpath(copy)])
  ensure(
    !relative(copy, cwd) &&
      !relative(temp, dirname(cwd)) &&
      /^shrink-[a-zA-Z0-9]{6}$/.test(basename(cwd)) &&
      outside(source, cwd) &&
      outside(cwd, source),
    'Expected a separate disposable verification copy.',
  )
  for (const change of changes) {
    const dir = dirname(change.path)
    const base = dir === '.' ? cwd : await directory(cwd, dir.replaceAll(sep, '/'))
    ensure(
      base && (await regular(join(base, basename(change.path)), change.after!.length)).equals(change.after!),
      invalid,
    )
  }
  const roots: string[] = []
  for (const pkg of packages) {
    const local = await installed(cwd, pkg)
    if (!local) continue
    const { bin, directories, scripts } = local.meta
    ensure(
      !bin && !directories?.bin && !scripts?.preinstall && !scripts?.install && !scripts?.postinstall,
      unsafe,
    )
    roots.push(local.dir)
  }
  if (!roots.length) return
  // Keep the quarantine under node_modules so test runners do not discover
  // third-party test files in the copied project's ordinary source tree.
  const hidden = join(cwd, '.shrink')
  const quarantine = join(hidden, 'node_modules')
  await mkdir(hidden, { mode: 0o700 })
  await mkdir(quarantine, { mode: 0o700 })
  // Do not let npm reuse its snapshot of the old installed tree.
  const modules = await directory(cwd, 'node_modules')
  if (modules) {
    const cache = join(modules, '.package-lock.json')
    const info = await existing(cache)
    if (info) {
      ensure(info.isFile() && info.nlink === 1, unsafe)
      await rename(cache, join(hidden, 'old-install.json'))
    }
  }
  for (const [i, path] of roots.entries()) {
    if (!roots.some((other) => path.startsWith(other + sep))) await rename(path, join(quarantine, String(i)))
  }
}
