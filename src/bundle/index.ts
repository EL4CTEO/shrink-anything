import { isDeepStrictEqual } from 'node:util'
import { discover } from '../discover.js'
import { bundleChanges, digest, fingerprint, indexOf, select } from '../edits.js'
import type { BuildMeasurement, Session, Verification, VerifyOptions } from '../model.js'
import { verifyBundle } from '../verify/index.js'
import { supplementalInputs } from '../verify/workspace.js'
import type { ImportCandidate } from './imports.js'

export interface BundleOptions extends VerifyOptions {
  measure: string
  exclude?: string[]
  expect?: string
  /** Explicitly commit the second verified result, with undo. Off by default. */
  write?: boolean
  /** Create a verified patch outside the project. Mutually exclusive with write. */
  patch?: string
}
export interface BundleReport {
  status: 'unchanged' | 'verified' | 'rejected' | 'unstable' | 'failed'
  fingerprint: string
  candidates: ImportCandidate[]
  skipped: { path: string; reason: string }[]
  warnings: string[]
  verification: Verification
  confirmation?: Verification
  /** Published only after two matching, independent measurement pairs. */
  measurement?: BuildMeasurement
  /** Positive means larger sources. Never combined with emitted savings. */
  sourceDeltaBytes?: number
  changedFiles?: number
  session?: Session
  patch?: string
}

/** Candidate code can be larger than its input. Scope this strictly to real
 * build measurements and keep ordinary source-only edits shrink-only. */
export async function optimizeBundle(root: string, options: BundleOptions): Promise<BundleReport> {
  if (options.write && options.patch !== undefined) throw new Error('Choose --write or --patch.')
  if (!options.measure) throw new Error('Choose a project-relative build output.')
  const config = {
    ...options,
    argv: [...options.argv],
    exclude: options.exclude?.slice(),
    minSaved: options.minSaved ?? 1,
    minGzipSaved: options.minGzipSaved ?? 0,
  }
  const { signal, onProgress } = config
  const { planImports } = await import('./imports.js')
  const { checkSyntax } = await import('../semantic/compiler.js')
  const inspect = async () => {
    signal?.throwIfAborted()
    const project = await discover(root, { exclude: config.exclude, signal })
    const plan = await planImports(project, signal)
    const token = digest(
      JSON.stringify([
        fingerprint(project),
        plan.candidates.map((c) => c.id),
        config.measure,
        config.minSaved,
        config.minGzipSaved,
        config.maxRuns,
        config.timeoutMs,
        config.exclude,
        config.argv,
      ]),
    )
    return { project, plan, token }
  }
  onProgress?.('Inspecting aggregate imports and installed ESM re-exports')
  const { project, plan, token } = await inspect()
  // Keep a 128-bit input prefix for inexpensive rejection before running any
  // check. Bind the other half to the exact *accepted* edits and both builds.
  // An environment change can select a different subset of the same candidates.
  const prefix = token.slice(0, 32)
  const receipt = (outcome: unknown) => prefix + digest(JSON.stringify([token, outcome])).slice(0, 32)
  if (
    config.expect !== undefined &&
    (!/^[a-f0-9]{64}$/.test(config.expect) || !config.expect.startsWith(prefix))
  )
    throw new Error('Bundle plan changed. Inspect a fresh run.')
  const { candidates, details, skipped } = plan
  if (candidates.length) {
    const issues = await checkSyntax(project, bundleChanges(project, candidates))
    if (issues.length)
      throw new Error('Import edits introduce compiler errors: ' + issues.slice(0, 5).join('\n'))
  }
  const supplement = supplementalInputs(project, signal)
  const verification = await verifyBundle(project, candidates, config, supplement)
  const report: BundleReport = {
    status: 'failed',
    fingerprint: receipt(null),
    candidates: details,
    skipped,
    warnings: [...project.warnings],
    verification,
  }
  if (!verification.baseline.ok) return report
  if (!candidates.length) return { ...report, status: 'unchanged' }
  const accepted = select(candidates, verification.accepted)
  if (!accepted.length) return { ...report, status: 'rejected' }
  onProgress?.('Rebuilding original and accepted selection independently to rule out unstable output')
  const confirmation = await verifyBundle(project, accepted, { ...config, maxRuns: 1 }, supplement)
  report.confirmation = confirmation
  const count = (v: Verification) =>
    v.trials.find((t) => t.check.ok && isDeepStrictEqual(t.ids, v.accepted))?.check.tests
  if (
    !confirmation.baseline.ok ||
    !confirmation.measurement?.saved ||
    !isDeepStrictEqual(confirmation.accepted, verification.accepted) ||
    !isDeepStrictEqual(confirmation.measurement, verification.measurement) ||
    confirmation.baseline.tests !== verification.baseline.tests ||
    count(confirmation) !== count(verification)
  ) {
    report.warnings.push('Independent builds or checks disagreed. No patch or project change was produced.')
    return { ...report, status: 'unstable' }
  }
  report.fingerprint = receipt([
    verification.accepted,
    confirmation.measurement,
    confirmation.baseline.tests,
    count(confirmation),
  ])
  if (config.expect !== undefined && report.fingerprint !== config.expect)
    throw new Error(
      'Bundle plan changed. The accepted changes, tests or build outputs differ from the reviewed run.',
    )
  const fresh = await inspect()
  if (fresh.token !== token || project.root !== fresh.project.root)
    throw new Error('Bundle inputs changed during verification. Rebuild before delivery.')
  await supplement.assertCurrent()
  const changes = bundleChanges(fresh.project, select(fresh.plan.candidates, verification.accepted))
  const files = indexOf(fresh.project)
  const delta = changes.reduce((sum, c) => sum + c.after!.length - files.get(c.path)!.bytes, 0)
  const measurement = confirmation.measurement
  signal?.throwIfAborted()
  if (config.patch !== undefined) {
    const { saveChangesPatch } = await import('../handoff.js')
    signal?.throwIfAborted()
    saveChangesPatch(config.patch, fresh.project, changes)
    report.patch = config.patch
  }
  if (config.write) {
    const { commit } = await import('../transaction/index.js')
    signal?.throwIfAborted()
    report.session = await commit(
      project.root,
      changes,
      'Verified imports in ' +
        changes.length +
        ' files. Build saved ' +
        measurement.saved!.bytes +
        ' raw bytes.',
    )
  }
  return { ...report, status: 'verified', measurement, sourceDeltaBytes: delta, changedFiles: changes.length }
}
