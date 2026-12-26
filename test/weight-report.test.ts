import { hash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { checkBudget, createBudget } from '../src/budget.js'
import { wordmark } from '../src/html.js'
import { compareBuilds, type BuildWeight } from '../src/weight.js'
import { weightReport } from '../src/weight-report.js'

function build(): BuildWeight {
  return {
    files: 3,
    bytes: 2560,
    gzipBytes: 120,
    duplicateBytes: 1024,
    groups: [
      { kind: 'JavaScript', files: 2, bytes: 2048, gzipBytes: 80 },
      { kind: 'CSS', files: 1, bytes: 512, gzipBytes: 40 },
    ],
    largest: [
      { path: 'a.js', bytes: 1024, gzipBytes: 40 },
      { path: 'copy.js', bytes: 1024, gzipBytes: 40 },
      { path: 'ui/base.css', bytes: 512, gzipBytes: 40 },
    ],
    duplicates: [{ original: 'a.js', path: 'copy.js', bytes: 1024 }],
  }
}

const empty: BuildWeight = { files: 0, bytes: 0, duplicateBytes: 0, groups: [], largest: [], duplicates: [] }

describe('offline build weight report', () => {
  it('pins its stylesheet, includes no active content or remote assets and renders deterministically', () => {
    const weight = build()
    const input = structuredClone(weight)
    const page = weightReport(weight)
    expect(page).toBe(weightReport(weight))
    expect(weight).toEqual(input)
    expect(page).toContain(wordmark)
    expect(page).toContain('<meta name="viewport"')
    expect(page).toContain('prefers-color-scheme:dark')
    expect(page).toContain('@media print')
    expect(page).not.toMatch(
      /<(?:script|img|link|iframe|object|a|form)\b|\s(?:src|href|style)=|url\(|@import/i,
    )
    const style = page.match(/<style>([\s\S]+?)<\/style>/)![1]
    expect(page).toContain("default-src 'none'; style-src 'sha256-" + hash('sha256', style, 'base64') + "'")
    expect(page).toContain("base-uri 'none'; form-action 'none'")
    expect(page).not.toMatch(/Changes from the previous build|Budget passed|Budget exceeded/)
  })

  it('shows independent raw and gzip deltas, including a removed kind and relative file sizes', () => {
    const weight = build()
    const old: BuildWeight = {
      ...empty,
      bytes: 3072,
      gzipBytes: 100,
      files: 2,
      groups: [
        { kind: 'JavaScript', bytes: 2048, files: 1, gzipBytes: 70 },
        { kind: 'Images', bytes: 1024, files: 1, gzipBytes: 30 },
      ],
    }
    const page = weightReport(weight, compareBuilds(weight, old), checkBudget(weight, createBudget(weight)))
    const visible = page.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
    expect(visible).toContain('−512 B from 3.0 KiB')
    expect(visible).toContain('+20 B from 100 B')
    expect(visible).toContain('+1 from 2')
    expect(visible).toContain('Budget passed')
    expect(visible).toContain('11 limits checked')
    expect(page).toContain('Images<small>Removed</small>')
    expect(visible).toContain('−30 B')
    expect(page).toContain('<rect width="80.00000"')
    expect(page).toContain('<rect width="50.00000"')
    expect(page).toContain('ui/base.css')
    expect(page).toContain('1 copy')
    expect(page).toContain('First match')
  })

  it('shows all failed limits in exact units when rounded KiB would conceal a one-byte difference', () => {
    const weight = build()
    const budget = checkBudget(weight, {
      version: 1,
      bytes: 2559,
      largestFileBytes: 1023,
      files: 2,
      groups: { JavaScript: { gzipBytes: 79 } },
    })
    const page = weightReport(weight, undefined, budget)
    expect(page).toContain('Budget exceeded')
    expect(page).toContain('4 of 4 limits exceeded')
    expect(page).toContain('2,560 B measured · 2,559 B allowed')
    expect(page).toContain('1,024 B measured · 1,023 B allowed')
    expect(page).toContain('3 measured · 2 allowed')
    expect(page).toContain('JavaScript · Gzip size')
    expect(page.match(/\+1 B<\/strong>/g)).toHaveLength(3)
    expect(page).not.toContain('Budget passed')
  })

  it('handles empty directories and zero-length files without an invented gzip measurement', () => {
    const page = weightReport(empty)
    expect(page).toContain('No files in this build.')
    expect(page).not.toMatch(/Largest files|By kind|Gzip|Identical files/)
    const zero: BuildWeight = {
      ...empty,
      files: 1,
      groups: [{ kind: 'Other', files: 1, bytes: 0 }],
      largest: [{ path: '.empty', bytes: 0 }],
    }
    const next = weightReport(zero, compareBuilds(zero, empty))
    expect(next).toContain('<rect width="0.00000"')
    expect(next).not.toMatch(/NaN|Infinity|undefined|Gzip|No files in this build/)
    expect(weightReport(empty, compareBuilds(empty, zero))).toContain('Other<small>Removed</small>')
  })

  it('distinguishes tiny nonzero shares, large ceilings and a complete list of copies', () => {
    const large = 2 ** 40
    const copies = Array.from({ length: 15 }, (_, i) => ({
      original: 'tiny.js',
      path: 'copy-' + i,
      bytes: 1,
    }))
    const weight: BuildWeight = {
      ...empty,
      files: 17,
      bytes: large + 16,
      duplicateBytes: 15,
      duplicates: copies,
      groups: [
        { kind: 'Other', files: 16, bytes: large + 15 },
        { kind: 'JavaScript', files: 1, bytes: 1 },
      ],
      largest: [
        { path: 'large', bytes: large },
        { path: 'tiny.js', bytes: 1 },
      ],
    }
    const page = weightReport(weight)
    expect(page).toContain('&lt;0.1%')
    expect(page).toContain('&gt;99.9%')
    expect(page).toContain('15 copies')
    for (const { path } of copies) expect(page).toContain('<code>' + path + '</code>')
  })

  it('escapes every untrusted label and excludes absolute paths, private fields and control codes', () => {
    const weight = build()
    const payload = '"\'><img src=x onerror=alert(1)></script><script>1</script>&\u001b[31mred\u202e'
    Object.assign(weight.groups[0], { kind: payload })
    weight.largest[0].path = 'C:\\private\\secret.js'
    weight.largest[1].path = '/private/secret.js'
    weight.largest[2].path = payload
    weight.duplicates[0].path = '\\\\host\\private\\secret.js'
    weight.duplicates[0].original = '../private/secret.js'
    Object.assign(weight, { root: 'privateRoot' })
    Object.assign(weight.largest[1], { hash: 'privateHash', source: 'privateSource' })
    const budget = checkBudget(weight, { version: 1, largestFileBytes: 0 })
    const page = weightReport(weight, undefined, budget)
    expect(page).not.toMatch(/private|secret|<img|<script|\u001b|\u202e/)
    expect(page).toContain('&quot;&#39;&gt;&lt;img')
    expect(page).toContain('&lt;/script&gt;&amp;red')
    expect(page).toContain('1 limit exceeded')
    expect(page.match(/\[path omitted\]/g)).toHaveLength(5)
    expect(() => weightReport({ ...weight, bytes: Number.NaN })).toThrow(/measurement/)
  })
})
