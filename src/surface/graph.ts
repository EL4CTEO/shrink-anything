import type { Location, Proposal } from '../model.js'
import { unreachableGroups } from '../semantic/graph.js'

/** An explicit export or a name requested through a star re-export. */
interface Binding {
  file: SurfaceModule
  name: string
  line?: number
  target?: Binding
  used: boolean
  mentions: number
}

export class SurfaceModule {
  readonly bindings = new Map<string, Binding>()
  readonly stars = new Set<SurfaceModule>()
  readonly consumers = new Set<string>()
  effects = 0
  open = false

  readonly path: string
  constructor(path: string) {
    this.path = path
  }

  binding(name: string): Binding {
    let binding = this.bindings.get(name)
    if (!binding) {
      binding = { file: this, name, used: false, mentions: 0 }
      this.bindings.set(name, binding)
    }
    return binding
  }

  expose(name: string, line: number, target?: Binding) {
    const binding = this.binding(name)
    // Merged declarations and overloads need a separate contract review.
    if (binding.line || !name || /[\p{Cc}\p{Cf}]/u.test(name)) {
      binding.used = true
      if (target) target.used = true
      return
    }
    binding.line = line
    binding.target = target
  }
}

function proposal(group: Binding[]): Proposal[] {
  const visible = group.filter((item) => item.line)
  if (!visible.length) return []
  const origins = visible.filter((item) => !item.target)
  // Two star providers with the same name can denote different symbols.
  if (origins.length > 1) return []
  const first = origins[0] ?? visible[0]
  const location = ({ file, line, name }: Binding): Location => ({ path: file.path, line: line!, name })
  const related = visible.filter((item) => item !== first).map(location)
  const { consumers, effects } = first.file
  const [example] = consumers
  const evidence = [
    consumers.size === 1
      ? `${example} references this module. No consumer or public entrypoint was traced to this export.`
      : `${consumers.size} files reference this module, including ${example}. No consumer or public entrypoint was traced to this export.`,
  ]
  if (first.mentions > 1)
    evidence.push(
      `The identifier ${first.name} appears ${first.mentions} times in this module. Local uses may still need the declaration.`,
    )
  if (related.length)
    evidence.push(
      `This export has ${related.length} linked re-export${related.length === 1 ? '' : 's'}. Review the names together.`,
    )
  if (effects)
    evidence.push(
      `Found ${effects} side-effect-only import${effects === 1 ? '' : 's'}. Preserve module initialization.`,
    )
  evidence.push(
    'Check external callers, type declarations and framework hooks before changing visibility. Preserve local behavior.',
  )
  return [
    {
      ...location(first),
      ...(related.length ? { related } : {}),
      rule: 'ts.unused-export',
      kind: 'code',
      risk: 'review',
      title: `No observed consumer for export ${first.name}`,
      bytes: 0,
      evidence,
    },
  ]
}

/** Edges lead from each exported name to the binding it forwards. Public
 * stars expose every named export except default. For private stars only
 * requested names need edges, even through a chain or cycle of barrels. */
export function findings(files: SurfaceModule[], warnings: string[]): Proposal[] {
  const publicNames = new Set<SurfaceModule>()
  for (const file of files) {
    if (!file.consumers.size) file.open = true
    if (file.open) publicNames.add(file)
  }
  for (const file of publicNames) for (const source of file.stars) publicNames.add(source)

  const graph = new Map<Binding, Set<Binding>>()
  const roots = new Set<Binding>()
  for (const file of files) for (const binding of file.bindings.values()) graph.set(binding, new Set())
  let edges = 0
  for (const [binding, targets] of graph) {
    const { file, name, used, target, line } = binding
    if (used || file.open || (name !== 'default' && publicNames.has(file))) roots.add(binding)
    if (target) targets.add(target)
    if (line || name === 'default') continue
    for (const star of file.stars) {
      if (++edges > 250_000) {
        warnings.push('Surface skipped this project because its star re-exports exceeded the tracing budget.')
        return []
      }
      const source = star.binding(name)
      targets.add(source)
      if (!graph.has(source)) graph.set(source, new Set())
    }
  }
  return unreachableGroups(graph, roots).flatMap(proposal)
}
