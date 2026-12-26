import { mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

const script = new URL('../scripts/portable.mjs', import.meta.url).href
const { production, omission, newDestination } = await import(/* @vite-ignore */ script)

const temporary: string[] = []
async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'shrink-portable-')))
  temporary.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 4 })
})

test('only accepts a new folder outside the checkout with an existing parent', async () => {
  const dir = await fixture()
  await writeFile(join(dir, 'sentinel'), 'unchanged')
  expect(newDestination(join(dir, 'new stage'))).toBe(join(dir, 'new stage'))
  expect(() => newDestination(dir)).toThrow(/exists/)
  expect(() => newDestination(join(dir, 'sentinel'))).toThrow(/exists/)
  expect(() => newDestination(join(dir, 'missing', 'stage'))).toThrow()
  expect(() => newDestination(join(import.meta.dirname, 'future-stage'))).toThrow(/outside/)
  for (const bad of ['NUL.txt', 'con', 'COM1', 'file:stream', 'ends.', 'ends '])
    expect(() => newDestination(join(dir, bad))).toThrow(/Windows/)
  expect(await readdir(dir)).toEqual(['sentinel'])
  expect(await readFile(join(dir, 'sentinel'), 'utf8')).toBe('unchanged')
})

test('refuses junctions or symlinks in the destination path', async ({ skip }) => {
  const dir = await fixture()
  const target = await fixture()
  const link = join(dir, 'link')
  try {
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return skip('Link creation unavailable')
    throw error
  }
  expect(() => newDestination(join(link, 'stage'))).toThrow(/without links/)
  expect(() => newDestination(link)).toThrow(/exists/)
  expect(await readdir(target)).toEqual([])
})

test('uses the pinned Windows production graph, including nested and hoisted imports', () => {
  const entry = { version: '1.0.0' }
  const graph = {
    '': { dependencies: { '@test/app': '1.0.0' } },
    'node_modules/@test/app': { ...entry, dependencies: { a: '*', b: '*' } },
    'node_modules/@test/app/node_modules/a': { ...entry, dependencies: { b: '*' } },
    'node_modules/b': { ...entry, os: ['!linux'], cpu: ['x64'], optional: true },
    'node_modules/c': { ...entry, dev: true },
    'node_modules/d': { ...entry, optional: true, os: ['linux'] },
    'node_modules/e': { ...entry, optional: true, cpu: ['!x64'] },
  }
  expect(production(graph)).toEqual([
    { path: 'node_modules/@test/app', name: '@test/app', ...entry },
    { path: 'node_modules/@test/app/node_modules/a', name: 'a', ...entry },
    { path: 'node_modules/b', name: 'b', ...entry },
  ])
  expect(() => production({ ...graph, 'node_modules/b': { ...entry, dev: true } })).toThrow(/Missing/)
  expect(() => production({ ...graph, 'node_modules/b': { ...entry, os: ['linux'] } })).toThrow(
    /Incompatible/,
  )
  expect(() => production({ '': { dependencies: { missing: '*' } } })).toThrow(/Missing/)
})

test('rejects unexpected lock paths, links and unpinned package entries', () => {
  for (const path of [
    'node_modules/..',
    'node_modules/@../a',
    'node_modules/@team',
    'node_modules/node_modules',
    'node_modules/.bin',
    'node_modules/a\\..\\b',
    'node_modules/x/node_modules/..',
    'node_modules/name:stream',
    'node_modules/aux',
    'node_modules/../outside',
    'node_modules/x/other',
    '../package',
  ])
    expect(() => production({ [path]: { version: '1' } }), path).toThrow(/Invalid/)
  for (const entry of [{ link: true, version: '1' }, {}, { version: 123 }])
    expect(() => production({ 'node_modules/a': entry })).toThrow(/pinned/)
})

test('only trims unused grammar binaries from the reviewed package and preserves active parsers', () => {
  const id = 'tree-sitter-wasms@0.1.13'
  const used = new Set(['node_modules/tree-sitter-wasms/out/tree-sitter-c_sharp.wasm'])
  const other = 'node_modules/tree-sitter-wasms/out/tree-sitter-bash.wasm'
  const check = (name: string, file: string) => omission(name, file, used, Buffer.alloc(0))
  expect(check(id, other)).toBe('unusedGrammars')
  for (const file of [...used, other + '.map', 'node_modules/pkg/' + other, other.replace('out/', '')])
    expect(check(id, file)).toBeUndefined()
  expect(check('tree-sitter-wasms@0.1.14', other)).toBeUndefined()
  expect(
    check('@lumis-sh/wasm-bash@0.25.1', 'node_modules/@lumis-sh/wasm-bash/tree-sitter-bash.wasm'),
  ).toBeUndefined()
})

test('keeps licenses, entry points, fixtures, declarations and unknown releases', () => {
  const check = (name: string, path: string, content = '') =>
    omission(name, 'node_modules/' + name.split('@')[0] + '/' + path, new Set(), Buffer.from(content))
  const parser = 'web-tree-sitter@0.25.10'
  for (const file of ['debug/tree-sitter.js.map', 'lib/tree-sitter.wasm', 'lib/parser.c', 'src/index.ts'])
    expect(check(parser, file)).toBe('parserDevelopment')
  for (const file of [
    'LICENSE',
    'src/license.ts',
    'lib/notice.c',
    'lib/third-party.h',
    'src/package.json',
    'debug/README.md',
    'debug/future.js',
    'tree-sitter.wasm',
    'tree-sitter.cjs',
    'tree-sitter.js',
    'web-tree-sitter.d.ts',
  ])
    expect(check(parser, file), file).toBeUndefined()
  const zod = 'zod@4.6.7'
  expect(check(zod, 'src/v4/core/tests/locales/test.test.ts')).toBe('testSources')
  expect(check(zod, 'src/v3/benchmarks/index.ts')).toBe('testSources')
  for (const file of [
    'src/v4/classic/index.ts',
    'src/v3/tests/types.d.ts',
    'src/v3/tests/fixtures/a.test.ts',
  ])
    expect(check(zod, file)).toBeUndefined()
  expect(check('qs@6.17.2', 'test/parse.js')).toBe('testSources')
  expect(check('qs@6.17.3', 'test/parse.js')).toBeUndefined()
  const uri = 'fast-uri@3.1.9'
  expect(check(uri, 'test/parse.test.js')).toBe('testSources')
  for (const notice of ['Copyright', 'SPDX-License-Identifier', 'all rights reserved', 'Licensed under'])
    expect(check(uri, 'test/parse.test.js', notice)).toBeUndefined()
})
