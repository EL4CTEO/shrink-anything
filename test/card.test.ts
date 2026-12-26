import { readFileSync } from 'node:fs'
import { Resvg } from '@resvg/resvg-js'
import { describe, expect, it } from 'vitest'
import { card } from '../src/card.js'
import { VERSION, type Analysis } from '../src/engine.js'

function example(name = 'orchard'): Analysis {
  return {
    project: {
      root: '/private/project/root',
      files: [
        {
          path: 'src/private.ts',
          text: 'const secret = 42',
          bytes: 17,
          hash: '',
          protected: false,
          ext: '.ts',
        },
      ],
      warnings: ['Private warning text'],
    },
    summary: {
      name,
      files: 1234,
      bytes: 90000,
      protected: 21,
      eligible: 3,
      estimatedBytes: 2048,
      review: 1,
      languages: { TypeScript: 700 },
    },
    // The scan's independent estimates are authoritative, even with no detail rows.
    findings: [],
    options: {},
    fingerprint: 'a'.repeat(64),
    cached: false,
    elapsedMs: 99,
  }
}

function render(svg: string) {
  // Parsing and vector layout must work without any system or downloaded font.
  const image = new Resvg(svg, { font: { loadSystemFonts: false } }).render()
  expect(image.width).toBe(920)
  expect(image.height).toBe(312)
}

describe('PR scan card', () => {
  it('uses the independent estimate, presents an unverified status and exposes an accessible summary', () => {
    const input = example()
    const svg = card(input)
    expect(card(input)).toBe(svg)
    expect(svg).toContain('role="img"')
    expect(svg).toContain('Shrink Anything · orchard')
    expect(svg).toContain('1,234 files indexed')
    expect(svg).toContain('3 ready to test, up to 2,048 bytes')
    expect(svg).toContain('1 for manual review')
    expect(svg).toContain('1 warning.')
    expect(svg).toContain('Static scan · Unverified')
    expect(svg).toContain('v' + VERSION)
    expect(svg).toContain('KiB')
    expect(svg).not.toMatch(/private|secret|passed|verified changes/i)
    render(svg)
  })

  it('inlines both original mark paths without active content or external resources', () => {
    const svg = card(example())
    const original = readFileSync(new URL('../docs/assets/mark.svg', import.meta.url), 'utf8')
    const paths = original.match(/<path [^>]+\/>/g)!
    expect(paths).toHaveLength(2)
    for (const path of paths) expect(svg).toContain(path)
    expect(svg).not.toMatch(/<(script|image|foreignObject|style)\b|\bhref=|url\((?!#)|@import|@font-face/i)
  })

  it('escapes XML and bounds the project name, including invalid controls and Unicode', () => {
    const svg = card(example('A&B "\u0000</text><script>\u202e\uFFFF\x1b[2J'))
    expect(svg).toContain('A&amp;B &quot;')
    expect(svg).toContain('&lt;/text&gt;&lt;script&gt;')
    expect(svg).not.toMatch(/<script>|\x00|\u202e|\uFFFF|\x1b/)
    render(svg)
    const long = card(example('📦資料'.repeat(10000)))
    expect(long).toContain('…')
    expect(long.isWellFormed()).toBe(true)
    expect(Buffer.byteLength(long)).toBeLessThan(8000)
    render(long)
  })

  it('handles zero counts, singular file labels, and cached scans without false success claims', () => {
    const input = example()
    input.cached = true
    input.project.warnings = []
    Object.assign(input.summary, { files: 1, eligible: 0, review: 0, estimatedBytes: 0 })
    const svg = card(input)
    expect(svg).toContain('Cached scan · Unverified')
    expect(svg).toContain('1 file indexed')
    expect(svg).toContain('0 ready to test, up to 0 bytes')
    expect(svg).toContain('0 for manual review')
    expect(svg).not.toMatch(/NaN|Infinity|#F6C16F/)
    render(svg)
  })
})
