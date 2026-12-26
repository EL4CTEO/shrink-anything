import { Group } from './json.js'
import { nameOf, parentOf, type Edge, type Lock } from './lock.js'
import { protect, type Usage } from './usage.js'

// Each package can be reachable in several ways, e.g. a development-only
// path and an optional production path. Track them separately so removing
// the last production path cannot accidentally leave stale npm install flags.
const flags = { dependencies: 0, devDependencies: 1, optionalDependencies: 2, peerDependencies: 4 }
const flag = (edge: Edge) => flags[edge.section] | (edge.optional ? flags.optionalDependencies : 0)
function trace(lock: Lock, cut: Set<Edge>, extra: string[] = []) {
  const reached = new Map<string, Set<number>>()
  const queue: [string, number][] = []
  function add(path: string, via: number) {
    const labels = reached.get(path) ?? new Set<number>()
    if (labels.has(via)) return
    labels.add(via)
    reached.set(path, labels)
    queue.push([path, via])
  }
  for (const root of lock.owners.keys()) add(root, 0)
  for (const link of lock.links.values()) add(link, 0)
  for (const path of extra) add(path, 7)
  for (const [path, via] of queue) {
    for (const edge of lock.packages.get(path)!.edges) {
      if (!cut.has(edge)) add(edge.target, via | flag(edge))
    }
  }
  return reached
}

/** A cut may orphan a cycle or several packages shared only by candidates.
 * Keep such cuts atomic, preserving every package reachable from survivors
 * and every pre-existing orphan (including its own outgoing references). */
export function pruningGroups(lock: Lock, use: Usage, cut: Set<Edge>) {
  const before = trace(lock, new Set())
  const orphans = [...lock.packages.keys()].filter((path) => !before.has(path))
  // A protected child keeps its ancestors. A sibling that merely shares
  // some of their other children can still be removed independently.
  const initial = trace(lock, cut, orphans)
  const parents = new Map<string, string[]>()
  const reasons = new Map<string, string>()
  for (const [path, pkg] of lock.packages) {
    if (initial.has(path)) continue
    const reason = protect(path, pkg.data, use)
    if (reason) reasons.set(path, reason)
    for (const { target } of pkg.edges) {
      const list = parents.get(target) ?? []
      list.push(path)
      parents.set(target, list)
    }
  }
  for (const [path, reason] of reasons)
    for (const parent of parents.get(path) ?? []) if (!reasons.has(parent)) reasons.set(parent, reason)
  const allowed = new Set([...cut].filter((edge) => !reasons.has(edge.target)))
  const kept = allowed.size === cut.size ? initial : trace(lock, allowed, orphans)
  const removed = new Map<string, Group>()
  for (const path of before.keys()) if (!kept.has(path)) removed.set(path, new Group())
  for (const [path, group] of removed) {
    const parent = removed.get(parentOf(path))
    if (parent) group.join(parent)
    for (const { target } of lock.packages.get(path)!.edges) {
      const other = removed.get(target)
      if (other) group.join(other)
    }
  }

  const blocked = new Map<Group, string>()
  for (const [path, pkg] of lock.packages) {
    const group = removed.get(path)?.root()
    if (!group) {
      const parent = removed.get(parentOf(path))
      if (parent) blocked.set(parent.root(), 'The install contains retained nested packages.')
      continue
    }
    for (const edge of pkg.edges) {
      const remaining = kept.get(edge.target)
      if (!remaining) continue
      for (const label of before.get(path)!) {
        const via = label | flag(edge)
        if (![...remaining].some((other) => (other & via) === other)) {
          blocked.set(
            group,
            'Removing this dependency could change the install flags for ' + nameOf(edge.target) + '.',
          )
        }
      }
    }
  }
  return { removed, blocked, reasons }
}
