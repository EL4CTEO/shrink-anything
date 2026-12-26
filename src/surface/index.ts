import { discover } from '../discover.js'
import { fingerprint, normalize } from '../edits.js'
import { summarize, type Analysis, type ScanOptions } from '../engine.js'

/** Separate, read-only analysis. It never reads or writes the scan cache. */
export async function surface(directory: string, options: ScanOptions = {}): Promise<Analysis> {
  const start = performance.now()
  options.progress?.('Reading project files')
  const project = await discover(directory, options)
  options.signal?.throwIfAborted()
  const include = !options.only || options.only.includes('code')
  const { trace } = await import('./trace.js')
  const findings = normalize(project, include ? await trace(project, options) : [])
  options.signal?.throwIfAborted()
  project.warnings = [...new Set(project.warnings)]
  return {
    mode: 'surface',
    project,
    summary: summarize(project, findings),
    findings,
    options,
    fingerprint: fingerprint(project),
    cached: false,
    elapsedMs: Math.round(performance.now() - start),
  }
}
