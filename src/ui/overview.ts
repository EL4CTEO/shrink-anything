import stringWidth from 'string-width'
import { fit, heading, labels, pad, rule, size } from '../display.js'
import { compare, select } from '../edits.js'
import type { Analysis } from '../engine.js'
import type { Finding } from '../model.js'
import { compactPath } from './text.js'
import { between, frame, scanStats, shortcut, type Screen } from './view.js'

interface Group {
  label: string
  ready: number
  review: number
  bytes: number
}

function groups(findings: Finding[], by: 'path' | 'rule') {
  const rows = new Map<string, Group>()
  for (const f of findings) {
    const label = f[by]
    const row = rows.get(label) ?? { label, ready: 0, review: 0, bytes: 0 }
    if (f.risk === 'review') row.review++
    else {
      row.ready++
      row.bytes += f.bytes
    }
    rows.set(label, row)
  }
  return [...rows.values()].sort(
    (x, y) => y.ready + y.review - (x.ready + x.review) || y.bytes - x.bytes || compare(x.label, y.label),
  )
}

/** Match the scanner's estimate. Nested alternatives remain visible in the
 * browser, but they mustn't inflate any row's count or potential savings. */
export function breakdown(a: Analysis) {
  const selected = select(a.findings)
  const findings = [...selected, ...a.findings.filter((f) => f.risk === 'review')]
  return {
    paths: groups(findings, 'path'),
    reasons: groups(findings, 'rule'),
    overlaps: a.findings.length - findings.length,
  }
}

export function overviewWindow({ w, h }: Screen, data: ReturnType<typeof breakdown>) {
  // Six summary rows and a two-line footer. In a stacked view, share the
  // remaining space and let a short list give unused rows to its neighbour.
  const room = h - 8
  const wide = w >= 102
  const gap = !wide && room > 6 ? 1 : 0
  const available = room - gap - 2
  const split = Math.max(Math.ceil(available / 2), available - data.reasons.length)
  const paths = wide ? room - 1 : Math.min(split, data.paths.length)
  const reasons = wide ? room - 1 : available - paths
  const limit = Math.max(0, data.paths.length - paths, data.reasons.length - reasons)
  return { paths, reasons, gap, wide, limit, step: Math.max(1, Math.min(paths, reasons)) }
}

function table({ w, h, p }: Screen, title: string, rows: Group[], offset: number) {
  const start = Math.max(0, Math.min(offset, rows.length - h))
  const shown = rows.slice(start, start + h)
  const count =
    shown.length < rows.length ? ' · ' + (start + 1) + '–' + (start + shown.length) + '/' + rows.length : ''
  const bytes = w >= 54
  const columns = 'Ready  Review' + (bytes ? '       Up to' : '')
  const labelWidth = w - columns.length - 2
  const header = pad(p.bold(title) + p.muted(fit(count, labelWidth - title.length)), labelWidth + 2)
  return [
    header + p.muted(columns),
    ...shown.map((r) => {
      const label = compactPath(r.label, labelWidth)
      const ready = (r.ready ? p.accent : p.muted)(String(r.ready).padStart(5))
      const review = (r.review ? p.warn : p.muted)(String(r.review).padStart(6))
      const estimate = bytes ? p.muted((r.bytes ? size(r.bytes) : '—').padStart(12)) : ''
      return pad(label, labelWidth + 2) + ready + '  ' + review + estimate
    }),
  ]
}

export function overview(s: Screen, a: Analysis, data = breakdown(a), stale = false, offset = 0) {
  const { w, p } = s
  const t = a.summary
  const files = t.files + (t.files === 1 ? ' file' : ' files') + '   ' + t.protected + ' protected'
  const totals = files + '   ' + size(t.bytes)
  const name = p.bold(fit(t.name, w - stringWidth(totals) - 2))
  const scope = a.options.only?.length ? a.options.only.map((k) => labels[k]).join(', ') + ' only   ' : ''
  const elapsed = a.elapsedMs < 1000 ? a.elapsedMs + ' ms' : (a.elapsedMs / 1000).toFixed(1) + ' s'
  const overlaps = data.overlaps + ' overlapping alternative' + (data.overlaps === 1 ? '' : 's')
  const lines = [
    between(heading(p), p.bold('Project overview'), w),
    p.faint(rule(w)),
    between(name, p.muted(totals), w),
    scanStats(s, a),
    between(
      p.muted(overlaps),
      stale
        ? p.warn('Stale scan')
        : p.muted((scope.length + elapsed.length + overlaps.length + 2 <= w ? scope : '') + elapsed),
      w,
    ),
    p.faint(rule(w)),
  ]
  const layout = overviewWindow(s, data)
  if (!data.paths.length) {
    lines.push('', p.muted('No findings in this scope.'))
  } else {
    const left = layout.wide ? Math.floor((w - 5) / 2) : w
    const right = layout.wide ? w - left - 5 : w
    const paths = table({ w: left, h: layout.paths, p }, 'Top paths', data.paths, offset)
    const reasons = table({ w: right, h: layout.reasons, p }, 'Top reasons', data.reasons, offset)
    if (layout.wide) {
      for (let i = 0; i < Math.max(paths.length, reasons.length); i++)
        lines.push(pad(paths[i] ?? '', left) + p.faint('  │  ') + (reasons[i] ?? ''))
    } else lines.push(...paths, ...(layout.gap ? [''] : []), ...reasons)
  }
  return frame(
    s,
    lines,
    between(
      shortcut(p, 'i', 'Findings') +
        '   ' +
        shortcut(p, 'w', 'Warnings') +
        (layout.limit ? '   ' + shortcut(p, '↑↓', 'Scroll') : ''),
      shortcut(p, 'Esc', 'Back'),
      w,
    ),
  )
}
