/** All paths are project-relative, slash-separated. Edit offsets are UTF-16 indices, end exclusive. */
export interface SourceFile {
  path: string
  /** Exact UTF-8 content incl BOM. Null for binary, oversized or non-UTF8. */
  text: string | null
  bytes: number
  /** sha256, lowercase hex */
  hash: string
  /** Keep as reference evidence, never edit or report as a target. */
  protected: boolean
  /** Lowercase extension with dot. */
  ext: string
}
export interface Project {
  root: string
  /** Original spelling for redirecting check arguments. Never used for writes. */
  inputRoot?: string
  files: SourceFile[]
  /** Warnings on incomplete discovery, etc. */
  warnings: string[]
}
export type Kind = 'code' | 'file' | 'dep' | 'asset' | 'duplicate' | 'simplify'
export type Edit =
  { path: string; start: number; end: number; replacement: string } | { path: string; delete: true }
export interface Location {
  path: string
  line: number
  name?: string
}
export interface Proposal extends Location {
  /** Stable machine-readable name, e.g. ts.unreachable-group */
  rule: string
  kind: Kind
  risk: 'safe' | 'review'
  title: string
  evidence: string[]
  related?: Location[]
  /** Estimate of bytes removable; optional for ranged edits. */
  bytes?: number
  edits?: Edit[]
}
export interface Finding extends Proposal {
  id: string
  bytes: number
}
export type Analyzer = (project: Project) => Proposal[] | Promise<Proposal[]>
/** A precondition and desired contents. Deletion is null. */
export interface Change {
  path: string
  hash: string
  after: Buffer | null
}
export interface Session {
  id: string
  createdAt: string
  paths: string[]
  summary: string
}
export interface CheckResult {
  ok: boolean
  code: number | null
  tests?: number
  durationMs: number
  /** Short, bounded tail for user diagnostics. */
  output: string
  reason?: string
}
export interface Trial {
  ids: string[]
  check: CheckResult
}
export interface Verification {
  baseline: CheckResult
  trials: Trial[]
  accepted: string[]
  rejected: string[]
  skipped: string[]
}
export interface VerifyOptions {
  argv: string[]
  timeoutMs: number
  maxRuns: number
  signal?: AbortSignal
  onProgress?: (message: string) => void
}
