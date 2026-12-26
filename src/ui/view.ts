import { basename } from 'node:path'
import stringWidth from 'string-width'
import { clean, fit, heading, labels, pad, place, rule, size, type Palette } from '../display.js'
import { mark } from '../mark.js'
import { VERSION, type Analysis } from '../engine.js'
import type { Finding } from '../model.js'
import { filters, sorts, type BrowserState } from './results.js'
import { compactPath, tail } from './text.js'

export { filters, visible, type BrowserState } from './results.js'

export interface Screen {
  w: number
  h: number
  p: Palette
}
export const actions = [
  ['Explore project', 'Find unused code and files'],
  ['Undo history', 'Review or restore changes'],
  ['Try the demo', 'Practice on a sample project'],
  ['Help & shortcuts', 'Learn the controls'],
] as const
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi))
function icon(p: Palette) {
  const lines = []
  for (let i = 0; i < mark.length; i += 2) {
    let out = ''
    for (let j = 0; j < mark[i].length; j++) {
      const a = mark[i][j],
        b = mark[i + 1][j]
      out += (a === '2' || b === '2' ? p.accent : p.ink)(
        a === b ? (a === ' ' ? ' ' : '█') : a === ' ' ? '▄' : '▀',
      )
    }
    lines.push(out)
  }
  return lines
}
export const shortcut = (p: Palette, key: string, title: string) => p.accent(key) + ' ' + p.muted(title)
export const between = (left: string, right: string, w: number) => pad(left, w - stringWidth(right)) + right
export function frame(s: Screen, body: string[], footer: string) {
  const { w, h, p } = s
  const lines = body.slice(0, h - 2)
  while (lines.length < h - 2) lines.push('')
  lines.push(p.faint(rule(w)), footer)
  return lines.map((l) => '  ' + (stringWidth(l) > w ? fit(l, w) : l))
}
export function home(s: Screen, root: string, cursor: number, canSwitch = true, full = false) {
  const { w, h, p } = s
  const project = stringWidth(clean(root)) <= w - 19 ? root : '…/' + basename(root)
  const tall = h >= 22 && w >= 60 && process.env.SHRINK_LOGO !== 'plain'
  const inline = heading(p) + '  ' + p.faint('/') + '  ' + fit(basename(root), w - 32)
  const lines = tall
    ? icon(p).map(
        (cells, i) =>
          cells +
          '   ' +
          [
            '',
            p.bold(p.ink('SHRINK ') + p.accent('ANYTHING')) + '   ' + p.muted('v' + VERSION),
            '',
            p.ink('Find waste. Verify every change.'),
            '',
            p.muted(fit(project, w - 19)),
            '',
          ][i],
      )
    : [inline]
  lines.push('', p.faint(rule(w)), '')
  for (const [i, [title, desc]] of actions.entries()) {
    const active = cursor === i
    const lead = active ? p.accent('› ') : '  '
    const key = p.muted(' ' + (i + 1) + '   ')
    const hint = i === 0 && full ? 'Code, graph, dependencies and assets' : desc
    const detail = w >= 65 ? p.muted(fit(hint, w - 31)) : ''
    const text = lead + key + (active ? p.bold(p.accent(pad(title, 22))) : p.ink(pad(title, 22))) + detail
    lines.push(active ? p.active(pad(text, w)) : text)
    if (h >= 24) lines.push('')
  }
  if (h < 24) lines.push('')
  lines.push(
    '  ' +
      p.muted('Scan  ') +
      (full ? p.accent('Full') : p.ink('Standard')) +
      '   ' +
      shortcut(p, 'f', full ? 'Standard' : 'Full') +
      '   ' +
      shortcut(p, 'p', w >= 60 ? 'Inspect package' : 'Package'),
  )
  if (h >= 26) lines.push('', '  ' + p.muted('Nothing changes until you confirm.'))
  return frame(
    s,
    lines,
    shortcut(p, '↑↓', 'Move') +
      '   ' +
      shortcut(p, '↵', 'Open') +
      (canSwitch ? '   ' + shortcut(p, 'o', w >= 52 ? 'Change folder' : 'Folder') : '') +
      '   ' +
      shortcut(p, 'q', 'Quit'),
  )
}
export function pageSize({ w, h }: Screen) {
  return Math.max(1, h - 10 - Number(w < 102) - Number(h >= 20))
}
export function scanStats({ w, p }: Screen, a: Analysis) {
  const { eligible, review, estimatedBytes } = a.summary
  const n = a.project.warnings.length
  const counts = p.accent(eligible + ' ready') + '   ' + p.warn(review + ' review')
  const estimate = '   ' + p.muted('up to ' + size(estimatedBytes))
  const warning = '! ' + n + (w >= 66 ? (n === 1 ? ' warning' : ' warnings') : '') + ' [w]'
  const right = n ? p.warn(warning) : ''
  const room = w - stringWidth(right) - (n ? 2 : 0)
  return between(stringWidth(counts + estimate) <= room ? counts + estimate : counts, right, w)
}

function toolbar({ w, p }: Screen, state: BrowserState, count: number) {
  const filter = p.accent('‹ ' + filters[state.filter] + ' ›') + '  ' + p.muted('· ' + count) + '   '
  const sort = shortcut(p, 's', state.sort ?? sorts[0])
  const room = w - stringWidth(filter + sort) - 2
  const search =
    state.searching || state.query
      ? p.ink('/ ' + tail(state.query, room - 3) + (state.searching ? '▌' : ''))
      : p.muted(fit('/ Search', room))
  return between(filter + search, sort, w)
}

function selection(s: Screen, a: Analysis, state: BrowserState, items: Finding[]) {
  const { w, p } = s
  const { marked, markedOnly } = state
  const saved = marked.size && a.findings.reduce((n, f) => n + (marked.has(f.id) ? f.bytes : 0), 0)
  const hidden = marked.size && marked.size - items.reduce((n, f) => n + Number(marked.has(f.id)), 0)
  const count = p.accent(marked.size + ' selected')
  const mode = markedOnly ? p.accent('m Marked only ✓') : shortcut(p, 'r', 'Rescan')
  const out = hidden > 0 ? '  ' + p.warn(hidden + ' hidden') : ''
  const bytes = '  ' + size(saved)
  const room = w - stringWidth(count + out + mode) - 2
  const detail = marked.size && stringWidth(bytes) <= room ? bytes : ''
  return between(count + detail + out, mode, w)
}

function controls({ w, p }: Screen, state: BrowserState) {
  const gap = w < 48 ? ' ' : '  '
  const primary = [shortcut(p, 'Space', 'Mark'), shortcut(p, 'd', 'Diff'), shortcut(p, 'v', 'Verify')].join(
    gap,
  )
  const back = shortcut(p, '?', 'Keys') + '  ' + shortcut(p, 'Esc', 'Back')
  const footer = between(primary, back, w)
  const note = state.stale ? 'Stale scan. Press r to refresh.' : state.note
  const help = note
    ? p.warn(fit(note, w))
    : state.searching
      ? p.muted('Enter Done   Ctrl+U Clear   Esc Cancel')
      : between(shortcut(p, 'Enter', 'Details'), shortcut(p, 'i', 'Overview'), w)
  return { help, footer }
}

function details(f: Finding, width: number, height: number, p: Palette) {
  const location = place(f)
  const meta = location + '  ·  ' + clean(f.rule)
  const lines = [
    (f.risk === 'safe' ? p.accent('READY TO TEST') : p.warn('REVIEW ONLY')) +
      '  ' +
      p.muted(fit(f.id, width - 16)),
    ...(height >= 7 ? [''] : []),
    ...wrap(f.title, width).map(p.bold),
    p.muted(stringWidth(meta) <= width ? meta : compactPath(location, width)),
    '',
    ...f.evidence.flatMap((m) => [...wrap(m, width), '']),
  ]
  if (lines.at(-1) === '') lines.pop()
  if (lines.length > height) lines[height - 1] = shortcut(p, 'Enter', 'Full evidence')
  else
    for (const related of (f.related ?? []).slice(0, 3))
      lines.push(p.muted('↳ ' + compactPath(related.path + ':' + related.line, width - 2)))
  return lines
}

function itemLabel(f: Finding, sort: BrowserState['sort'], width: number, active: boolean, p: Palette) {
  const name = fit(f.name || basename(f.path), width)
  const primary = active ? p.bold(name) : name
  const detail = sort === 'Path' ? place(f) : sort === 'Rule' ? f.rule : ''
  const start = Math.max(stringWidth(name) + 2, Math.floor(width * 0.42))
  const room = width - start
  return detail && room >= 8 ? pad(primary, start) + p.muted(compactPath(detail, room)) : primary
}

export function browse(s: Screen, a: Analysis, state: BrowserState, items: Finding[]) {
  const { w, h, p } = s
  const { marked, cursor } = state
  const { summary: t } = a
  const current = items[cursor]
  const wide = w >= 102
  const counts = t.files + (t.files === 1 ? ' file' : ' files')
  const title = heading(p) + '   '
  const project = fit(t.name, w - stringWidth(title) - counts.length - 2)
  const lines = [between(title + project, p.muted(counts), w), p.faint(rule(w)), scanStats(s, a)]
  if (h >= 20) lines.push('')
  lines.push(toolbar(s, state, items.length), p.faint(rule(w)))
  const height = pageSize(s)
  const start = clamp(cursor - Math.floor(height / 2), 0, Math.max(0, items.length - height))
  const left = wide ? Math.floor(w * 0.56) : w
  const right = w - left - 4
  const info = current && wide ? details(current, right, height, p) : []
  for (let row = 0; row < height; row++) {
    const f = items[row + start]
    let line = ''
    if (f) {
      const active = cursor === row + start
      const mark = f.risk === 'review' ? p.warn(' · ') : marked.has(f.id) ? p.accent('[✓]') : p.muted('[ ]')
      const bytes = size(f.bytes)
      const unitWidth = Math.max(8, bytes.length)
      const width = left - unitWidth - 16
      const kind = pad(labels[f.kind], 9)
      const name = itemLabel(f, state.sort, width, active, p)
      line = (active ? p.accent('› ') : '  ') + mark + ' ' + p.muted(kind) + name
      line = pad(line, left - unitWidth - 1) + p.muted(bytes.padStart(unitWidth)) + ' '
      if (active) line = p.active(line)
    } else if (!row) {
      const empty = !a.findings.length
        ? 'No unused code detected.'
        : state.markedOnly
          ? 'No marks in this filter. Press m to exit.'
          : 'No matches in this filter.'
      line = p.muted('  ' + empty)
    }
    lines.push(wide ? pad(line, left) + p.faint(' │  ') + (info[row] ?? '') : line)
  }
  if (!wide) lines.push(current ? p.muted(compactPath(place(current), w)) : '')
  const { help, footer } = controls(s, state)
  lines.push(p.faint(rule(w)), selection(s, a, state, items), help)
  return frame(s, lines, footer)
}
export function wrap(input: string, width: number) {
  const lines: string[] = []
  let line = ''
  for (const token of clean(input).split(/\s+/)) {
    const joined = line ? line + ' ' + token : token
    if (line && fit(joined, width) !== joined) {
      lines.push(line)
      line = ''
    }
    line = line ? line + ' ' + token : fit(token, width)
  }
  if (line) lines.push(line)
  return lines
}

const segments = new Intl.Segmenter('en', { granularity: 'grapheme' })

/** Reflow a long diff once per width. Scrolling should not walk a megabyte
 * of source text or repeatedly measure a shrinking suffix of the same line. */
export function pageContent(text: string) {
  const rows = text.split('\n').map((t) => clean(t.replace(/\r$/, '').replaceAll('\t', '  ')))
  let latest: { w: number; p: Palette; lines: string[] } | undefined
  return ({ w, p }: Screen) => {
    if (latest?.w === w && latest.p === p) return latest.lines
    const lines: string[] = []
    const width = Math.max(2, w)
    for (const row of rows) {
      const style = row.startsWith('+')
        ? p.accent
        : row.startsWith('-')
          ? p.bad
          : row.startsWith('@@')
            ? p.muted
            : p.ink
      if (row.length <= width && stringWidth(row) <= width) {
        lines.push(style(row))
      } else if (!/[^\x20-\x7e]/.test(row)) {
        for (let i = 0; i < row.length; i += width) lines.push(style(row.slice(i, i + width)))
      } else {
        let start = 0,
          used = 0,
          word = 0,
          prior = 0
        for (const { segment, index } of segments.segment(row)) {
          const columns = stringWidth(segment)
          if (used + columns > width && index > start) {
            // Avoid stranding the last glyph of a short Unicode word on a new line.
            const soft = word > start && prior >= width * 0.75 && used - prior + columns <= width
            const cut = soft ? word : index
            lines.push(style(row.slice(start, cut)))
            start = cut
            used = soft ? used - prior : 0
            prior = 0
          }
          used += columns
          if (segment === ' ') {
            word = index + segment.length
            prior = used
          }
        }
        lines.push(style(row.slice(start)))
      }
    }
    latest = { w, p, lines }
    return lines
  }
}
export function panel(s: Screen, title: string, content: string[], offset = 0, footer = 'Esc  Back') {
  const { w, h, p } = s
  const area = h - 5
  const begin = clamp(offset, 0, Math.max(0, content.length - area))
  const rows = content.slice(begin, begin + area)
  const status =
    content.length > area ? '↑↓ ' + (begin + 1) + '–' + (begin + rows.length) + ' / ' + content.length : ''
  return frame(
    s,
    [
      p.bold(p.accent('S')) + p.faint('  /  ') + p.bold(fit(title, w - 24)) + p.muted('   ' + status),
      p.faint(rule(w)),
      '',
      ...rows,
    ],
    p.accent(fit(footer, w)),
  )
}
