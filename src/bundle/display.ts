import { clean, fit, heading, size, type Palette } from '../display.js'
import type { BundleReport } from './index.js'

// Show that a reduction is nonzero and that some output remains, even if
// rounding the percentage to one decimal place would hide that distinction.
export function reductionPercent(saved: number, before: number) {
  const rounded = ((100 * saved) / before).toFixed(1)
  if (saved > 0 && rounded === '0.0') return '<0.1%'
  if (saved < before && rounded === '100.0') return '>99.9%'
  return rounded + '%'
}

export function bundleVerdict(result: BundleReport, p: Palette) {
  const { status, measurement, verification, session, sourceDeltaBytes, patch } = result
  const lines = [
    '',
    heading(p) + '    ' + p.bold('Bundle'),
    '',
    status === 'verified'
      ? p.accent(
          verification.baseline.tests === undefined
            ? '  Verified twice · corresponding build outputs matched'
            : '  Verified twice · corresponding outputs and test counts matched',
        )
      : status === 'failed'
        ? p.bad('  Baseline failed. ' + clean(verification.baseline.reason ?? ''))
        : status === 'unchanged'
          ? '  No supported import rewrite in this scope.'
          : status === 'unstable'
            ? p.warn('  Build or check results varied. No confirmed savings.')
            : p.warn('  No proposal cleared the build and check gates.'),
  ]
  if (status === 'verified' && measurement?.after && measurement.saved) {
    for (const key of ['bytes', 'gzipBytes'] as const) {
      const n = measurement.saved[key]
      const percent = reductionPercent(n, measurement.before[key])
      lines.push(
        '  ' +
          (key === 'bytes' ? 'Raw   ' : 'Gzip  ') +
          size(measurement.before[key]).padStart(10) +
          ' → ' +
          size(measurement.after[key]).padStart(10) +
          '   ' +
          p.accent(n ? '−' + size(n) + '  (' + percent + ')' : 'unchanged'),
      )
    }
    const delta = sourceDeltaBytes!
    lines.push(
      '',
      '  ' +
        result.changedFiles +
        ' source file(s)   ·   ' +
        (delta < 0 ? '−' : delta ? '+' : '') +
        size(Math.abs(delta)) +
        ' in source',
    )
  } else if (verification.baseline.build) {
    lines.push(
      '  Baseline   ' +
        size(verification.baseline.build.bytes) +
        ' raw   ·   ' +
        size(verification.baseline.build.gzipBytes) +
        ' gzip',
    )
  }
  for (const candidate of result.candidates) {
    lines.push(
      '',
      '  ' +
        p.bold(clean(candidate.name)) +
        '   ' +
        candidate.files.length +
        ' file(s)   ·   ' +
        (verification.accepted.includes(candidate.id) && status === 'verified' ? 'verified' : 'not applied'),
    )
    for (const file of candidate.files.slice(0, 5))
      lines.push('    ' + fit(file.path + ':' + file.line + '  ·  ' + file.members.join(', '), 90))
  }
  if (verification.baseline.tests === undefined && verification.baseline.ok)
    lines.push(p.warn('  No test count recognized. Verify runtime behavior with your own checks.'))
  else if (verification.baseline.tests)
    lines.push('  Baseline   ' + verification.baseline.tests + ' passing tests')
  if (result.skipped.length)
    lines.push('  ' + result.skipped.length + ' file(s) skipped. See --json for reasons.')
  for (const trial of verification.trials.filter((t) => !t.check.ok).slice(0, 3))
    lines.push(p.warn('  ! ' + clean(trial.check.reason ?? 'Check failed.')))
  for (const message of result.warnings.slice(0, 6)) lines.push(p.warn('  ! ' + clean(message)))
  lines.push(
    '',
    session ? '  Applied   ' + session.id + '   ·   run undo to restore' : '  Original files unchanged.',
  )
  if (patch) lines.push('  Saved verified patch to ' + clean(patch))
  if (status === 'verified' && !session && !patch)
    lines.push('  Repeat with --patch <file> or --write --expect ' + result.fingerprint + '.')
  return lines.join('\n')
}
