import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { expect, onTestFinished, test } from 'vitest'
import { bundleVerdict } from '../src/bundle/display.js'
import { planImports } from '../src/bundle/imports.js'
import { optimizeBundle, type BundleReport } from '../src/bundle/index.js'
import { discover } from '../src/discover.js'
import { palette } from '../src/display.js'
import { bundleChanges } from '../src/edits.js'
import { bundlePage } from '../src/explorer/bundle.js'

const barrel = `import * as z from './external.js'
export * from './external.js'
export { z, z as default }
`
const schema = "import { z } from 'zod'; export const key = z.string()"

function app() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shrink-bundle-guards-')))
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }))
  const put = (path: string, text: string) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const install = (dir: string, manifest: object) => {
    const pkg = dir + 'node_modules/zod/'
    put(pkg + 'package.json', JSON.stringify({ name: 'zod', version: '4.6.7', type: 'module', ...manifest }))
    put(pkg + 'index.js', barrel)
    put(pkg + 'external.js', 'export const string = () => "same"; export class ZodString {}')
  }
  install('', { exports: { '.': { import: './index.js' } } })
  return { root, put, install }
}

test('import-equals aliases need a runtime namespace even when they use qualified names', async () => {
  const { root, put } = app()
  // Turning either import into a type-only declaration introduces TS1380.
  const alias = 'export import Runtime = z.ZodString'
  put('named.ts', schema + '\n' + alias)
  put('lifted.ts', "import * as z from 'zod'\nconst { string } = z\nexport const key = string()\n" + alias)
  put('erased.ts', schema + '\nexport type Output = z.ZodString')
  const project = await discover(root)
  const { candidates } = await planImports(project)
  expect(bundleChanges(project, candidates).map((change) => change.path)).toEqual(['erased.ts'])
})

test('a different ESM entry overrides a valid-looking barrel in the installed package', async () => {
  const { root, put, install } = app()
  put('normal.ts', schema)
  for (const [dir, exports] of [
    ['conditional/', { '.': { import: './other.js' } }],
    ['direct/', './other.js'],
    ['subpath/', { '.': './index.js', './mini': { import: './other.js' } }],
  ] as const) {
    install(dir, { exports })
    put(dir + 'node_modules/zod/mini/index.js', barrel)
    put(dir + 'node_modules/zod/mini/external.js', 'export const string = () => "same"')
    put(
      dir + 'node_modules/zod/other.js',
      'export const z = { string: () => "aggregate" }; export const string = () => "named"',
    )
    put(dir + 'app.ts', dir === 'subpath/' ? schema.replace('zod', 'zod/mini') : schema)
  }
  const project = await discover(root)
  const { candidates } = await planImports(project)
  expect(bundleChanges(project, candidates).map((change) => change.path)).toEqual(['normal.ts'])
})

test('an explicit named re-export can override the member provided by export star', async () => {
  const { root, put } = app()
  put('app.ts', schema)
  put('node_modules/zod/custom.js', 'export const customString = () => "override"')
  put('node_modules/zod/index.js', barrel + "export { customString as string } from './custom.js'")
  // z.string() still resolves to external.js, but the named import resolves to custom.js.
  const { candidates } = await planImports(await discover(root))
  expect(candidates).toEqual([])
})

test('a reviewed fingerprint binds the trial budget and command timeout', async () => {
  const { root, put } = app()
  put('app.ts', schema)
  put('build.cjs', "require('node:fs').writeFileSync('bundle.bin', 'output')")
  const options = {
    argv: [process.execPath, 'build.cjs'],
    measure: 'bundle.bin',
    maxRuns: 1,
    timeoutMs: 10_000,
  }
  const first = await optimizeBundle(root, options)
  expect(first.verification.baseline.ok).toBe(true)
  for (const change of [{ maxRuns: 5 }, { timeoutMs: 20_000 }]) {
    await expect(optimizeBundle(root, { ...options, ...change, expect: first.fingerprint })).rejects.toThrow(
      /plan changed/i,
    )
  }
}, 30_000)

// Keep repeated measurements identical so the tests exercise consistency
// within each pair, in addition to the comparison between the two runs.
function report(): BundleReport {
  const data: BundleReport = JSON.parse(
    readFileSync(new URL('../docs/evidence/git-town.json', import.meta.url), 'utf8'),
  )
  for (const run of [data.verification, data.confirmation!]) {
    run.measurement = data.measurement
    run.baseline.build = data.measurement!.before
    run.trials[0].check.build = data.measurement!.after
  }
  return data
}

test('nonzero savings and remaining bytes stay visible at both rounding boundaries', () => {
  const sample = (bytes: number) => ({ bytes, gzipBytes: gzipSync('x'.repeat(bytes)).length })
  for (const [before, after, label, escaped] of [
    [2000, 1, '>99.9%', '&gt;99.9%'],
    [10000, 9999, '<0.1%', '&lt;0.1%'],
  ] as const) {
    const data = report()
    const m = data.measurement!
    Object.assign(m.before, sample(before))
    Object.assign(m.after!, sample(after))
    m.saved!.bytes = before - after
    m.saved!.gzipBytes = m.before.gzipBytes - m.after!.gzipBytes
    expect(bundleVerdict(data, palette(false))).toContain(label)
    expect(bundlePage('demo', data)).toContain(escaped)
  }
})

test('repeating a failed check or losing tests twice cannot confirm savings', () => {
  for (const change of [{ tests: 1 }, { tests: undefined }, { code: 2 }]) {
    const data = report()
    for (const run of [data.verification, data.confirmation!]) {
      Object.assign(run.trials[0].check, change)
    }
    expect(bundlePage('demo', data)).toContain('No confirmed savings')
  }
})

test('identical repeats cannot validate impossible output counts, hashes or thresholds', () => {
  for (const scenario of ['empty', 'hash', 'gzip']) {
    const data = report()
    const m = data.measurement!
    if (scenario === 'empty') {
      m.after!.files = 0
      m.saved!.files = m.before.files
    } else if (scenario === 'hash') {
      m.after!.fingerprint = m.before.fingerprint
    } else {
      m.minGzipSaved = -100
      m.after!.gzipBytes = m.before.gzipBytes + 10
      m.saved!.gzipBytes = -10
    }
    const html = bundlePage('demo', data)
    expect(html, scenario).toContain('No confirmed savings')
    expect(html).not.toContain('class="gain"')
  }
})
