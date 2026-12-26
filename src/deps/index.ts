import { posix } from 'node:path'
import { analyzeNpm } from '../inventory/npm.js'
import type { Project, Proposal } from '../model.js'
import { pruningGroups } from './graph.js'
import { Changes, ensure, field, Group, Review, type Document } from './json.js'
import { matches, nameOf, parentOf, readLock, type Edge, type Lock } from './lock.js'
import { usage, type Usage } from './usage.js'

export { dependencyImpact, pruneInstalledCopy } from './installed.js'
export type { DependencyImpact, DependencyPackage } from './installed.js'

interface Declaration {
  item: Proposal
  dir: string
  manifest: Document
  edge: Edge
}

function declaration(lock: Lock, use: Usage, item: Proposal): Declaration | string {
  const dir = item.path === 'package.json' ? '' : posix.dirname(item.path)
  const manifest = lock.owners.get(dir)
  if (!manifest || manifest.file.protected) return 'This manifest is outside the editable npm workspace.'
  const { data } = manifest
  if (data.private !== true) return 'Published packages can supply dependencies to consumers.'
  if (data.bundleDependencies === true || data.bundledDependencies === true)
    return 'This package bundles its dependencies.'
  if (!use.sources.has(dir)) return 'No readable JavaScript or TypeScript consumers were found.'
  const edges = lock.packages.get(dir)!.edges.filter((edge) => edge.name === item.name)
  const edge = edges[0]
  if (edges.length !== 1 || (edge.section !== 'dependencies' && edge.section !== 'devDependencies'))
    return 'This declaration has additional install requirements.'
  const spec = (data[edge.section] as Record<string, string>)[edge.name]
  const version = lock.packages.get(edge.target)!.data.version
  if (typeof version !== 'string' || !matches(spec, version))
    return 'Cannot confirm a direct numeric npm range against its locked version.'
  return { dir, manifest, item, edge }
}

function editDeclaration(changes: Changes, lock: Lock, group: Group, { manifest, dir, edge }: Declaration) {
  const { section, name } = edge
  changes.drop(manifest, field(manifest.root, section), name, group)
  changes.drop(lock.doc, field(lock.packages.get(dir)!.node, section), name, group)
  if (dir && lock.version === 2) {
    const link = lock.packages.get(lock.links.get(dir)!)!
    changes.drop(lock.doc, field(link.legacy!, 'requires'), name, group)
  }
}

function partition<T>(items: [Group, T][]) {
  const groups = new Map<Group, T[]>()
  for (const [group, item] of items) {
    const root = group.root()
    const list = groups.get(root) ?? []
    list.push(item)
    groups.set(root, list)
  }
  return groups
}

function lockLines(lock: Lock, declarations: [Group, Declaration][]) {
  const paths = new Set(declarations.map(([, item]) => item.edge.target))
  const lines = new Map<string, number>()
  let cursor = 0,
    line = 1
  for (const [path, { node }] of lock.packages) {
    if (!paths.has(path)) continue
    while (cursor < node.parent!.offset) if (lock.doc.file.text![cursor++] === '\n') line++
    lines.set(path, line)
  }
  return lines
}

function plan(lock: Lock, use: Usage, npm: Proposal[], defer: (item: Proposal, reason: string) => void) {
  const candidates: Declaration[] = []
  for (const item of npm) {
    const result = declaration(lock, use, item)
    if (typeof result === 'string') defer(item, result)
    else candidates.push(result)
  }
  if (!candidates.length) return []

  const { removed, blocked, reasons } = pruningGroups(lock, use, new Set(candidates.map((c) => c.edge)))
  const changes = new Changes()
  const accepted: [Group, Declaration][] = []
  for (const candidate of candidates) {
    const group = removed.get(candidate.edge.target)?.root()
    if (!group) {
      defer(
        candidate.item,
        reasons.get(candidate.edge.target) ??
          'Another dependency still needs this install. No package savings proven.',
      )
      continue
    }
    const reason = blocked.get(group)
    if (reason) defer(candidate.item, reason)
    else {
      accepted.push([group, candidate])
      editDeclaration(changes, lock, group, candidate)
    }
  }
  const packages = field(lock.doc.root, 'packages')
  const rows: [Group, string][] = []
  for (const [path, group] of removed) {
    if (blocked.has(group.root())) continue
    rows.push([group, path])
    changes.drop(lock.doc, packages, path, group)
    if (lock.version === 2 && !removed.has(parentOf(path))) {
      const legacy = lock.packages.get(path)!.legacy!
      changes.drop(lock.doc, legacy.parent!.parent!, nameOf(path), group)
    }
  }

  const result: Proposal[] = []
  const groups = changes.edits() // resolves punctuation dependencies before partitioning
  const declarations = partition(accepted),
    instances = partition(rows)
  const lines = lockLines(lock, accepted)
  for (const [group, edits] of groups) {
    const members = declarations.get(group)
    const packages = instances.get(group)
    ensure(members && packages, 'Could not pair every declaration with its removed lock entries.')
    const [{ item }] = members
    const names = new Set(members.map(({ edge }) => edge.name))
    const name = [...names].join(', ')
    const count = packages.length
    const direct = new Set(members.map(({ edge }) => edge.target))
    const transitive = count - direct.size
    const sample = packages
      .slice(0, 6)
      .map((path) => nameOf(path) + '@' + lock.packages.get(path)!.data.version)
    result.push({
      rule: 'deps.npm-prune',
      kind: 'dep',
      risk: 'safe',
      path: item.path,
      line: item.line,
      name,
      edits,
      title: 'Remove unused npm ' + (names.size > 1 ? 'dependencies ' : 'dependency ') + name,
      related: [
        ...members.slice(1).map(({ item: { path, line, name } }) => ({ path, line, name })),
        ...[...direct].map((path) => ({ path: lock.doc.file.path, line: lines.get(path)!, name: path })),
      ],
      evidence: [
        'No references found in scanned sources, configuration, scripts or protected files across the project.',
        'Prune ' +
          count +
          ' locked package instance' +
          (count === 1 ? '' : 's') +
          ' (' +
          transitive +
          ' transitive). ' +
          sample.join(', ') +
          (count > sample.length ? ', …' : '.'),
        'Update private manifests and package-lock.json v' +
          lock.version +
          ' together. Finding bytes cover edited files only.',
      ],
    })
  }
  return result
}

/** Pure snapshot analysis. Pass only inventory.unused-npm proposals if
 * inventory has already run. Other package managers remain review-only. */
export function analyzeDependencies(project: Project, npm = analyzeNpm(project)): Proposal[] {
  if (!npm.length) return []
  const review = (item: Proposal, reason: string): Proposal => {
    const { edits: _, ...rest } = item
    return { ...rest, risk: 'review', evidence: [...item.evidence.slice(0, 2), reason] }
  }
  try {
    ensure(!project.warnings.length, 'The project scan was incomplete.')
    ensure(
      project.files.some((f) => f.path === 'package-lock.json'),
      'Dependency pruning needs a readable root package-lock.json v2 or v3.',
    )
    const lock = readLock(project)
    const deferred: Proposal[] = []
    const safe = plan(lock, usage(project, lock), npm, (item, reason) => deferred.push(review(item, reason)))
    return [...safe, ...deferred]
  } catch (error) {
    if (!(error instanceof Review)) throw error
    return npm.map((item) => review(item, error.message))
  }
}
