import type { SourceFile } from '../model.js'
import type { ModuleFile } from '../semantic/edits.js'
import type { GraphEdge } from './types.js'

/** One package, or the tree outside any package. */
export class Scope {
  readonly base: string
  readonly files: Module[] = []
  readonly entries = new Set<Module>()
  readonly main = new Set<Module>()
  readonly subpaths = new Map<string, Set<Module>>()
  readonly blocks = new Map<string, string>()
  nuxt = false
  appRoutes = false
  declarations = false
  constructor(base: string) {
    this.base = base
  }

  block(kind: string, from: string) {
    if (!this.blocks.has(kind)) this.blocks.set(kind, from)
  }
}

export class Module {
  readonly file: SourceFile
  readonly path: string
  readonly scope: Scope
  readonly reasons = new Set<string>()
  readonly dependencies = new Set<Module>()
  readonly edges: GraphEdge[] = []
  readonly used = new Set<string>()
  readonly stars = new Set<Module>()
  readonly relays = new Map<number, Module>()
  parsed?: ModuleFile
  open = false
  effects = false

  constructor(file: SourceFile, scope: Scope) {
    this.file = file
    this.path = file.path
    this.scope = scope
    scope.files.push(this)
  }

  keep(reason: string, entry = false) {
    this.reasons.add(reason)
    this.open = true
    if (entry) this.scope.entries.add(this)
  }

  connect(target: Module, kind: string, line: number) {
    this.dependencies.add(target)
    this.edges.push({ from: this.path, to: target.path, line, kind })
  }
}
