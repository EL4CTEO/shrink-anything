/**
 * Follow outgoing references from live code. In the remaining graph, even a
 * one-way reference couples two deletions: removing a helper by itself could
 * leave its caller with a dangling reference. Return weakly connected groups
 * in source order so each group can be applied independently.
 */
export function unreachableGroups<T extends object>(
  graph: ReadonlyMap<T, ReadonlySet<T>>,
  roots: ReadonlySet<T>,
): T[][] {
  const live = new Set(roots)
  const pending = [...live]
  while (pending.length) {
    const node = pending.pop()!
    for (const target of graph.get(node)!) {
      if (!live.has(target)) {
        live.add(target)
        pending.push(target)
      }
    }
  }

  const incoming = new Map<T, T[]>()
  for (const [node, edges] of graph) {
    if (live.has(node)) continue
    for (const target of edges) {
      if (live.has(target)) continue
      const callers = incoming.get(target)
      if (callers) callers.push(node)
      else incoming.set(target, [node])
    }
  }

  const membership = new Map<T, T[]>()
  const groups: T[][] = []
  for (const start of graph.keys()) {
    if (live.has(start)) continue
    if (!membership.has(start)) {
      const group: T[] = []
      groups.push(group)
      pending.push(start)
      while (pending.length) {
        const node = pending.pop()!
        if (live.has(node) || membership.has(node)) continue
        membership.set(node, group)
        for (const target of graph.get(node)!) pending.push(target)
        for (const caller of incoming.get(node) ?? []) pending.push(caller)
      }
    }
    membership.get(start)!.push(start)
  }
  return groups
}
