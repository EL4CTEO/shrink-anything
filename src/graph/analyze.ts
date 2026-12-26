import { compare } from '../edits.js'
import type { Project, Proposal } from '../model.js'
import { inspect, withoutBom, type CompilerSession } from '../semantic/compiler.js'
import { unreachableGroups } from '../semantic/graph.js'
import { jsxFactories } from '../semantic/jsx.js'
import { collect } from './collect.js'
import { exportEdits } from './exports.js'
import type { Module } from './model.js'
import { createResolver, type Resolver } from './resolve.js'
import { discoverRoots } from './roots.js'
import type { GraphGroup, GraphOptions, GraphReport } from './types.js'

async function trace(graph: Resolver, options: GraphOptions, session: CompilerSession = inspect) {
  const sources = new Map<string, string>()
  for (const file of graph.files.values()) {
    if (file.file.text === null) file.scope.block('unreadable source', file.path)
    else sources.set(file.path, file.file.text)
  }
  if (!sources.size) return
  await session(sources, async (program, issues) => {
    const invalid = new Set(issues.map((issue) => issue.path))
    for (const name of invalid) graph.scopeOf(name).block('syntax or binding errors', name)
    const paths = [...sources.keys()].filter((name) => !invalid.has(name))
    for (let start = 0; start < paths.length; start += 32) {
      options.signal?.throwIfAborted()
      const batch = paths.slice(start, start + 32)
      const parsed = await Promise.all(batch.map((name) => program.getSourceFile(name)))
      for (const [i, name] of batch.entries()) {
        const source = parsed[i]
        const file = graph.files.get(name)!
        const text = sources.get(name)!
        if (!source || source.text !== withoutBom(text) || source.end !== source.text.length) {
          file.scope.block('unmatched source offsets', name)
          continue
        }
        collect(file, { path: name, source, bom: text.length - source.text.length }, graph)
      }
    }
  })
}

function retention(graph: Resolver, warnings: string[]) {
  for (const scope of graph.scopes.values()) {
    if (!scope.files.length) continue
    const location = scope.base === '.' ? 'the project root' : scope.base
    for (const [reason, from] of scope.blocks) {
      warnings.push('Graph withheld edits in ' + location + ' (' + reason + ' in ' + from + ').')
      for (const file of scope.files) file.keep(reason)
    }
    if (!scope.entries.size && !scope.blocks.size && scope.files.some((f) => !f.reasons.size)) {
      warnings.push('Graph found no application entry in ' + location + '. Add --entry <path>.')
      for (const file of scope.files) file.keep('No application entry')
    }
  }
}

function deletion(group: GraphGroup, roots: number, outgoing: number): Proposal {
  const [path, ...related] = group.paths
  const count = group.paths.length
  return {
    path,
    line: 1,
    kind: 'file',
    risk: 'safe',
    rule: 'graph.unreachable-module',
    title: count === 1 ? 'Unreachable module: ' + path : 'Unreachable group of ' + count + ' modules',
    evidence: [
      'No path from ' + roots + ' retained root(s). No retained module imports this group.',
      'No detected top-level initialization effects in these modules.',
      ...(count > 1
        ? ['All ' + count + ' files are one edit. Deleting a subset could strand an importer.']
        : []),
      ...(outgoing ? [outgoing + ' shared dependencies remain outside the deletion.'] : []),
      'Verify the entry set and any custom loaders or external consumers before applying.',
    ],
    ...(related.length ? { related: related.map((name) => ({ path: name, line: 1 })) } : {}),
    edits: group.paths.map((name) => ({ path: name, delete: true })),
  }
}

export async function analyze(project: Project, options: GraphOptions, session?: CompilerSession) {
  options.signal?.throwIfAborted()
  const warnings: string[] = []
  const graph = createResolver(project)
  discoverRoots(graph, project, options.entries ?? [])
  await trace(graph, options, session)
  options.signal?.throwIfAborted()
  const files = [...graph.files.values()].sort((a, b) => compare(a.path, b.path))
  if (project.warnings.some((warning) => /^(?:Skipped |Could not read )/.test(warning))) {
    warnings.push('Graph withheld edits because project discovery was incomplete.')
    for (const file of files) file.keep('Incomplete discovery')
  }
  retention(graph, warnings)

  const dependencies = new Map(files.map((file) => [file, file.dependencies]))
  const roots = new Set(files.filter((file) => file.reasons.size))
  let components = unreachableGroups(dependencies, roots)
  // Reachable modules may still have removable, inert exports. Only otherwise
  // unreachable initializers need an additional root and downstream traversal.
  let added = false
  for (const group of components)
    for (const file of group) {
      if (!file.effects) continue
      file.keep('Potential initialization effects')
      roots.add(file)
      added = true
    }
  if (added) components = unreachableGroups(dependencies, roots)
  const dead = new Set(components.flat())
  for (const file of dead) file.open = true

  const proposals: Proposal[] = []
  const groups: GraphGroup[] = []
  if (!options.only || options.only.includes('file')) {
    for (const component of components) {
      const group = {
        paths: component.map((file) => file.path),
        bytes: component.reduce((sum, file) => sum + file.file.bytes, 0),
      }
      const kept = new Set<Module>()
      for (const file of component)
        for (const target of file.dependencies) if (!dead.has(target)) kept.add(target)
      groups.push(group)
      proposals.push(deletion(group, roots.size, kept.size))
    }
  }
  const edits =
    !options.only || options.only.includes('code')
      ? exportEdits(files, warnings, jsxFactories(project))
      : { items: [], proposals: [] }
  proposals.push(...edits.proposals)
  const nodes = files.map((file) => ({
    path: file.path,
    bytes: file.file.bytes,
    protected: file.file.protected,
    reachable: !dead.has(file),
    reasons: [...file.reasons],
  }))
  const report: GraphReport = {
    modules: nodes.length,
    reachable: nodes.length - dead.size,
    roots: nodes.filter((n) => n.reasons.length).map(({ path, reasons }) => ({ path, reasons })),
    nodes,
    edges: files.flatMap((file) =>
      file.edges.sort((a, b) => a.line - b.line || compare(a.to, b.to) || compare(a.kind, b.kind)),
    ),
    groups,
    exports: edits.items,
    warnings: [...new Set([...project.warnings, ...warnings])],
  }
  options.signal?.throwIfAborted()
  return { proposals, report, warnings }
}
