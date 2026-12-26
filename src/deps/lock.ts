import { posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Node } from 'jsonc-parser'
import { isRecord } from '../inventory/literals.js'
import type { Project } from '../model.js'
import { ensure, field, key, read, type Document, type Row } from './json.js'

export const sections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const
export type Section = (typeof sections)[number]

export interface Edge {
  name: string
  target: string
  section: Section
  optional?: boolean
}

export interface Package {
  data: Row
  node: Node
  edges: Edge[]
  // npm v2 also writes a pre-v7 dependency tree. Legacy children of a
  // workspace appear inside its link rather than beneath its real path.
  legacy?: Node
}

export interface Lock {
  doc: Document
  version: 2 | 3
  packages: Map<string, Package>
  owners: Map<string, Document>
  links: Map<string, string>
}

const invalid = 'The npm lock tree is incomplete, inconsistent or unsupported.'
const stale = 'The manifest and npm lock disagree. Regenerate the lock before pruning.'
const competing =
  /(?:^|\/)(?:npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|package-lock\.json)$/i
const reserved = /^(?:com\d|lpt\d|con|aux|nul|prn)(?:\.|$)/i
const namePattern = /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/
export const nameOf = (path: string) => ('/' + path).split('/node_modules/').at(-1)!

export function parentOf(path: string) {
  const i = path.lastIndexOf('/node_modules/')
  return i === -1 ? '' : path.slice(0, i)
}

function portable(path: string) {
  return path
    .split('/')
    .every((part) => /^@?[\w-][\w.-]*$/.test(part) && !part.endsWith('.') && !reserved.test(part))
}

export function manifestPath(path: string) {
  return (
    (path === 'package.json' || path.endsWith('/package.json')) &&
    portable(path) &&
    !path.split('/').includes('node_modules')
  )
}

// Lock data is untrusted. Do not normalize a path into something acceptable.
// A valid install has an optional workspace prefix and complete package names.
export function installPath(path: string) {
  const segments = ('/' + path).split('/node_modules/')
  return (
    path.length <= 2048 &&
    segments.length > 1 &&
    portable(path) &&
    segments.slice(1).every((name) => namePattern.test(name) && name !== 'node_modules')
  )
}

// Limit direct removals to common, stable numeric registry ranges. The npm
// solver remains authoritative; do not infer a match for a tag or protocol.
export function matches(spec: string, version: string) {
  const wanted = /^([~^]?)(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(spec)
  if (!/^\d+(?:\.\d+){0,2}$/.test(version)) return undefined
  if (!wanted) return spec === '*' ? true : undefined
  const actual = version.split('.').map(Number)
  const base = wanted
    .slice(2)
    .filter((n) => n !== undefined)
    .map(Number)
  if (actual.length < base.length || ![...actual, ...base].every(Number.isSafeInteger)) return false
  for (let i = 0; i < base.length; i++) {
    if (base[i] === actual[i]) continue
    if (actual[i] < base[i]) return false
    return (wanted[1] === '~' && i >= 2) || (wanted[1] === '^' && base.slice(0, i).some((part) => part > 0))
  }
  return true
}

function validateOwner(manifest: Row, row: Row) {
  const tool = isRecord(manifest.devEngines) ? manifest.devEngines.packageManager : undefined
  const managers = tool === undefined ? [] : Array.isArray(tool) ? tool : [tool]
  ensure(
    (manifest.packageManager === undefined ||
      (typeof manifest.packageManager === 'string' && manifest.packageManager.startsWith('npm@'))) &&
      managers.every((entry) => isRecord(entry) && entry.name === 'npm'),
    'This project uses another package manager.',
  )
  for (const section of sections)
    ensure(isDeepStrictEqual(manifest[section] ?? {}, row[section] ?? {}), stale)
  for (const name of ['name', 'version'])
    if (row[name] !== undefined) ensure(row[name] === manifest[name], stale)
  ensure(isDeepStrictEqual(manifest.workspaces, row.workspaces), stale)
}

function workspaces(
  project: Project,
  packages: Map<string, Package>,
  owners: Map<string, Document>,
  links: Map<string, string>,
) {
  const { workspaces } = owners.get('')!.data
  const globs = (isRecord(workspaces) ? workspaces.packages : workspaces) ?? []
  const unsupported =
    'Only workspace links to scanned manifests matching the root npm workspaces are supported.'
  ensure(
    Array.isArray(globs) &&
      globs.every((g) => typeof g === 'string' && g.length < 256 && /^[\w*./@-]+$/.test(g)),
    unsupported,
  )
  const member = (dir: string) => globs.some((glob) => posix.matchesGlob(dir, glob.replace(/\/$/, '')))
  for (const file of project.files) {
    if (!file.path.endsWith('/package.json')) continue
    const dir = posix.dirname(file.path)
    if (!member(dir)) continue
    const doc = read(file)
    const row = packages.get(dir)
    const link = links.get(dir)
    ensure(row && link && nameOf(link) === (doc.data.name ?? posix.basename(dir)), unsupported)
    validateOwner(doc.data, row.data)
    owners.set(dir, doc)
  }
  for (const path of links.keys()) ensure(owners.has(path), unsupported)
}

function legacyTree(lock: Lock, table: Node, rows: Row, base = '') {
  for (const prop of table.children ?? []) {
    const name = key(prop)
    const path = posix.join(base, 'node_modules', name)
    const pkg = lock.packages.get(path)
    const row = rows[name]
    ensure(namePattern.test(name) && pkg && isRecord(row) && !pkg.legacy, invalid)
    const legacy = prop.children![1]
    pkg.legacy = legacy
    const { data } = pkg
    const owner = data.link ? String(data.resolved) : path
    const current = lock.packages.get(owner)!.data
    const version = data.link
      ? 'file:' + owner
      : data.name && data.name !== name
        ? 'npm:' + data.name + '@' + data.version
        : data.version
    ensure(row.version === version, invalid)
    const expected = {
      ...(current.dependencies as Row),
      ...(current.optionalDependencies as Row),
      ...(data.link ? (current.devDependencies as Row) : {}),
    }
    ensure(isDeepStrictEqual(row.requires ?? {}, expected), invalid)
    if (row.dependencies !== undefined) {
      ensure(isRecord(row.dependencies), invalid)
      legacyTree(lock, field(legacy, 'dependencies'), row.dependencies, owner)
    }
  }
}

function resolve(packages: Map<string, Package>, base: string, name: string) {
  // Resolve the nearest physical install, including scoped packages, nested
  // copies and hoisted workspace dependencies. Never call require.resolve.
  for (let dir = base; ; dir = posix.dirname(dir)) {
    if (posix.basename(dir) !== 'node_modules') {
      const path = posix.join(dir, 'node_modules', name)
      if (packages.has(path)) return path
    }
    if (dir === '' || dir === '.') return
  }
}

function edges(lock: Lock) {
  const { packages, owners } = lock
  for (const [path, pkg] of packages) {
    const { data } = pkg
    if (!owners.has(path)) {
      ensure(installPath(path) && (data.link || typeof data.version === 'string'), invalid)
      if (lock.version === 2) ensure(pkg.legacy, invalid)
      const parent = packages.get(parentOf(path))
      ensure(parent && !parent.data.link, invalid)
    }
    const meta = data.peerDependenciesMeta ?? {}
    ensure(isRecord(meta), invalid)
    for (const section of sections) {
      if (section === 'devDependencies' && !owners.has(path)) continue
      const deps = data[section]
      if (deps === undefined) continue
      ensure(isRecord(deps), invalid)
      for (const [name, spec] of Object.entries(deps)) {
        ensure(namePattern.test(name) && typeof spec === 'string', invalid)
        const target = resolve(packages, path, name)
        const info = meta[name]
        const optional =
          section === 'optionalDependencies' ||
          (section === 'peerDependencies' && isRecord(info) && info.optional === true)
        ensure(target || optional, invalid)
        if (target) {
          const version = packages.get(target)!.data.version
          if (typeof version === 'string')
            ensure(matches(spec, version) !== false, owners.has(path) ? stale : invalid)
          pkg.edges.push({ target, name, section, optional })
        }
      }
    }
  }
}

export function readLock(project: Project): Lock {
  const file = project.files.find((f) => f.path === 'package-lock.json')
  ensure(file && !file.protected, 'The root npm lock is missing or protected.')
  ensure(
    !project.files.some((f) => f !== file && competing.test(f.path)),
    'Multiple locks or package managers require manual review.',
  )
  const manifest = project.files.find((f) => f.path === 'package.json')
  ensure(manifest, 'No root npm manifest was found.')
  const doc = read(file)
  const { lockfileVersion: version, packages: rows, dependencies } = doc.data
  ensure(version === 2 || version === 3, 'Only npm package-lock.json v2 and v3 are supported.')
  ensure(isRecord(rows) && isRecord(rows['']), invalid)
  const root = read(manifest)
  validateOwner(root.data, rows[''])
  const owners = new Map([['', root]])
  const packages = new Map<string, Package>()
  const links = new Map<string, string>()
  const paths = new Set<string>()
  for (const prop of field(doc.root, 'packages').children ?? []) {
    const path = key(prop)
    const data = rows[path]
    ensure(isRecord(data) && !paths.has(path.toLowerCase()), invalid)
    paths.add(path.toLowerCase())
    if (data.link) {
      const real = data.resolved
      ensure(
        data.link === true &&
          typeof real === 'string' &&
          portable(real) &&
          !links.has(real) &&
          path === 'node_modules/' + nameOf(path),
        invalid,
      )
      links.set(real, path)
    }
    packages.set(path, { data, node: prop.children![1], edges: [] })
  }
  workspaces(project, packages, owners, links)
  const lock = { doc, version, owners, packages, links } satisfies Lock
  if (version === 2) {
    ensure(isRecord(dependencies), invalid)
    legacyTree(lock, field(doc.root, 'dependencies'), dependencies)
  } else ensure(dependencies === undefined, invalid)
  edges(lock)
  return lock
}
