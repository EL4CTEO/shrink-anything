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
  /** Historical Git snapshots must never read binaries from today's checkout. */
  readBinary?: (path: string) => Promise<Buffer>
  /** Original spelling for redirecting check arguments. Never used for writes. */
  inputRoot?: string
  files: SourceFile[]
  /** Fixed at discovery. Later analyzer warnings must not change the snapshot identity. */
  discoveryWarnings?: readonly string[]
  /** Warnings on incomplete discovery, etc. */
  warnings: string[]
}
export type Kind = 'code' | 'file' | 'dep' | 'asset' | 'duplicate' | 'simplify'
export type Edit =
  | { path: string; start: number; end: number; replacement: string }
  | { path: string; delete: true }
  | { path: string; binary: string }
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
  /** Exact edit distance on normalized tokens for a reported near-duplicate pair. */
  similarity?: { distance: number; leftTokens: number; rightTokens: number; percent: number }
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
  /** Files newly emitted by this check in the verification copy. */
  build?: BuildSample
}
export interface BuildSample {
  fingerprint: string
  kind: 'file' | 'directory'
  files: number
  bytes: number
  gzipBytes: number
}
export interface BuildMeasurement {
  path: string
  before: BuildSample
  after?: BuildSample
  saved?: Pick<BuildSample, 'files' | 'bytes' | 'gzipBytes'>
  minSaved: number
  minGzipSaved?: number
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
  measurement?: BuildMeasurement
}
export interface VerifyOptions {
  argv: string[]
  timeoutMs: number
  maxRuns: number
  signal?: AbortSignal
  onProgress?: (message: string) => void
  /** Require a fresh build output relative to each disposable copy. */
  measure?: string
  /** Minimum raw size reduction. Defaults to zero when measuring. */
  minSaved?: number
  /** Optional minimum reduction in the sum of independent gzip streams. */
  minGzipSaved?: number
}
