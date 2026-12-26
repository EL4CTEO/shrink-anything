import path from 'node:path/posix'
import { compare } from '../edits.js'
import type { GraphEdge, GraphExplanation, GraphReport } from './types.js'

export function entryPath(raw: string): string {
  const name = path.normalize(raw.replaceAll('\\', '/'))
  if (/^(?:\/|[a-z]:|\.\.(?:\/|$))/i.test(name) || !raw || /[\0\r\n]/.test(raw))
    throw new Error('Expected a project-relative module path.')
  return name
}

/** Search backwards once for all importers and the closest protecting root. */
export function explainGraph(report: GraphReport, file: string): GraphExplanation {
  const name = entryPath(file)
  const node = report.nodes.find((item) => item.path === name)
  if (!node) throw new Error('Unknown graph module: ' + name)
  const roots = new Map(report.roots.map((root) => [root.path, root]))
  const incoming = new Map<string, GraphEdge[]>()
  const imports: GraphEdge[] = []
  for (const edge of report.edges) {
    if (edge.from === name) imports.push(edge)
    const list = incoming.get(edge.to)
    if (list) list.push(edge)
    else incoming.set(edge.to, [edge])
  }
  const queue = [name]
  const next = new Map<string, GraphEdge>()
  let root = roots.get(name)
  for (const item of queue) {
    for (const edge of incoming.get(item) ?? []) {
      if (edge.from === name || next.has(edge.from)) continue
      next.set(edge.from, edge)
      queue.push(edge.from)
      root ??= roots.get(edge.from)
    }
  }
  const chain: GraphEdge[] = []
  if (root) {
    for (let at = root.path; at !== name;) {
      const edge = next.get(at)!
      chain.push(edge)
      at = edge.to
    }
  }
  const group = report.groups.find((item) => item.paths.includes(name))
  return {
    path: name,
    reachable: node.reachable,
    ...(root ? { root } : {}),
    chain,
    dependents: [...next.keys()].sort(compare),
    imports,
    ...(group ? { group } : {}),
  }
}
