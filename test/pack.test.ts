import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { applyPatch } from 'diff'
import { afterEach, expect, test } from 'vitest'
import { optimizePack, packReviewKinds, renderPack } from '../src/pack/index.js'
import { classify } from '../src/pack/classify.js'
import { appendRules, parseManifest } from '../src/pack/manifest.js'
import { exclusionRules, matchesPlan, planPatch } from '../src/pack/plan.js'
import { protect } from '../src/pack/protect.js'
import { inPackageCopy, writeTrial } from '../src/pack/snapshot.js'

const temp: string[] = []
const pkg = { name: '@example/pack-check', version: '1.0.0', main: './index.js' }
const manifest = JSON.stringify(pkg)
const entry = (path: string) => ({ path, bytes: 42, mode: 0o644 })
const classifyAll = (path: string) => classify(entry(path), new Set(packReviewKinds))

async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'shrink-pack-test-'))
  temp.push(root)
  const contents: Record<string, string> = {
    'package.json': manifest,
    'index.js': 'module.exports = 1',
    ...files,
  }
  for (const [path, content] of Object.entries(contents)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return { root, files: Object.keys(contents).sort().map(classifyAll) }
}

afterEach(async () => {
  for (const dir of temp.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 4 })
})

test('only opt-in code, guides and narrowly defined development files become candidates', () => {
  for (const path of [
    'test/index.js',
    'src/a.spec.mts',
    'src/a.bench.ts',
    'examples/demo.jsx',
    'docs/intro.md',
  ])
    expect(classify(entry(path), new Set()).action).toBe('review')
  for (const path of [
    'test/fixtures/helpers.js',
    'examples/__mocks__/person.ts',
    'docs/NOTICE.md',
    'test/LICENSE.js',
    'docs/README.md',
    'docs/third-party-notices.md',
    'bench/package.json',
    'test/testdata/sample.ts',
    'test/image.png',
    'test/dictionary.json',
    'test/index.d.ts',
    'examples/client.js.map',
    'examples/[part].js',
    'assets/test.css',
    'src/contest.js',
    'coverage/index.js',
    'tsconfig.json',
  ])
    expect(classifyAll(path).action, path).toBe('keep')
  for (const path of ['.github/workflows/ci.yml', 'coverage/lcov.info', 'eslint.config.js'])
    expect(classify(entry(path), new Set()).action).toBe('exclude')
})

test('package contracts and references rescue transitive helpers while prose and bundle IDs do not', async () => {
  const { root, files } = await fixture({
    'index.js': "require('./tests/runner'); require(42); const s = 'tests'",
    'tests/runner.js': "export * from './helper.js'",
    'tests/helper.js': '',
    'tests/cli.js': '',
    'tests/browser.js': '',
    'tests/declared.js': '',
    'tests/standalone.js': '',
    'tests/entry.js': '',
    'tests/install.js': '',
    'examples/demo.js': '',
    'README.md': 'The tests and examples are useful. [guide](docs/intro%2Emd)',
    'docs/intro.md': '',
    'docs/extra.md': '',
  })
  expect(
    await protect(root, files, {
      ...pkg,
      files: ['tests/declared.js'],
      bin: { run: 'tests/cli.js' },
      exports: { '.': { default: './index.js', browser: './tests/browser.js' }, './demos/*': './examples/*' },
      imports: { '#internal': './tests/entry.js' },
      scripts: { postinstall: 'npm run setup', setup: 'node ./tests/install.js' },
    }),
  ).toEqual([])
  expect(exclusionRules(files)).toEqual(['docs/extra.md', 'tests/standalone.js'])
})

test('extensionless bin consumers and wildcard contracts protect shipped files', async () => {
  const { root, files } = await fixture({
    'tools/start': "#!/usr/bin/env node\nrequire('../tests/setup')",
    'tests/setup.js': '',
    'tests/extra.js': '',
    'docs/helper.md': '',
  })
  expect(
    await protect(root, files, {
      ...pkg,
      bin: './tools/start',
      exports: { './help/*': './docs/*', './unbuilt/*': './dist/*' },
    }),
  ).toEqual(['exports'])
  expect(exclusionRules(files)).toEqual(['tests/extra.js'])
})

test('computed loads, nested manifests and unbuilt entry points stay visible', async () => {
  const { root, files } = await fixture({
    'lib/package.json': JSON.stringify({ main: './tests/entry.js' }),
    'lib/tests/entry.js': 'require(name)',
    'lib/tests/helper.js': '',
  })
  expect(await protect(root, files, { ...pkg, main: './dist/unbuilt.js' })).toEqual(['main'])
  expect(files.find((file) => file.path === 'lib/tests/entry.js')?.category).toBe('entry points')
  expect(files.find((file) => file.path === 'lib/tests/helper.js')?.reason).toMatch(/Computed/)
  expect(exclusionRules(files)).toEqual([])
})

test('preserves legal documents by name, manifest reference and content', async () => {
  const { root, files } = await fixture({
    'docs/ThirdPartyNotices.md': '',
    'docs/Acknowledgements.md': '',
    'docs/BSD.md': 'Redistribution and use in source and binary forms',
    'docs/rights.md': 'Custom terms',
    'docs/ATTRIBUTIONS.md': '',
    'docs/GPL.md': 'SPDX-License-Identifier: GPL-3.0-or-later',
    'docs/COPYING.LESSER.md': '',
    'docs/tutorial.md': 'A guide',
  })
  expect(await protect(root, files, { ...pkg, license: 'SEE LICENSE IN docs/rights.md' })).toEqual([])
  expect(exclusionRules(files)).toEqual(['docs/tutorial.md'])
})

test('literal file reads keep only the referenced path while a dynamic load prevents exclusions', async () => {
  const { root, files } = await fixture({
    'bin/start.js': "readFileSync(join(import.meta.dirname, '..', 'docs', 'help.md'))",
    'index.js': "readFileSync(new URL('./docs/intro.md', import.meta.url))",
    'docs/intro.md': '',
    'docs/help.md': '',
    'docs/extra.md': '',
  })
  await protect(root, files, pkg)
  expect(exclusionRules(files)).toEqual(['docs/extra.md'])
  await writeFile(join(root, 'index.js'), "readFileSync(path.join(__dirname, 'docs', key))")
  await protect(root, files, pkg)
  expect(exclusionRules(files)).toEqual([])
})

test('compresses paths only where every packed match can leave', () => {
  const files = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/fixtures/a.js', 'bench/a.js', 'bench/b.js'].map(
    classifyAll,
  )
  expect(exclusionRules(files)).toEqual(['bench/**', 'tests/*.test.ts'])
  files[0].action = 'keep'
  expect(exclusionRules(files)).toEqual(['bench/**', 'tests/b.test.ts'])
  const many = Array.from({ length: 10_000 }, (_, i) => classifyAll('src/' + i + '.test.ts'))
  expect(exclusionRules(many)).toEqual(['src/*.test.ts'])
})

test('requires a one-to-one inventory and unchanged modes for all retained files', () => {
  const files = ['index.js', 'package.json', 'test/a.js'].map(classifyAll)
  const result = {
    files: [entry('index.js'), entry('package.json')],
    integrity: '',
    size: { files: 2, bytes: 84, gzipBytes: 240 },
  }
  expect(matchesPlan(result, files, undefined)).toBe(true)
  expect(matchesPlan(result, files, 50)).toBe(false)
  result.files[1].bytes = 50
  expect(matchesPlan(result, files, 50)).toBe(true)
  result.files[0].mode = 0o755
  expect(matchesPlan(result, files, 50)).toBe(false)
  result.files[0] = entry('unexpected.js')
  expect(matchesPlan(result, files, 50)).toBe(false)
})

test('manifest edits retain formatting, reject ambiguous inputs and guard bundled dependencies', () => {
  const text = '\uFEFF{\r\n\t"name":"example", "version":"1.0.0", "files":[\r\n\t\t"lib"\r\n\t]\r\n}\r\n'
  expect(appendRules(text, parseManifest(text).filesNode!, ['lib/test/**'])).toBe(
    text.replace('"lib"', '"lib",\r\n\t\t"!lib/test/**"'),
  )
  expect(() => parseManifest(manifest.replace('{', '{"main":"other",'))).toThrow(/unique/)
  for (const invalid of [
    { workspaces: ['packages/*'] },
    { bundleDependencies: true },
    { bundledDependencies: ['example'] },
    { files: ['../private'] },
    { files: ['!../private', 'src'] },
    { files: ['src', {}] },
    { directories: { bin: '../outside' } },
    { bin: { run: null } },
    { version: '1.0.0-01' },
    { version: '1.2.3-.' },
    { exports: { '.': { require: '../outside' } } },
    { scripts: { prepack: 1 } },
    { types: 5 },
    { name: '../../bad' },
  ])
    expect(() => parseManifest(JSON.stringify({ ...pkg, ...invalid }))).toThrow()
  expect(() => parseManifest('{"main":}')).toThrow()
  expect(() => parseManifest(manifest.replace('{', '{"exports":{".":"./a",".":"./b"},'))).toThrow(/unique/)
  expect(parseManifest(JSON.stringify({ ...pkg, version: '1.0.0-alpha.1+build.2' })).manifest.name).toBe(
    pkg.name,
  )
})

test('refuses oversized metadata and keeps all candidates when a retained source is too large to inspect', async () => {
  const { root, files } = await fixture({ 'test/extra.js': '', '.npmignore': '' })
  await truncate(join(root, '.npmignore'), 2 * 1024 * 1024 + 1)
  await expect(optimizePack(root)).rejects.toThrow(/2 MiB/)
  await truncate(join(root, 'index.js'), 8 * 1024 * 1024 + 1)
  await protect(root, files, pkg)
  expect(exclusionRules(files)).toEqual([])
})

test('editing a read-only CRLF ignore file in the copy preserves modes and original input', async () => {
  const original = '# previous\r\n/node_modules/'
  const { root, files } = await fixture({ '.npmignore': original, 'coverage/lcov.info': 'example' })
  const path = join(root, '.npmignore')
  await chmod(path, 0o444)
  try {
    await inPackageCopy(root, undefined, async (copy) => {
      const before = (await lstat(join(copy.cwd, '.npmignore'))).mode
      const plan = (await planPatch(copy, files, manifest, parseManifest(manifest)))!
      expect(plan.after).toBe(original + '\r\n/coverage/lcov.info\r\n')
      expect(applyPatch(original, plan.patch)).toBe(plan.after)
      await writeTrial(copy, plan.target, plan.after)
      expect((await lstat(join(copy.cwd, '.npmignore'))).mode).toBe(before)
    })
    expect(await readFile(path, 'utf8')).toBe(original)
    expect((await lstat(path)).mode & 0o200).toBe(0)
  } finally {
    await chmod(path, 0o644)
  }
})

test('rejects links before invoking npm', async ({ skip }) => {
  const { root } = await fixture({ 'test/fixture.txt': '' })
  try {
    await symlink(join(root, 'test'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires junction support')
    throw error
  }
  await expect(optimizePack(root)).rejects.toThrow(/Links/)
})

test('rejects bad options and cancellation before invoking npm', async () => {
  const { root } = await fixture({})
  await expect(optimizePack(root, { timeoutMs: 0 })).rejects.toThrow(/timeout/)
  await expect(optimizePack(root, { review: ['anything' as 'tests'] })).rejects.toThrow(/Review/)
  await expect(optimizePack(root, { signal: AbortSignal.abort(new Error('stop')) })).rejects.toThrow(/stop/)
})

test('sensitive placeholders are never measured as zero-byte publishable files', async () => {
  const { root } = await fixture({ '.env.production': 'private contents' })
  await expect(optimizePack(root)).rejects.toThrow(/sensitive filename/)
}, 180_000)

test('unbuilt entry points block patch export and report zero measured savings', async () => {
  const { root } = await fixture({
    'package.json': JSON.stringify({ ...pkg, main: 'dist/app.js' }),
    'coverage/lcov.info': 'example',
  })
  const result = await optimizePack(root)
  expect(result.status).toBe('blocked')
  expect(result.patch).toBe('')
  expect(result.before).toEqual(result.after)
  expect(result.saved).toEqual({ files: 0, bytes: 0, gzipBytes: 0 })
  expect(result.files.every((file) => file.action !== 'exclude')).toBe(true)
}, 180_000)

test('packs twice without hooks, preserves .gitignore fallback and leaves the checkout unchanged', async () => {
  const source = JSON.stringify({
    ...pkg,
    scripts: { prepack: 'exit 9', prepare: 'exit 8', postpack: 'exit 7' },
  })
  const { root } = await fixture({
    'package.json': source,
    '.gitignore': '# private comment\n.env\nscratch.txt',
    '.npmrc': 'ignore-scripts=false\n',
    '.env': 'never read',
    'scratch.txt': 'hidden',
    'test/api.test.js': 'x'.repeat(10000),
    'coverage/lcov.info': 'y'.repeat(20000),
    LICENSE: 'MIT',
  })
  const result = await optimizePack(root)
  expect(result.status).toBe('proposed')
  expect(result.target).toBe('.npmignore')
  expect(result.saved).toMatchObject({ files: 1, bytes: 20000 })
  expect(result.saved.gzipBytes).toBeGreaterThan(0)
  expect(result.beforeIntegrity).toMatch(/^sha512-/)
  expect(result.beforeIntegrity).not.toBe(result.afterIntegrity)
  expect(result.files.map((file) => file.path)).toEqual([
    'LICENSE',
    'coverage/lcov.info',
    'index.js',
    'package.json',
    'test/api.test.js',
  ])
  expect(result.files.find((file) => file.path === 'test/api.test.js')?.action).toBe('review')
  expect(applyPatch('', result.patch)).toBe('.env\nscratch.txt\n/coverage/lcov.info\n')
  expect(renderPack(result)).toContain('--review tests')
  expect(JSON.stringify(result)).not.toContain('never read')
  expect(await readdir(root)).not.toContain('.npmignore')
  expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(source)
}, 180_000)

test('an npm files allowlist receives measured negative rules and keeps the original manifest intact', async () => {
  const source = JSON.stringify({ ...pkg, files: ['index.js', 'src'] }, null, 2) + '\n'
  const { root } = await fixture({
    'package.json': source,
    'src/tests/one.ts': 'x'.repeat(10000),
    'src/tests/two.ts': 'z'.repeat(10000),
    'src/demo.spec.ts': 'x'.repeat(10000),
    'src/data.json': '{}',
    'src/keep.d.ts': '',
    'src/core.ts': 'export const core = 1',
  })
  const result = await optimizePack(root, { review: ['tests'] })
  expect(result.status).toBe('proposed')
  expect(result.target).toBe('package.json')
  const updated = applyPatch(source, result.patch)
  const expected = source.replace('"src"', '"src",\n    "!src/demo.spec.ts",\n    "!src/tests/**"')
  expect(updated).toBe(expected)
  expect(result.files.find((file) => file.path === 'package.json')?.afterBytes).toBe(
    Buffer.byteLength(expected),
  )
  expect(result.saved.bytes).toBe(30000 - Buffer.byteLength(expected) + Buffer.byteLength(source))
  expect(result.saved.gzipBytes).toBeGreaterThan(0)
  expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(source)
}, 180_000)
