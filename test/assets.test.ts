import { hash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeAssetOptimizations, compactJson, optimizePng, protectedAssets } from '../src/assets/index.js'
import { discover, sourceFile } from '../src/discover.js'
import { changesFor, normalize } from '../src/edits.js'
import { check, deliver, report, scan, type ScanOptions } from '../src/engine.js'
import type { Project } from '../src/model.js'
import { undo } from '../src/transaction/index.js'

describe('JSON data compaction', () => {
  it('keeps duplicates, number spellings, escapes, key order, exact UTF-8 and BOM', () => {
    const raw =
      '\ufeff { "z": -0, "4" : 90071992547409931234,\r\n' +
      '\t"z": 1.210e+900, "🌙": "a  \\" b\\\\\\t\\n\\uD802  c  ", "2": true } \n'
    const expected =
      '\ufeff{"z":-0,"4":90071992547409931234,"z":1.210e+900,' +
      '"🌙":"a  \\" b\\\\\\t\\n\\uD802  c  ","2":true}'
    const input = Buffer.from(raw)
    const compact = compactJson(input)!
    expect(compact.toString()).toBe(expected)
    expect(input.toString()).toBe(raw)
    expect(compactJson(compact)).toBeUndefined()
  })

  it('does not repair invalid syntax or corrupt invalid UTF-8', () => {
    for (const raw of [
      '',
      '{}',
      '[ 01 ]',
      ' 1 2 ',
      '{ "a": 1, }',
      '{ /* comment */ }',
      '{"a": "x\n"} ',
      '[ \u00a0null ]',
      '{ "unterminated": "x }',
      ' NaN ',
      '\u0000 {} ',
    ])
      expect(compactJson(Buffer.from(raw))).toBeUndefined()
    expect(compactJson(Buffer.from([0x22, 0xff, 0x22, 32]))).toBeUndefined()
    expect(compactJson(Buffer.alloc(2 * 1024 * 1024 + 1, 32))).toBeUndefined()
  })

  it('matches compact serialization of generated JSON values without altering string contents', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const input = Buffer.from('\n' + JSON.stringify(value, null, '\t') + '\r\n')
        expect(compactJson(input)?.toString()).toBe(JSON.stringify(value))
      }),
      { seed: 150, numRuns: 120 },
    )
  })
})

const temporary: string[] = []
async function fixture(files: Record<string, Buffer | string>) {
  const root = await mkdtemp(join(tmpdir(), 'shrink-assets-'))
  temporary.push(root)
  for (const [path, data] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), data)
  }
  return root
}
afterEach(async () => {
  for (const root of temporary.splice(0)) await rm(root, { force: true, recursive: true, maxRetries: 3 })
})

function chunk(type: string, value: Buffer) {
  const bytes = Buffer.alloc(value.length + 12)
  bytes.writeUInt32BE(value.length)
  bytes.write(type, 4)
  value.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}
const image = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  chunk('IHDR', Buffer.from('00000010000000100806000000', 'hex')),
  chunk('IDAT', deflateSync(Buffer.alloc(16 * 65), { level: 0 })),
  chunk('IEND', Buffer.alloc(0)),
])
const pretty = '{ "message" : "café 🌟" }\n'

describe('asset plans', () => {
  it('respects protected inputs, content-hashed names, config and data-only scope', async () => {
    const root = await fixture({
      'icons/foo.9.png': image,
      'icons/wordmark.00bb37da.png': image,
      'public/2b40e8b6/brand.png': image,
      'icons/mark-BtX3hXzP.png': image,
      'data/data.ab1299ff.json': pretty,
      'icons/stamp.png': image,
      'icons/stamp.png.sha256': 'signed',
      '.hidden/banner.png': image,
      'tests/logo.png': image,
      'ignored.png': image,
      'data/ignored.json': pretty,
      'data/generated/i18n.json': pretty,
      'locales/en.json': pretty,
      'assets/data/regions.json': pretty,
      'docs/data/package.json': pretty,
      'docs/data/package-lock.json': pretty,
      'docs/data/tsconfig.app.json': pretty,
      'docs/data/manifest.json': pretty,
      'data/.secret.json': pretty,
      'data/local.json': pretty,
      'data/local.json.asc': 'signed',
      'app.json': pretty,
      'manual.svg': '<svg/>',
      '.shrinkignore': 'ignored.png\n',
    })
    const project = await discover(root, { exclude: ['data/ignored.json'] })
    expect(await protectedAssets(project)).toContain('icons/stamp.png')
    const plans = await analyzeAssetOptimizations(project)
    expect(plans.map((p) => p.path)).toEqual(['assets/data/regions.json', 'locales/en.json'])
  })

  it('limits dedicated data extensions to recognizable JSON envelopes', async () => {
    const root = await fixture({
      'world.geojson': '{ "type" : "FeatureCollection", "features" : [] }',
      'cities.topojson': '{ "type" : "Topology", "arcs" : [], "objects" : {} }',
      'model.gltf': '{ "asset" : { "version": "2.0" }, "extras": { "radius": 4.500e-2 } }',
      'unsupported.glb': pretty,
      'metadata.gltf': '{ "asset" : { "version": "2.0" } }',
      'wrong-version.gltf': '{ "asset" : { "version": 2 } }',
      'bad-topology.topojson': '{ "type": "Topology", "objects": 1 }',
      'truncated.gltf': '{ "asset": { "version": "2.0" }',
      'binary.gltf': Buffer.from([0, 1, 2, 3]),
      'other.geojson': pretty,
      'missing-points.geojson': '{ "type" : "Point" }',
      'no-features.geojson': '{ "type" : "FeatureCollection" }',
    })
    const project = await discover(root)
    const plans = await analyzeAssetOptimizations(project)
    expect(plans.map((p) => p.path)).toEqual(['cities.topojson', 'model.gltf', 'world.geojson'])
    const model = changesFor(project, normalize(project, plans)).find((c) => c.path === 'model.gltf')
    expect(model?.after?.toString()).toContain('"radius":4.500e-2')
  })

  it('checks service workers, revision records and protected manifests for encoded references', async () => {
    const root = await fixture({
      'public/a b.png': image,
      'public/safe.png': image,
      'static/hero.png': image,
      'data/english.json': pretty,
      'sw.js': 'self.assets = ["/static/hero.png?v=7"]',
      'scripts/cache.js': 'const entries = [{url: "https://cdn.invalid/a%20b.png", revision:"v1"}]',
      'tests/page.html': '<link href="data/english.json" integrity="sha256-unknown"/>',
    })
    const plans = await analyzeAssetOptimizations(await discover(root))
    expect(plans.map((p) => p.path)).toEqual(['public/safe.png'])
  })

  it.each(['sha256', 'sha384', 'sha512'])(
    'protects exact %s SRI references without a shared path',
    async (algorithm) => {
      const root = await fixture({
        'icon.png': image,
        'data/fr.json': pretty,
        'index.html':
          '<script integrity="' + algorithm + '-' + hash(algorithm, image, 'base64') + '"></script>',
      })
      const protectedPaths = new Set<string>()
      const plans = await analyzeAssetOptimizations(await discover(root), {}, protectedPaths)
      expect(protectedPaths).toContain('icon.png')
      expect(plans.map((p) => p.path)).toEqual(['data/fr.json'])
    },
  )

  it('skips SHA-256 consumers and fails closed on opaque known integrity manifests', async () => {
    const root = await fixture({
      'icons/icon.png': image,
      'data/fr.json': pretty,
      'index.ts': 'const digest = "' + hash('sha256', pretty) + '"',
    })
    const plans = await analyzeAssetOptimizations(await discover(root))
    expect(plans.map((p) => p.path)).toEqual(['icons/icon.png'])
    await writeFile(join(root, 'precache-manifest.js'), Buffer.from([0xff, 0]))
    const project = await discover(root)
    expect(await analyzeAssetOptimizations(project)).toEqual([])
    expect(project.warnings.join(' ')).toContain('Integrity references')
  })

  it('keeps integrity-protected assets out of inventory deletions in asset mode', async () => {
    const root = await fixture({
      'index.html': '<p>no images</p>',
      'historic.png': image,
      'historic.png.sha256': 'signed',
    })
    const findings = (await scan(root, { only: ['asset'], assets: true })).findings
    expect(findings.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
  })

  it('protects digest-only references to duplicate media, including non-PNGs', async () => {
    const body = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9])
    const root = await fixture({
      'index.html': '<p data-value="sha384-' + hash('sha384', body, 'base64') + '"></p>',
      'a.jpg': body,
      'b.jpg': body,
      'a.png': image,
      'b.png': image,
      'b.png.sig': 'signed',
    })
    const cases: ScanOptions[] = [
      { only: ['duplicate'] },
      { only: ['duplicate'], assets: true },
      { only: ['duplicate', 'asset'], assets: true },
    ]
    for (const options of cases) {
      const { findings } = await scan(root, options)
      const duplicates = findings.filter((f) => f.rule === 'inventory.identical-file')
      expect(duplicates.map((f) => f.path).sort()).toEqual(['b.jpg', 'b.png'])
      expect(duplicates.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
    }
  })

  it('avoids reading binaries for static evidence and retains unchecked media on SRI limits', async () => {
    const entry = { path: 'media.jpg', protected: false }
    const file = sourceFile(entry, { hash: hash('sha256', image), length: 8 * 1024 * 1024 + 1 })
    const project: Project = {
      root: 'not-a-checkout',
      warnings: [],
      files: [file],
      readBinary: async () => {
        throw new Error('unexpected read')
      },
    }
    expect(await protectedAssets(project)).toEqual(new Set())
    const marker = Buffer.from('sha512-' + hash('sha512', 'other', 'base64'))
    project.files.push(sourceFile({ path: 'index.html', protected: false }, marker))
    expect(await protectedAssets(project)).toEqual(new Set(['media.jpg']))
    expect(project.warnings.join(' ')).toContain('Protected 1 unchecked')
    await expect(protectedAssets(project, AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop')
  })

  it('verifies a mixed opt-in plan in a copy, delivers and restores both files exactly', async () => {
    const root = await fixture({
      'public/logo.PNG': image,
      'logo-copy.png': image,
      'locales/en.json': pretty,
    })
    const project = await discover(root)
    const plans = await analyzeAssetOptimizations(project)
    expect(plans.map((p) => p.rule)).toEqual(['assets.json', 'assets.png', 'assets.png'])
    expect((await readFile(join(root, 'public/logo.PNG'))).equals(image)).toBe(true)
    const findings = normalize(project, plans)
    const changes = changesFor(project, structuredClone(findings))
    expect(changes).toHaveLength(3)
    expect(findings.every((f) => f.bytes > 0 && f.risk === 'safe')).toBe(true)
    const ordinary = await scan(root, { only: ['asset'] })
    expect(ordinary.findings.some((f) => f.rule.startsWith('assets.'))).toBe(false)
    const analysis = await scan(root, { only: ['asset'], assets: true })
    const publicReport = JSON.stringify(report(analysis))
    expect(publicReport).not.toContain('iVBORw')
    expect(publicReport).not.toContain('café')
    const verification = await check(
      analysis,
      findings.map((f) => f.id),
      {
        argv: [
          process.execPath,
          '-e',
          [
            "const read = require('node:fs').readFileSync",
            "const assert = require('node:assert/strict')",
            "assert.equal(JSON.parse(read('locales/en.json')).message,'café 🌟')",
            "assert.equal(read('public/logo.PNG').readUInt32BE(16),16)",
            "assert.ok(read('public/logo.PNG').equals(read('logo-copy.png')))",
          ].join('\n'),
        ],
        timeoutMs: 15_000,
        maxRuns: 1,
      },
    )
    expect(verification.accepted).toHaveLength(3)
    expect(await readFile(join(root, 'public/logo.PNG'))).toEqual(image)
    const session = await deliver(analysis, verification)
    expect(await readFile(join(root, 'public/logo.PNG'))).toEqual(optimizePng(image))
    expect(await readFile(join(root, 'locales/en.json'), 'utf8')).toBe('{"message":"café 🌟"}')
    expect(await analyzeAssetOptimizations(await discover(root))).toEqual([])
    await undo(project.root, session.id)
    expect(await readFile(join(root, 'public/logo.PNG'))).toEqual(image)
    expect(await readFile(join(root, 'locales/en.json'), 'utf8')).toBe(pretty)
  }, 30_000)

  it('rechecks every hash even for duplicate PNGs', async () => {
    const root = await fixture({ 'a.png': image, 'b.png': image })
    const project = await discover(root)
    await writeFile(join(root, 'b.png'), Buffer.alloc(image.length))
    await expect(analyzeAssetOptimizations(project)).rejects.toThrow(/changed.*b\.png/)
  })

  it('ignores existing hardlinks and rejects a link created after discovery', async ({ skip }) => {
    const root = await fixture({ 'a.png': image })
    const project = await discover(root)
    try {
      await link(join(root, 'a.png'), join(root, 'c.png'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires hardlink support')
      throw error
    }
    await expect(analyzeAssetOptimizations(project)).rejects.toThrow(/link/)
    expect(await analyzeAssetOptimizations(await discover(root))).toEqual([])
  })

  it('reads historical images from the snapshot only and rejects mismatched bytes', async () => {
    const project: Project = {
      root: 'not-a-checkout',
      warnings: [],
      files: [sourceFile({ path: 'image.png', protected: false }, image)],
      readBinary: async (path) => {
        expect(path).toBe('image.png')
        return image
      },
    }
    expect(await analyzeAssetOptimizations(project)).toMatchObject([{ rule: 'assets.png' }])
    project.readBinary = async () => Buffer.alloc(image.length)
    await expect(analyzeAssetOptimizations(project)).rejects.toThrow(/changed/)
  })

  it('allows cancellation before any binary read', async () => {
    const controller = new AbortController()
    const project: Project = {
      root: 'not-a-checkout',
      warnings: [],
      files: [sourceFile({ path: 'image.png', protected: false }, image)],
      readBinary: async () => {
        throw new Error('unexpected read')
      },
    }
    await expect(
      analyzeAssetOptimizations(project, {
        signal: controller.signal,
        progress: () => controller.abort(new Error('stop')),
      }),
    ).rejects.toThrow('stop')
  })

  it('caps work on large sets and reports the skipped count', async () => {
    const compact = sourceFile({ path: 'data/example.json', protected: false }, Buffer.from('{}'))
    const project: Project = {
      root: '.',
      warnings: [],
      files: Array.from({ length: 4099 }, (_, i) => ({ ...compact, path: 'data/part' + i + '.json' })),
    }
    expect(await analyzeAssetOptimizations(project)).toEqual([])
    expect(project.warnings.join(' ')).toContain('Skipped 3 file(s)')
  })
})
