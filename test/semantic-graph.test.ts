import * as fc from 'fast-check'
import { expect, it } from 'vitest'
import { unreachableGroups } from '../src/semantic/graph.js'

it('partitions dead dependencies without leaving dangling references', () => {
  const arc = fc.tuple(fc.nat(8), fc.nat(8))
  fc.assert(
    fc.property(fc.array(arc), fc.array(fc.nat(8)), (arcs, entries) => {
      const nodes = Array.from({ length: 9 }, (_, id) => ({ id }))
      const graph = new Map(nodes.map((node) => [node, new Set<typeof node>()]))
      for (const [a, b] of arcs) graph.get(nodes[a])!.add(nodes[b])
      const roots = new Set(entries.map((i) => nodes[i]))
      const groups = unreachableGroups(graph, roots)
      const live = new Set(entries)
      // Reference implementation: at most V rounds of relaxing all edges.
      for (let i = 0; i < nodes.length; i++) {
        for (const [a, b] of arcs) if (live.has(a)) live.add(b)
      }
      const removed = groups
        .flat()
        .map((n) => n.id)
        .sort((a, b) => a - b)
      expect(removed).toEqual(nodes.filter((n) => !live.has(n.id)).map((n) => n.id))
      for (const group of groups) {
        expect(group).toEqual([...group].sort((a, b) => a.id - b.id))
        for (const [a, b] of arcs) if (group.includes(nodes[b])) expect(group).toContain(nodes[a])
      }
    }),
    { seed: 1981, numRuns: 100 },
  )
})

it('walks deep call chains without recursive stack growth', () => {
  const nodes = Array.from({ length: 20000 }, () => ({}))
  const graph = new Map(nodes.map((node, i) => [node, new Set(i ? [nodes[i - 1]] : [])]))
  expect(unreachableGroups(graph, new Set())[0]).toHaveLength(nodes.length)
  expect(unreachableGroups(graph, new Set([nodes.at(-1)!]))).toEqual([])
})
