import type { Kind } from '../model.js'

export interface GraphOptions {
  /** Literal project-relative files, in addition to discovered roots. */
  entries?: readonly string[]
  signal?: AbortSignal
  only?: readonly Kind[]
}

export interface GraphRoot {
  path: string
  reasons: string[]
}

export interface GraphNode extends GraphRoot {
  bytes: number
  protected: boolean
  reachable: boolean
}

export interface GraphEdge {
  from: string
  to: string
  kind: string
  line: number
}

/** One atomic deletion, including cycles and private dependencies. */
export interface GraphGroup {
  paths: string[]
  bytes: number
}

export interface GraphExport {
  path: string
  line: number
  name: string
  action: 'remove' | 'unexport'
  bytes: number
}

/** JSON-safe project data. No edits, absolute paths or source text. */
export interface GraphReport {
  modules: number
  reachable: number
  roots: GraphRoot[]
  nodes: GraphNode[]
  edges: GraphEdge[]
  groups: GraphGroup[]
  exports: GraphExport[]
  warnings: string[]
}

export interface GraphExplanation {
  path: string
  reachable: boolean
  root?: GraphRoot
  /** One shortest path from a root, in import order. */
  chain: GraphEdge[]
  /** All transitive importers, excluding the subject itself. */
  dependents: string[]
  imports: GraphEdge[]
  group?: GraphGroup
}
