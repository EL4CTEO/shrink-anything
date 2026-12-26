import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import type { Analysis } from '../src/engine.js'
import { html } from '../src/html.js'
import { clipboard } from '../src/html/clipboard.js'
import { shortlist } from '../src/html/shortlist.js'

function example(): Analysis {
  return {
    project: {
      root: '/absolute/private/root',
      files: [
        {
          path: 'src/ledger.ts',
          text: 'const secretSource = 1',
          bytes: 22,
          hash: 'fileHash',
          protected: false,
          ext: '.ts',
        },
      ],
      warnings: ['Could not parse an optional module.'],
    },
    summary: {
      name: 'ledger',
      files: 1,
      bytes: 22,
      protected: 0,
      eligible: 1,
      estimatedBytes: 15,
      languages: { TypeScript: 1 },
      review: 1,
    },
    findings: [
      {
        path: 'src/ledger.ts',
        line: 1,
        name: 'round',
        rule: 'ts.local',
        id: '00bb4d1142a0',
        title: 'Unused function',
        evidence: ['No references found.'],
        kind: 'code',
        risk: 'safe',
        bytes: 15,
        edits: [{ path: 'src/ledger.ts', start: 0, end: 22, replacement: 'privateReplacement' }],
      },
      {
        path: 'src/ledger.ts',
        line: 4,
        name: 'forward',
        rule: 'simplify.forwarder',
        id: '11cc4d1142a0',
        title: 'Consider forwarding directly',
        evidence: ['Arguments pass through unchanged.'],
        kind: 'simplify',
        risk: 'review',
        bytes: 9,
        related: [{ path: 'src/ledger.ts', line: 9, name: 'caller' }],
      },
    ],
    options: { exclude: ['internalGlob'] },
    fingerprint: 'd'.repeat(64),
    cached: false,
    elapsedMs: 42,
  }
}

function data(page: string) {
  return JSON.parse(page.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)![1])
}

// Exercise the exact client logic shipped in the HTML, without a browser.
function viewer(input: Analysis) {
  const page = html(input)
  expect(page).toContain(shortlist)
  const { findings, fingerprint, scoped } = data(page)
  const makeShortlist = new Script(shortlist + '\nmakeShortlist').runInNewContext()
  return { page, findings, scoped, picks: makeShortlist(fingerprint) }
}

describe('offline HTML report', () => {
  it('includes the public evidence without source contents, edits or local paths', () => {
    const input = example()
    Object.assign(input.findings[0], { text: 'privateSource' })
    Object.assign(input.findings[1].related![0], { edits: input.findings[0].edits })
    const page = html(input)
    expect(page).toBe(html(input))
    expect(page).not.toMatch(
      /secretSource|fileHash|privateSource|privateReplacement|internalGlob|absolute\/private|"edits"/,
    )
    expect(page).toContain('15 B')
    expect(page).toContain('Could not parse an optional module.')
    expect(data(page).findings).toMatchObject([
      { risk: 'safe', id: '00bb4d1142a0', evidence: ['No references found.'] },
      { risk: 'review', name: 'forward', related: [{ name: 'caller', line: 9 }] },
    ])
  })

  it('isolates paths, warnings, IDs and evidence from markup and executable code', () => {
    const input = example()
    const payload = '"\'><img src=x onerror=alert(1)></script><script>throw 1</script>&'
    input.project.warnings = [payload]
    input.summary.name = payload
    input.summary.languages = { [payload]: 1 }
    input.fingerprint = payload
    Object.assign(input.findings[0], {
      path: payload,
      name: payload,
      id: payload,
      evidence: [payload + '\u2028\u2029'],
    })
    const page = html(input)
    expect(page).not.toContain('<img')
    expect(page).not.toContain(payload)
    expect(page.match(/<script\b/g)).toHaveLength(2)
    expect(page.match(/<\/script>/g)).toHaveLength(2)
    expect(page).toContain('&lt;img')
    expect(data(page).findings[0]).toMatchObject({
      name: payload,
      path: payload,
      id: payload,
      evidence: [payload + '\u2028\u2029'],
    })
  })

  it('pins its inline assets and works without external libraries or network access', () => {
    const page = html(example())
    const app = page.match(/<script>([\s\S]*?)<\/script>/)![1]
    const style = page.match(/<style>([\s\S]*?)<\/style>/)![1]
    expect(() => new Script(app)).not.toThrow()
    expect(page).toContain("default-src 'none'")
    expect(page).toContain("script-src 'sha256-" + hash('sha256', app, 'base64') + "'")
    expect(page).toContain("style-src 'sha256-" + hash('sha256', style, 'base64') + "'")
    expect(page).not.toMatch(
      /\b(src|href)\s*=|@import|\bfetch\(|\.innerHTML\b|\.insertAdjacentHTML\b|eval\(/i,
    )
  })

  it.each([
    ['', '#F3F0E7', '#49E7AD'],
    ['-light', '#111413', '#007954'],
  ])('matches the wordmark%s master', (suffix, ink, green) => {
    const expected = readFileSync(
      new URL('../docs/assets/wordmark' + suffix + '.svg', import.meta.url),
      'utf8',
    ).trim()
    const logo = html(example()).match(/<svg [^>]+aria-label="Shrink Anything">.*?<\/svg>/)![0]
    expect(logo.replaceAll('var(--ink)', ink).replaceAll('var(--green)', green)).toEqual(expected)
  })

  it('represents an empty cached scan without an invented breakdown', () => {
    const input = example()
    input.findings = []
    input.cached = true
    input.project.warnings = []
    Object.assign(input.summary, { eligible: 0, review: 0, estimatedBytes: 0 })
    const page = html(input)
    expect(page).toContain('Cached scan')
    expect(page).toContain('No findings in this scan')
    expect(page).not.toContain('id="kinds"')
    expect(page).not.toContain('id="shortlist"')
    expect(data(page).findings).toEqual([])
  })
})

describe('offline review shortlist', () => {
  it('selects the complete read-only command when clipboard permission is denied', async () => {
    const { picks, findings, page } = viewer(example())
    expect(page).toContain(clipboard)
    picks.change(findings, true)
    const text = picks.commands().verify
    const feedback = { textContent: '' }
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce(undefined)
    const { copyButton, copyField } = new Script(clipboard + '\n({ copyButton, copyField })').runInNewContext(
      {
        el: () => ({ setAttribute: vi.fn(), focus: vi.fn(), select: vi.fn(), isConnected: true }),
        $: () => feedback,
        navigator: { clipboard: { writeText } },
      },
    )
    const field = copyField('Verification template', text)
    const button = copyButton('Copy template', text, 'Copy', field)
    await button.onclick()
    expect(writeText).toHaveBeenCalledWith(text)
    expect(field).toMatchObject({ readOnly: true, value: text })
    expect(field.focus).toHaveBeenCalledOnce()
    expect(field.select).toHaveBeenCalledOnce()
    expect(feedback.textContent).toContain('Text selected')
    await button.onclick()
    expect(field.select).toHaveBeenCalledOnce()
    expect(feedback.textContent).toBe('Copied to clipboard')
  })

  it('counts only independent edits and keeps hidden selections when another page changes', () => {
    const input = example()
    const [first, manual] = input.findings
    input.findings.push(
      { ...first, id: '00bb4d1142a1', bytes: 11 },
      { ...first, id: '00bb4d1142a2', bytes: 7, edits: [{ path: 'other.ts', delete: true }] },
    )
    const { picks, findings, page } = viewer(input)
    const [one, review, overlap, two] = findings
    expect(page).toContain('id="shortlist"')
    expect(page).toContain('id="open" aria-haspopup="dialog" disabled')
    expect(page).not.toContain('other.ts')
    expect(picks.canPick(review)).toBe(false)
    expect(overlap.status).toBe('overlap')
    expect(picks.canPick(overlap)).toBe(false)
    expect(picks.details(overlap)).toHaveLength(2)
    expect(picks.commands()).toBeUndefined()
    picks.change(findings.slice(0, 3), true)
    expect(picks.summary()).toMatchObject({ items: [one], bytes: 15 })
    picks.change([two, one, review], true)
    expect(picks.summary()).toEqual({ items: [one, two], bytes: 22, full: false })
    expect(picks.has(manual)).toBe(false)
    const ids = first.id + ',' + two.id
    expect(picks.commands()).toEqual({
      plan: 'shrink-anything plan --id ' + ids,
      verify: 'shrink-anything verify --expect ' + input.fingerprint + ' --id ' + ids + ' -- <trusted-check>',
    })
    picks.change([two], false)
    expect(picks.has(one)).toBe(true)
    expect(picks.commands().plan).toBe('shrink-anything plan --id ' + one.id)
    picks.change([one], false)
    expect(picks.commands()).toBeUndefined()
    picks.change(findings, true)
    picks.clear()
    expect(picks.commands()).toBeUndefined()
  })

  it('bounds copied commands without splitting IDs and releases space after removal', () => {
    const input = example()
    input.findings = Array.from({ length: 101 }, (_, i) => ({
      ...input.findings[0],
      id: i.toString(16).padStart(12, '0'),
      edits: [{ path: 'entry-' + i, delete: true }],
    }))
    const { picks, findings, scoped } = viewer({ ...input, options: {} })
    expect(scoped).toBe(false)
    expect(picks.change(findings, true)).toBe(true)
    expect(picks.summary()).toMatchObject({ full: true, bytes: 1500 })
    expect(picks.commands().plan).toMatch(/^shrink-anything plan --id [a-f0-9]{12}(,[a-f0-9]{12}){99}$/)
    expect(picks.commands().verify.length).toBeLessThan(1500)
    expect(picks.has(findings[100])).toBe(false)
    picks.change([findings[0]], false)
    expect(picks.change([findings[100]], true)).toBe(false)
    expect(picks.has(findings[100])).toBe(true)
  })

  it('never promotes project strings or malformed values into commands', () => {
    const input = example()
    input.fingerprint += ' && echo bad'
    input.options = { only: ['code'], exclude: ['private pattern'] }
    const [first] = input.findings
    first.path = '$(project-value)'
    first.title = '&& echo project-title'
    input.findings.push(
      { ...first, id: 'af0136b42001\x1b[0m' },
      { ...first, id: 'af0136b42002 && echo bad' },
      { ...first, id: 'af0136b42003' },
      { ...first, id: 'af0136b42003' },
    )
    const { page, picks, findings, scoped } = viewer(input)
    expect(scoped).toBe(true)
    expect(page).toContain('This scan used filters')
    expect(page).not.toContain('private pattern')
    for (const item of findings.slice(2)) expect(picks.details(item)).toEqual([])
    expect(picks.details({ ...findings[0], id: first.id + ' && echo bad' })).toEqual([])
    picks.change(findings, true)
    expect(picks.commands()).toEqual({ plan: 'shrink-anything plan --id ' + first.id, verify: undefined })
  })

  it('adds --surface only for the surface export rule and never offers to plan it', () => {
    const input = example()
    const [ready, manual] = input.findings
    const surface = { ...manual, kind: 'code' as const, rule: 'ts.unused-export', id: 'cafed00d1100' }
    input.findings.push(surface)
    const { picks, findings } = viewer(input)
    expect(picks.details(findings[0])).toEqual([
      ['Copy explain command', 'shrink-anything explain ' + ready.id],
      ['Copy plan command', 'shrink-anything plan --id ' + ready.id],
    ])
    expect(picks.details(findings[1])).toEqual([
      ['Copy explain command', 'shrink-anything explain ' + manual.id],
    ])
    expect(picks.details(findings[2])).toEqual([
      ['Copy explain command', 'shrink-anything explain ' + surface.id + ' --surface'],
    ])
    const review = viewer({ ...input, findings: [surface, manual] })
    expect(review.page).not.toContain('id="shortlist"')
    review.picks.change(review.findings, true)
    expect(review.picks.commands()).toBeUndefined()
  })
})
