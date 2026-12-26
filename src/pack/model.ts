export const packReviewKinds = ['tests', 'benchmarks', 'examples', 'docs'] as const
export type PackReviewKind = (typeof packReviewKinds)[number]

export interface PackOptions {
  /** Additional kinds of published files to consider. Exclusions only affect a disposable copy. */
  review?: readonly PackReviewKind[]
  /** Per npm invocation. */
  timeoutMs?: number
  signal?: AbortSignal
}

export interface PackSize {
  files: number
  /** Sum of unpacked file sizes. */
  bytes: number
  /** Actual npm .tgz length, including tar headers. */
  gzipBytes: number
}

export interface PackFile {
  path: string
  bytes: number
  mode: number
  category: string
  action: 'keep' | 'review' | 'exclude'
  reason: string
  /** Present only for a retained manifest whose size changes. */
  afterBytes?: number
}

export interface PackGroup {
  category: string
  action: PackFile['action']
  files: number
  bytes: number
}

export interface PackReport {
  name: string
  version: string
  npmVersion: string
  status: 'proposed' | 'unchanged' | 'blocked'
  before: PackSize
  after: PackSize
  saved: PackSize
  beforeIntegrity: string
  afterIntegrity: string
  /** Baseline inventory. The proposal keeps every entry except those marked exclude. */
  files: PackFile[]
  groups: PackGroup[]
  warnings: string[]
  patch: string
  target?: '.npmignore' | 'package.json'
}

export interface Archive {
  size: PackSize
  integrity: string
  files: Pick<PackFile, 'path' | 'bytes' | 'mode'>[]
}
