import stringWidth from 'string-width'
import { describe, expect, it, vi } from 'vitest'
import { clean, labels, palette } from '../src/display.js'
import { kinds, type Analysis } from '../src/engine.js'
import { breakdown, overview } from '../src/ui/overview.js'
import { toggleEligible } from '../src/ui/results.js'
import {
  actions,
  browse,
  filters,
  home,
  panel,
  visible,
  type BrowserState,
  type Screen,
} from '../src/ui/view.js'

const long = '\x1b[2J\u202e' + '測試/気持ち/naïve/👩‍💻/'.repeat(14)
function sample(count = 40): Analysis {
  const findings = Array.from({ length: count }, (_, i) => ({
    id: i.toString(16).padStart(12, '0'),
    title: 'Unused helper ' + i,
    evidence: ['No references ' + long],
    path: 'src/' + long + i + '.ts',
    line: i + 1,
    name: 'Func' + i + long,
    rule: 'scope.' + i,
    kind: kinds[i % kinds.length],
    risk: i % 2 ? ('review' as const) : ('safe' as const),
    bytes: i + 1,
  }))
  return {
    project: { root: long, files: [], warnings: ['One scanner warning.'] },
    summary: {
      name: long,
      files: count,
      bytes: 10_000,
      protected: 0,
      eligible: Math.ceil(count / 2),
      review: Math.floor(count / 2),
      estimatedBytes: count * 2,
      languages: {},
    },
    fingerprint: '',
    cached: false,
    elapsedMs: 0,
    options: {},
    findings,
  }
}

function state(): BrowserState {
  return { cursor: 0, filter: 0, query: '', searching: false, marked: new Set(), note: '' }
}

// Screen excludes the two-cell gutters and last row reserved by Terminal.paint.
// Strip our own SGR styles only, so a project-supplied erase or cursor move fails.
function inspect(screen: Screen, lines: string[]) {
  expect(lines).toHaveLength(screen.h)
  const plain = lines.map((line) => line.replace(/\x1b\[[\d;]*m/g, ''))
  expect(plain.filter((line) => stringWidth(line) > screen.w + 2)).toEqual([])
  expect(plain.filter((line) => clean(line) !== line)).toEqual([])
  return plain.join('\n')
}

describe('terminal layout', () => {
  it.each(['light', 'dark'])('keeps state labels readable without relying on color in %s mode', (theme) => {
    vi.stubEnv('SHRINK_THEME', theme)
    try {
      const a = sample()
      const plain = { w: 44, h: 14, p: palette(false) }
      const color = { ...plain, p: palette(true) }
      const current = { ...state(), markedOnly: true, stale: true, marked: new Set([a.findings[0].id]) }
      const items = visible(a, 0, '', current)
      const text = inspect(color, browse(color, a, current, items))
      expect(text).toBe(inspect(plain, browse(plain, a, current, items)))
      for (const label of ['Stale scan', '[w]', 'Marked only ✓', '[✓]', '? Keys'])
        expect(text).toContain(label)
      expect(inspect(color, overview(color, a))).toBe(inspect(plain, overview(plain, a)))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('counts non-overlapping edits once and excludes review estimates, even when sorted', () => {
    const a = sample(6)
    const [main, review, nested, another, extra, last] = a.findings
    main.edits = [{ path: main.path, delete: true }]
    nested.edits = [{ path: main.path, start: 0, end: 1, replacement: '' }]
    extra.edits = [{ path: extra.path, delete: true }]
    review.path = main.path
    last.rule = another.rule
    const result = breakdown(a)
    expect(result.overlaps).toBe(1)
    expect(result.paths[0]).toEqual({ label: main.path, ready: 1, review: 1, bytes: main.bytes })
    expect(result.paths[1]).toEqual({ label: extra.path, ready: 1, review: 0, bytes: extra.bytes })
    expect(result.reasons[0]).toEqual({ label: another.rule, ready: 0, review: 2, bytes: 0 })
    const current: BrowserState = { ...state(), sort: 'Size' }
    const sorted = visible(a, 0, '', current)
    expect(sorted[0]).toBe(last)
    expect(a.findings[0]).toBe(main)
    toggleEligible(a, current, sorted)
    expect([...current.marked]).toEqual([main.id, extra.id])
    toggleEligible(a, current, [extra])
    expect([...current.marked]).toEqual([main.id])
  })

  it.each([48, 52, 58, 68, 74, 80, 92, 105, 106, 114, 117, 160])(
    'keeps project controls and split tables legible at %i columns',
    (columns) => {
      const a = sample()
      a.findings[1].rule = long
      a.findings[1].id = long
      const current = { ...state(), cursor: 1 }
      for (const [rows, color] of [
        [15, true],
        [24, false],
      ] as const) {
        const s = { w: columns - 4, h: rows - 1, p: palette(color) }
        const browser = inspect(s, browse(s, a, current, a.findings))
        for (const item of [
          's Ranked',
          'Enter Details',
          'i Overview',
          'r Rescan',
          '? Keys',
          'Esc Back',
          '[w]',
        ])
          expect(browser).toContain(item)
        expect(browser).not.toContain('m Marked only')
        expect(browser).not.toContain('a Mark ready')
        if (columns < 106) expect(browser).toContain('1.ts:2')
        const info = inspect(s, overview(s, a))
        for (const item of [
          'Top paths',
          'Top reasons',
          'protected',
          'overlapping',
          'Ready',
          'Review',
          'Esc Back',
        ])
          expect(info).toContain(item)
        expect(info.includes('│')).toBe(columns >= 106)
      }
    },
  )

  it('keeps scan warnings and a way back when the overview has no findings', () => {
    const s = { w: 44, h: 14, p: palette(false) }
    const info = inspect(s, overview(s, sample(0)))
    expect(info).toContain('No findings in this scope.')
    expect(info).toContain('w Warnings')
    expect(info).toContain('Esc Back')
    expect(info).not.toContain('Top paths')
  })

  it('keeps the active project name visible for a deeply nested project', () => {
    const s = { w: 76, h: 23, p: palette(false) }
    const start = inspect(s, home(s, 'a/'.repeat(75) + 'real-project', 0))
    expect(start).toContain('real-project')
  })
  it.each([48, 68, 80, 110, 160])('fits %i columns with Unicode, scrolling and color', (columns) => {
    const a = sample()
    for (const rows of [15, 24, 50]) {
      const s = { w: columns - 4, h: rows - 1, p: palette(rows !== 15) }
      const start = inspect(s, home(s, long, 3))
      for (const [title] of actions) expect(start).toContain(title)
      expect(start).toMatch(/›.*Help & shortcuts/)
      const current = {
        ...state(),
        cursor: 38,
        marked: new Set([a.findings[38].id]),
        searching: true,
        query: long,
      }
      const content = inspect(s, browse(s, a, current, a.findings))
      expect(content).toMatch(/›.*\[✓\].*Func38/)
      expect(content).toContain('1 selected')
      expect(content).toContain('Verify')
      expect(content).toContain('▌')
      if (columns >= 110) expect(content).toContain(a.findings[38].id)
      else expect(content).toContain('src/')
    }
  })

  it('truncates names by grapheme, including emoji variation selectors', () => {
    const s = { w: 64, h: 23, p: palette(true) }
    for (const glyph of ['⚠️', '1️⃣', '🇦🇺', '👩‍💻']) {
      const frame = inspect(s, home(s, glyph.repeat(80), 0))
      expect(frame).toContain(glyph + '…')
    }
  })

  it('distinguishes an empty scan and an empty filter, keeping hidden selections', () => {
    const s = { w: 44, h: 14, p: palette(false) }
    expect(inspect(s, browse(s, sample(0), state(), []))).toContain('No unused code')
    const a = sample()
    const content = inspect(s, browse(s, a, { ...state(), marked: new Set([a.findings[0].id]) }, []))
    expect(content).toContain('No matches')
    expect(content).toContain('1 selected')
  })

  it('bounds long result counts, search text and file sizes on the smallest screen', () => {
    const a = sample(1)
    Object.assign(a.summary, { eligible: 1500, review: 1501, estimatedBytes: 999959992, files: 1_234_567 })
    const s = { w: 44, h: 14, p: palette(true) }
    const item = { ...a.findings[0], bytes: 999954000 }
    const current = {
      ...state(),
      filter: filters.indexOf('Simplify'),
      searching: true,
      query: 'x'.repeat(100),
    }
    const result = inspect(s, browse(s, a, current, Array(3001).fill(item)))
    expect(result).toContain('MiB')
    expect(result).toContain('▌')
  })

  it('clamps a scrolled panel to its final page without losing the cancel action', () => {
    const s = { w: 44, h: 14, p: palette(true) }
    const rows = Array.from({ length: 100 }, (_, i) => 'row ' + (i + 1))
    const result = inspect(s, panel(s, 'Proposed diff', rows, Number.MAX_SAFE_INTEGER, 'Esc  Cancel'))
    expect(result).toContain('row 100')
    expect(result).not.toContain('row 91')
    expect(result).toContain('Esc  Cancel')
  })

  it('combines category and case-insensitive search while preserving ranking', () => {
    const a = sample()
    for (const [i, label] of filters.entries()) {
      const expected = a.findings.filter(
        (f) =>
          label === 'All' || label === labels[f.kind] || label === (f.risk === 'safe' ? 'Ready' : 'Review'),
      )
      expect(visible(a, i, '')).toEqual(expected)
    }
    const f = a.findings[17]
    for (const text of ['FUNC17', '17.TS', 'unused HELPER 17', 'SCOPE.17', f.id]) {
      expect(visible(a, filters.indexOf('Review'), text)).toEqual([f])
      expect(visible(a, filters.indexOf('Ready'), text)).toEqual([])
    }
  })
})
