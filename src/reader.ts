import { discover } from './discover.js'
import { profile, profileKey } from './scope.js'
import { fingerprint } from './edits.js'
import { analyze, summarize, type Analysis, type ScanOptions } from './engine.js'
import type { Finding } from './model.js'

interface Snapshot {
  key: string
  findings: Finding[]
  warnings: string[]
}

/** One in-memory result per inspection reader. Never retain files, source text
 * or request signals. Verification must use a fresh engine scan. */
export function createReader(root: string, scope: ScanOptions): (signal?: AbortSignal) => Promise<Analysis> {
  let last: Snapshot | undefined
  return async (signal) => {
    const start = performance.now()
    signal?.throwIfAborted()
    const options = { only: scope.only?.slice(), exclude: scope.exclude?.slice(), ...profile(scope), signal }
    const project = await discover(root, options)
    signal?.throwIfAborted()
    const hash = fingerprint(project)
    // Discovery warnings can change without a file change. Capture them before
    // analysis adds its own warnings, which belong to the result only.
    const key = JSON.stringify([
      project.root,
      hash,
      project.warnings,
      options.only,
      options.exclude,
      profileKey(options),
    ])
    const hit = last?.key === key ? last : undefined
    const findings = hit ? structuredClone(hit.findings) : await analyze(project, options)
    signal?.throwIfAborted()
    project.warnings = hit ? [...hit.warnings] : [...new Set(project.warnings)]
    const summary = summarize(project, findings)
    if (!hit) last = { key, findings: structuredClone(findings), warnings: [...project.warnings] }
    return {
      project,
      fingerprint: hash,
      findings,
      summary,
      options,
      cached: !!hit,
      elapsedMs: Math.round(performance.now() - start),
    }
  }
}
