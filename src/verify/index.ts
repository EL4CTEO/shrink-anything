import { changesFor } from '../edits.js'
import type { CheckResult, Finding, Project, Verification, VerifyOptions } from '../model.js'
import { applyEphemeral } from '../transaction/index.js'
import { runCheck } from './run.js'
import { guardInputs, inCopy } from './workspace.js'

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
): Promise<Verification> {
  validate(options)
  const { signal, onProgress, maxRuns } = options
  signal?.throwIfAborted()
  if (new Set(ids(findings)).size !== findings.length) throw new Error('Duplicate finding IDs')
  // Fail before invoking user code if the input is not a valid, disjoint edit plan.
  if (findings.length) changesFor(project, findings)

  let minimum: number | undefined
  async function check(plan: Finding[]): Promise<CheckResult> {
    const changes = changesFor(project, plan)
    return inCopy(project, signal, async (cwd) => {
      const mutation = await guardInputs(cwd, project, changes, signal)
      if (changes.length) await applyEphemeral(cwd, changes)
      const result = await runCheck(cwd, project.root, options, project.inputRoot)
      if (!result.ok) return result
      const path = await mutation()
      if (path !== undefined) return { ...result, ok: false, reason: 'Check changed project input: ' + path }
      if (minimum !== undefined && (result.tests === undefined || result.tests < minimum)) {
        const reason =
          result.tests === undefined
            ? 'Check stopped reporting test counts'
            : `Passing test count fell from ${minimum} to ${result.tests}`
        return { ...result, ok: false, reason }
      }
      minimum = result.tests
      return result
    })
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
  return result
}
