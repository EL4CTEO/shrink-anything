import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import type { BundleReport } from '../src/bundle/index.js'
import { bundlePage } from '../src/explorer/bundle.js'
import { wordmark } from '../src/html.js'

function report(name = 'git-town'): BundleReport {
  return JSON.parse(readFileSync(new URL('../docs/evidence/' + name + '.json', import.meta.url), 'utf8'))
}

it('compares both independently reproduced outputs without mixing in source changes', () => {
  const data = report()
  const original = structuredClone(data)
  const html = bundlePage('git-town/action', data)
  expect(data).toEqual(original)
  expect(bundlePage('git-town/action', data)).toBe(html)
  expect(html).toContain(wordmark)
  for (const label of [
    'git-town/action',
    'Verified twice',
    'Output fingerprints match across runs',
    '23.9%',
    '18.6%',
    '570.3 KiB saved',
    '78.6 KiB saved',
    '2,438,724 B',
    '1,854,750 B',
    '433,984 B',
    '353,455 B',
    '583,974 B raw',
    '80,529 B gzip',
    '+22 B',
    '2 source files',
    'zod@4.6.7',
    'src/config.ts',
    'src/locations/types.ts',
    'enum',
  ])
    expect(html).toContain(label)
  expect(html.match(/18 tests/g)).toHaveLength(4)
  for (const identity of [data.measurement!.before.fingerprint, data.measurement!.after!.fingerprint]) {
    expect(html.split(identity)).toHaveLength(3)
  }
  expect(html).toContain('Original files unchanged')
})

it('renders a verified file target with its output path and no command or patch metadata', () => {
  const data = report('capacitor')
  data.session = { paths: ['private.ts'], createdAt: '', summary: 'irrelevant data', id: 'local-id' }
  const html = bundlePage('server', data)
  expect(html).toContain('dist/worker.js')
  expect(html).toContain('36.1%')
  expect(html).toContain('35.5%')
  expect(html).toContain('Changes applied')
  expect(html).not.toMatch(/local-id|private\.ts|irrelevant data|npm ci|worker\.patch|worker-check\.mjs/)
})

it('ignores a failed intermediate trial when the final selection is confirmed', () => {
  const data = report()
  data.verification.trials.unshift({
    ids: ['other'],
    check: {
      code: 1,
      durationMs: 80,
      ok: false,
      tests: 2,
      output: 'DO NOT SHARE',
    },
  })
  data.verification.rejected.push('other')
  data.candidates.push({ id: 'other', name: 'other-package', files: [] })
  const html = bundlePage('project', data)
  expect(html).toContain('Verified twice')
  expect(html).toContain('Rejected')
  expect(html).toContain('Check exited with code 1')
  expect(html).not.toContain('DO NOT SHARE')
})

it('withholds savings on missing, inconsistent, unstable or rejected measurements', () => {
  const variations: ((r: BundleReport) => void)[] = [
    (r) => {
      delete r.confirmation
    },
    (r) => {
      delete r.measurement
    },
    (r) => {
      r.status = 'unstable'
    },
    (r) => {
      r.status = 'rejected'
    },
    (r) => {
      r.confirmation!.baseline.ok = false
    },
    (r) => {
      r.confirmation!.baseline.tests = 15
    },
    (r) => {
      r.confirmation!.trials[0].check.tests = 19
    },
    (r) => {
      r.confirmation!.trials[0].check.build!.fingerprint = 'a'.repeat(64)
    },
    (r) => {
      r.confirmation!.trials[0].check.ok = false
    },
    (r) => {
      r.verification.trials[0].ids = []
    },
    (r) => {
      r.confirmation!.accepted = []
    },
    (r) => {
      r.measurement!.saved!.gzipBytes++
    },
    (r) => {
      for (const m of [r.measurement!, r.confirmation!.measurement!, r.verification.measurement!])
        m.minSaved = 1_000_000
    },
  ]
  for (const change of variations) {
    const data = report()
    change(data)
    const html = bundlePage('demo', data)
    expect(html).toContain('No confirmed savings')
    expect(html).not.toMatch(/Verified twice|KiB saved|Verified reduction|23\.9%|18\.6%|class="gain"/)
  }
})

it('shows baseline failures, missed size requirements, skipped files and empty states', () => {
  const data = report()
  delete data.measurement
  delete data.confirmation
  data.status = 'rejected'
  data.verification.accepted = []
  data.verification.rejected = [data.candidates[0].id]
  data.verification.trials[0].check.ok = false
  data.verification.trials[0].check.reason = 'Build saved -9 gzip bytes. Required at least 0.'
  data.skipped = [{ path: 'src/ui.tsx', reason: 'Indirect icon access.' }]
  const rejected = bundlePage('demo', data)
  expect(rejected).toContain('Gzip requirement missed')
  expect(rejected).toContain('src/ui.tsx')
  expect(rejected).toContain('Indirect icon access.')
  data.status = 'unchanged'
  data.candidates = []
  data.skipped = []
  data.verification.trials = []
  delete data.verification.baseline.tests
  const unchanged = bundlePage('demo', data)
  expect(unchanged).toContain('No import groups to inspect')
  expect(unchanged).toContain('No test count was recognized')
  data.status = 'failed'
  data.verification = {
    baseline: {
      ok: false,
      code: null,
      durationMs: 1000,
      reason: 'Check timed out after 1000 ms',
      output: 'hidden',
    },
    trials: [],
    accepted: [],
    rejected: [],
    skipped: [],
  }
  const failed = bundlePage('demo', data)
  expect(failed).toContain('Baseline failed')
  expect(failed).toContain('Check timed out')
  expect(failed).not.toMatch(/KiB saved|undefined|NaN|Infinity/)
})

it('keeps script and stylesheet hashes exact, escapes hostile strings and omits local data', () => {
  const data = report()
  const injected = '</script><img src=x onerror="bad()">&\u202e'
  data.patch = 'C:\\private\\secret.patch'
  data.warnings = ['Warning from /home/private/secret', injected]
  data.candidates[0].name = injected
  data.candidates[0].files[0].path = '\\\\private\\server\\more'
  data.candidates[0].files[1].members.push(injected)
  data.skipped = [{ path: '/home/private/name', reason: injected }]
  data.verification.baseline.output = 'CONSOLE_PRIVATE'
  data.confirmation!.trials[0].check.reason = 'Check changed project input: PRIVATE_PATH'
  data.confirmation!.trials[0].check.output = 'LOG_PRIVATE'
  const html = bundlePage(injected, data)
  expect(html).toContain('&lt;/script&gt;&lt;img')
  expect(html).not.toMatch(
    /<img|<script[^>]+src=|<link |private|PRIVATE|\.patch|\u202e|unsafe-inline|unsafe-eval|innerHTML|eval\(/,
  )
  expect(html).toContain("default-src 'none'")
  expect(html).toContain("base-uri 'none'")
  expect(html).toContain("form-action 'none'")
  for (const tag of ['style', 'script']) {
    const matches = Array.from(html.matchAll(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'g')))
    expect(matches).toHaveLength(1)
    expect(html).toContain(tag + "-src 'sha256-" + hash('sha256', matches[0][1], 'base64') + "'")
  }
  expect(bundlePage('C:\\local\\top-secret', data)).not.toContain('top-secret')
})
