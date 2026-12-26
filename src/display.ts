import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'string-width'
import { createTwoFilesPatch } from 'diff'
import { changesFor, digest, indexOf } from './edits.js'
import { profileFlags } from './scope.js'
import { VERSION, type Analysis, type CheckedPlan } from './engine.js'
import type { Finding, Kind, Session } from './model.js'

export const labels: Record<Kind, string> = {
  code: 'Code',
  file: 'Files',
  dep: 'Packages',
  asset: 'Assets',
  duplicate: 'Clones',
  simplify: 'Simplify',
}
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })
export const clean = (s: string) =>
  stripVTControlCharacters(s).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
export function fit(input: string, width: number) {
  const s = clean(input)
  if (width < 1) return ''
  if (stringWidth(s) <= width) return s
  let value = '',
    n = 0
  for (const { segment: char } of graphemes.segment(s)) {
    const w = stringWidth(char)
    if (n + w >= width) break
    n += w
    value += char
  }
  return value + '…'
}
export function pad(value: string, width: number) {
  return value + ' '.repeat(Math.max(0, width - stringWidth(value)))
}
export function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  const exp = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)))
  return (bytes / 1024 ** exp).toFixed(1) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][exp]
}

const rgb = (rgb: string) => (s: string) => '\x1b[38;2;' + rgb + 'm' + s + '\x1b[39m'
const same = (s: string) => s
export function palette(color: boolean) {
  const light =
    process.env.SHRINK_THEME === 'light' ||
    (process.env.SHRINK_THEME !== 'dark' && Number(process.env.COLORFGBG?.split(';').at(-1) ?? 0) >= 7)
  const tone = (d: string, l: string) => (color ? rgb(light ? l : d) : same)
  return {
    color,
    accent: tone('73;231;173', '0;112;78'),
    ink: tone('243;240;231', '16;20;19'),
    muted: tone('158;172;169', '83;99;95'),
    faint: tone('83;101;98', '135;153;147'),
    warn: tone('246;193;111', '144;83;5'),
    bad: tone('255;137;126', '170;39;39'),
    bold: color ? (s: string) => '\x1b[1m' + s + '\x1b[22m' : same,
    active: color
      ? (s: string) => '\x1b[48;2;' + (light ? '218;244;235' : '28;54;47') + 'm' + s + '\x1b[49m'
      : same,
  }
}
export type Palette = ReturnType<typeof palette>
export const ttyColor = () =>
  Boolean(process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb')
export const heading = (p: Palette) =>
  p.bold(p.ink('SHRINK ') + p.accent('ANYTHING')) + '  ' + p.muted('v' + VERSION)
export const rule = (n: number) => '─'.repeat(Math.max(0, n))
export const place = (f: Finding) => clean(f.path) + ':' + f.line
export function patch(analysis: Analysis, findings: Finding[]) {
  const files = indexOf(analysis.project)
  return changesFor(analysis.project, findings)
    .map((c) => {
      const f = files.get(c.path)!
      if (c.after && (f.text === null || (f.ext === '.json' && f.bytes > 64 * 1024))) {
        const what = f.text === null ? 'Binary replacement' : 'Large JSON edit'
        return (
          what +
          ' ' +
          c.path +
          ' (' +
          size(f.bytes) +
          ' → ' +
          size(c.after.length) +
          ')\n- SHA-256 ' +
          f.hash +
          '\n+ SHA-256 ' +
          digest(c.after) +
          '\n'
        )
      }
      if (f.text === null || (c.after === null && f.bytes > 16384))
        return 'Delete ' + c.path + ' (' + size(f.bytes) + ', SHA-256 ' + f.hash + ')\n'
      const result = createTwoFilesPatch(
        'a/' + c.path,
        c.after ? 'b/' + c.path : '/dev/null',
        f.text,
        c.after?.toString('utf8') ?? '',
        '',
        '',
        { context: 2, timeout: 1000 },
      )
      return (
        result?.replace(/^=+\r?\n/, '') ?? 'Diff too large for ' + c.path + '. Inspect the original file.\n'
      )
    })
    .join('')
}
export function colorDiff(diff: string, p: Palette) {
  return diff
    .split('\n')
    .map((s) => {
      const line = clean(s.replace(/\r$/, '').replaceAll('\t', '  '))
      if (line.startsWith('---') || line.startsWith('+++')) return p.bold(line)
      return (
        line.startsWith('@@')
          ? p.muted
          : line.startsWith('+')
            ? p.accent
            : line.startsWith('-')
              ? p.bad
              : same
      )(line)
    })
    .join('\n')
}
export function summaryLines(a: Analysis, p: Palette) {
  const s = a.summary
  return [
    heading(p) +
      '    ' +
      clean(s.name) +
      '  ' +
      p.muted(
        s.files + ' files · ' + size(s.bytes) + ' · ' + a.elapsedMs + ' ms' + (a.cached ? ' · cached' : ''),
      ),
    p.accent(s.eligible + ' ready to test') +
      '  ' +
      p.muted('up to ' + size(s.estimatedBytes)) +
      '    ' +
      p.warn(s.review + ' for review') +
      '    ' +
      p.muted(s.protected + ' protected'),
  ]
}
export function listing(a: Analysis, p: Palette, limit = 15, width = 98) {
  const lines = ['', ...summaryLines(a, p), '']
  const visible = a.findings.slice(0, limit)
  if (!a.findings.length) lines.push('  No candidates in this scope.')
  for (const f of visible) {
    const badge = f.risk === 'safe' ? p.accent('TEST  ') : p.warn('REVIEW')
    const name = fit(f.title, Math.max(14, width - 42))
    lines.push(
      '  ' + badge + '  ' + p.muted(f.id) + '  ' + name + '  ' + p.muted(size(f.bytes)),
      ' '.repeat(24) + p.muted(fit(place(f), width - 24)),
    )
  }
  if (a.findings.length > limit)
    lines.push(
      p.muted(
        '  +' + (a.findings.length - limit) + ' more. Use --limit ' + a.findings.length + ' or --json.',
      ),
    )
  lines.push(...warnings(a, p))
  if (a.findings.length)
    lines.push(
      '',
      p.muted('  Next   ') +
        (profileFlags(a.options)
          ? 'Keep ' + profileFlags(a.options) + (a.options.entries?.length ? ' and --entry' : '') + '  ·  '
          : '') +
        (a.summary.eligible
          ? 'plan  ·  verify -- <check>'
          : 'explain ' + a.findings[0].id + (a.findings[0].rule === 'ts.unused-export' ? ' --surface' : '')) +
        (a.mode === 'surface' ? '  ·  surface --format html' : '  ·  report --format html'),
    )
  return lines.join('\n') + '\n'
}
export function warnings(a: Analysis, p: Palette) {
  const list = a.project.warnings
  return list.length
    ? [
        '',
        ...list.slice(0, 4).map((w) => p.warn('  ! ' + clean(w))),
        ...(list.length > 4 ? [p.warn('  +' + (list.length - 4) + ' other warnings in --json')] : []),
      ]
    : []
}

export function evidence(a: Analysis, f: Finding, p: Palette) {
  const lines = [
    '',
    heading(p) + '   ' + p.muted(f.id + '  ' + f.rule),
    '',
    p.bold(clean(f.title)),
    place(f),
    '',
    ...f.evidence.map((s) => '  · ' + clean(s)),
    ...(f.related ?? []).map((l) => '  ↳ ' + clean(l.path) + ':' + l.line),
    '',
    f.risk === 'safe' ? colorDiff(patch(a, [f]), p) : p.warn('Review only. No automatic change.'),
  ]
  return lines.join('\n')
}
export function verdict(plan: CheckedPlan, p: Palette, session?: Session) {
  const { baseline, trials, accepted, rejected, skipped } = plan.verification
  const lines = ['', heading(p), '']
  const count = baseline.tests === undefined ? 'test count unavailable' : baseline.tests + ' passing'
  lines.push(
    baseline.ok
      ? p.accent('  Baseline passed') + p.muted(' · ' + count)
      : p.bad('  Baseline failed · ' + clean(baseline.reason ?? '')),
  )
  if (!baseline.ok)
    lines.push(
      ...baseline.output
        .split('\n')
        .slice(-14)
        .map((s) => '  ' + clean(s)),
    )
  for (const [i, t] of trials.entries()) {
    lines.push(
      '  ' +
        (t.check.ok ? p.accent('PASS') : p.bad('FAIL')) +
        '   Trial ' +
        (i + 1) +
        ' · ' +
        t.ids.length +
        ' changes · ' +
        t.check.durationMs +
        ' ms' +
        (t.check.tests !== undefined ? ' · ' + t.check.tests + ' passing' : '') +
        (t.check.reason ? ' · ' + clean(t.check.reason) : ''),
    )
  }
  if (rejected.length) lines.push(p.bad('  Rejected  ') + rejected.join(', '))
  if (skipped.length) lines.push(p.warn('  Unverified  ') + skipped.join(', '))
  const measurement = plan.verification.measurement
  if (measurement) {
    const { path, before, after, saved } = measurement
    const delta = (n: number) =>
      n > 0 ? p.accent('−' + size(n)) : n === 0 ? p.muted('unchanged') : p.warn('+' + size(-n))
    lines.push('', p.bold('  Build  ') + clean(path))
    for (const k of ['bytes', 'gzipBytes'] as const) {
      lines.push(
        '  ' +
          (k === 'bytes' ? 'Raw   ' : 'Gzip  ') +
          size(before[k]) +
          (after && saved ? ' → ' + size(after[k]) + '   ' + delta(saved[k]) : '   baseline only'),
      )
    }
  }
  lines.push(
    '',
    p.bold('  ' + accepted.length + ' verified · ' + size(plan.bytes) + (measurement ? ' source' : '')) +
      '  ' +
      (session
        ? p.accent('Applied') + ' · ' + session.id + ' · run undo to restore'
        : p.muted('Original files unchanged.')),
  )
  return lines.join('\n') + '\n'
}
