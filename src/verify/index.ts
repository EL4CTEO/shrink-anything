import { changesFor, bundleChanges } from '../edits.js'
import type { CheckResult, Finding, Project, Verification, VerifyOptions } from '../model.js'
import { applyEphemeral } from '../transaction/index.js'
import { runCheck } from './run.js'
import { guardInputs, inCopy, supplementalInputs } from './workspace.js'

function ids(findings: Finding[]) {
  return findings.map((finding) => finding.id)
}

function validate(options: VerifyOptions) {
  if (!options.argv[0]?.trim() || options.argv.some((arg) => arg.includes('\0'))) {
    throw new Error('Provide a check command with a nonempty executable and valid arguments')
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647) {
    throw new Error('Check timeout must be a positive 32-bit integer in milliseconds')
  }
  if (!Number.isSafeInteger(options.maxRuns) || options.maxRuns < 0) {
    throw new Error('Trial budget must be a nonnegative integer')
  }
}

/** Run only trusted commands. Checks retain the caller's OS permissions. */
export async function verify(
  project: Project,
  findings: Finding[],
  options: VerifyOptions,
  supplement: ReturnType<typeof supplementalInputs> = supplementalInputs(project, options.signal),
): Promise<Verification> {
  return verifyPlan(project, findings, options, changesFor, supplement)
}

export async function verifyBundle(
  project: Project,
  findings: Finding[],
  options: VerifyOptions,
  supplement: ReturnType<typeof supplementalInputs> = supplementalInputs(project, options.signal),
) {
  if (!options.measure || (options.minSaved ?? 0) < 1 || (options.minGzipSaved ?? -1) < 0)
    throw new Error('Bundle rewrites need measured raw savings and a gzip gate.')
  return verifyPlan(project, findings, options, bundleChanges, supplement)
}

async function verifyPlan(
  project: Project,
  findings: Finding[],
  options: VerifyOptions,
  materialize: typeof changesFor,
  supplement: ReturnType<typeof supplementalInputs>,
): Promise<Verification> {
  validate(options)
  const { signal, onProgress, maxRuns } = options
  signal?.throwIfAborted()
  if (new Set(ids(findings)).size !== findings.length) throw new Error('Duplicate finding IDs')
  // Fail before invoking user code if the input is not a valid, disjoint edit plan.
  if (findings.length) materialize(project, findings)
  const gate =
    options.measure !== undefined || options.minSaved !== undefined || options.minGzipSaved !== undefined
      ? await (await import('./measure.js')).buildGate(project, options)
      : undefined

  let minimum: number | undefined
  async function check(plan: Finding[]): Promise<CheckResult> {
    const changes = materialize(project, plan)
    return inCopy(
      project,
      signal,
      async (cwd) => {
        const mutation = await guardInputs(cwd, project, changes, signal, gate?.path, supplement)
        if (changes.length) await applyEphemeral(cwd, changes)
        if (plan.some((finding) => finding.rule === 'deps.npm-prune')) {
          const { pruneInstalledCopy } = await import('../deps/index.js')
          await pruneInstalledCopy(cwd, project, plan)
        }
        await gate?.ensureClean(cwd)
        const result: CheckResult = await runCheck(cwd, project.root, options, project.inputRoot)
        if (!result.ok) return result
        const path = await mutation()
        if (path !== undefined)
          return { ...result, ok: false, reason: 'Check changed project input: ' + path }
        if (minimum !== undefined && (result.tests === undefined || result.tests < minimum)) {
          const reason =
            result.tests === undefined
              ? 'Check stopped reporting test counts'
              : `Passing test count fell from ${minimum} to ${result.tests}`
          return { ...result, ok: false, reason }
        }
        if (gate) {
          try {
            result.build = await gate.read(cwd)
            const reason = gate.evaluate(result.build)
            if (reason) return { ...result, ok: false, reason }
          } catch (error) {
            signal?.throwIfAborted()
            return {
              ...result,
              ok: false,
              reason: 'Cannot measure build. ' + (error instanceof Error ? error.message : String(error)),
            }
          }
        }
        minimum = result.tests
        return result
      },
      gate?.path,
    )
  }

  onProgress?.('Running baseline in a private copy')
  const baseline = await check([])
  signal?.throwIfAborted()
  const result: Verification = { baseline, trials: [], accepted: [], rejected: [], skipped: [] }
  if (!baseline.ok) {
    result.skipped = ids(findings)
    onProgress?.('Baseline failed. ' + baseline.reason)
    return result
  }
  onProgress?.(
    baseline.tests === undefined
      ? 'Baseline passed. No test count recognized, so only exit status and file integrity can be checked.'
      : `Baseline passed with ${baseline.tests} passing test${baseline.tests === 1 ? '' : 's'}`,
  )

  // Try the full plan first. On failure bisect in priority order, retaining every
  // previously accepted edit in subsequent checks. A failed group alone is
  // insufficient evidence to reject any particular member.
  const accepted: Finding[] = []
  async function attempt(batch: Finding[], knownFailure = false): Promise<void> {
    signal?.throwIfAborted()
    if (!knownFailure) {
      if (result.trials.length >= maxRuns) {
        result.skipped = result.skipped.concat(ids(batch))
        return
      }
      const plan = accepted.concat(batch)
      const step = result.trials.length + 1
      onProgress?.(
        `Trial ${step}/${maxRuns} with ${plan.length} change${plan.length === 1 ? '' : 's'} in total`,
      )
      const trial = await check(plan)
      result.trials.push({ ids: ids(plan), check: trial })
      if (trial.ok) {
        for (const finding of batch) accepted.push(finding)
        onProgress?.(`Accepted ${batch.length} change${batch.length === 1 ? '' : 's'}`)
        return
      }
      onProgress?.('Trial failed. ' + trial.reason)
    }
    if (batch.length === 1) {
      result.rejected.push(batch[0].id)
      return
    }
    const mid = Math.ceil(batch.length / 2)
    const before = accepted.length
    await attempt(batch.slice(0, mid))
    // If the entire left half passed, adding the right half would recreate
    // the exact failing plan. Split it immediately without another check.
    await attempt(batch.slice(mid), accepted.length === before + mid)
  }
  if (findings.length) await attempt(findings)
  signal?.throwIfAborted()
  result.accepted = ids(accepted)
  if (accepted.length) await supplement.assertCurrent()
  if (gate?.measurement) result.measurement = gate.measurement
  return result
}
