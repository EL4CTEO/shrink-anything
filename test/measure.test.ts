import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { expect, onTestFinished, test } from 'vitest'
import { byteLimit } from '../src/budget.js'
import { discover } from '../src/discover.js'
import type { Finding, VerifyOptions } from '../src/model.js'
import { verify } from '../src/verify/index.js'

function app(body: string) {
  const root = mkdtempSync(join(tmpdir(), 'shrink measure '))
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }))
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'dist', 'stale.txt'), 'stale')
  writeFileSync(join(root, 'source.txt'), 'a'.repeat(100))
  writeFileSync(
    join(root, 'check.cjs'),
    `const fs=require('node:fs')
    if(fs.existsSync('dist')) throw Error('stale build')
    const text=fs.readFileSync('source.txt','utf8')
    fs.mkdirSync('dist')
    ${body}
    console.log("Tests: 2 passed")`,
  )
  return root
}
const cut: Finding = {
  id: 'source',
  path: 'source.txt',
  line: 1,
  kind: 'code',
  title: 'shorter',
  rule: 'fixture',
  risk: 'safe',
  edits: [{ path: 'source.txt', start: 40, end: 100, replacement: '' }],
  bytes: 60,
  evidence: [],
}
const opts: VerifyOptions = {
  argv: [process.execPath, 'check.cjs'],
  timeoutMs: 10000,
  maxRuns: 3,
  measure: 'dist',
}

test('fresh output gate compares independently gzipped files and preserves old local artifacts', async () => {
  const root = app("fs.writeFileSync('dist/index.js',text);fs.writeFileSync('dist/a.css','a{}')")
  const result = await verify(await discover(root), [cut], { ...opts, minSaved: 60 })
  expect(result.accepted).toEqual(['source'])
  expect(result.measurement).toMatchObject({
    before: { files: 2, bytes: 103, gzipBytes: gzipSync('a'.repeat(100)).length + gzipSync('a{}').length },
    after: { files: 2, bytes: 43 },
    saved: { files: 0, bytes: 60 },
    minSaved: 60,
  })
  expect(readFileSync(join(root, 'dist', 'stale.txt'), 'utf8')).toBe('stale')
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toHaveLength(100)
})

test('gates reject regressions, missing and empty output even on successful test exit', async () => {
  for (const [body, reason] of [
    ["fs.writeFileSync('dist/app.js','x'.repeat(101-text.length))", /saved -60/],
    ["if(text.length>40)fs.writeFileSync('dist/app.js',text)", /Empty build/],
    ["if(text.length>40)fs.writeFileSync('dist/app.js',text);else fs.rmdirSync('dist')", /did not produce/],
  ] as const) {
    const result = await verify(await discover(app(body)), [cut], opts)
    expect(result.accepted).toEqual([])
    expect(result.rejected).toEqual(['source'])
    expect(result.trials[0].check.reason).toMatch(reason)
    expect(result.measurement?.after).toBeUndefined()
  }
})
test('raw savings are insufficient when the gzip threshold fails', async () => {
  const root = app(
    "fs.writeFileSync('dist/app.js',text.length>40?text:'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz')",
  )
  const result = await verify(await discover(root), [cut], { ...opts, minGzipSaved: 0 })
  expect(result.accepted).toEqual([])
  expect(result.trials[0].check.reason).toMatch(/gzip/)
  expect(result.trials[0].check.build?.bytes).toBe(52)
})
test('measurement paths cannot cover inputs or escape a copy', async () => {
  const project = await discover(app("throw Error('must never execute')"))
  for (const measure of [
    '.',
    '../dist',
    'C:\\temp',
    '/tmp',
    'node_modules',
    'source.txt',
    'source.txt/foo',
    '.git/config',
    '.env',
  ]) {
    await expect(verify(project, [cut], { ...opts, measure })).rejects.toThrow()
  }
  await expect(verify(project, [cut], { ...opts, measure: undefined, minSaved: 1 })).rejects.toThrow(
    /--measure/,
  )
  await expect(verify(project, [cut], { ...opts, minSaved: -1 })).rejects.toThrow(/nonnegative/)
})
test('fractional limits round in the direction required by the comparison', () => {
  expect(byteLimit('1.001KiB', 'threshold', true)).toBe(1026)
  expect(byteLimit('1.001KiB', 'threshold')).toBe(1025)
  expect(byteLimit('1.5 MiB', 'threshold', true)).toBe(1572864)
  expect(() => byteLimit('5.1 B', 'threshold')).toThrow()
})

test('missing, replaced and emptied files never count as a smaller build', async () => {
  for (const [artifact, reason] of [
    ["if(text.length>40)fs.writeFileSync('dist/app.js',text)", /Missing build artifact/],
    ["fs.writeFileSync(text.length>40?'dist/app.js':'dist/other.js',text)", /Missing build artifact/],
    ["fs.writeFileSync('dist/app.js',text.length>40?text:'')", /became empty/],
    [
      "fs.writeFileSync(text.length>40?'dist/app-1ac03b02.js':'dist/app-2bc00f13.js',text)",
      /Stale build reference/,
    ],
  ] as const) {
    const root = app(
      "fs.writeFileSync('dist/index.html','<script src=\"./app-1ac03b02.js\"></script>');" + artifact,
    )
    const outcome = await verify(await discover(root), [cut], opts)
    expect(outcome.trials[0].check.reason).toMatch(reason)
    expect(outcome.accepted).toEqual([])
    expect(outcome.measurement?.saved).toBeUndefined()
  }
})

test('a renamed content hash with an updated consumer still qualifies', async () => {
  const root = app(`
    const path=text.length>40?'app-Fo1tAp_b.js':'app-B3Xv1p-x.js'
    fs.writeFileSync('dist/index.html','<script src="./'+path+'"></script>')
    fs.writeFileSync('dist/'+path,text)`)
  const result = await verify(await discover(root), [cut], opts)
  expect(result.accepted).toEqual(['source'])
  expect(result.measurement?.saved?.bytes).toBe(60)
})

test('a relocated internal link can point at a deliberately omitted build', async ({ skip }) => {
  const root = app("fs.writeFileSync('dist/app.js',text)")
  try {
    symlinkSync(join(root, 'dist'), join(root, 'current'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return skip('Link creation unavailable')
    throw error
  }
  const outcome = await verify(await discover(root), [cut], opts)
  expect(outcome.accepted).toEqual(['source'])
  expect(readFileSync(join(root, 'current/stale.txt'), 'utf8')).toBe('stale')
})

test('esbuild chunk rotations require imports to follow the renamed output', async () => {
  for (const stale of [false, true]) {
    const root = app(`
      const chunk = text.length>40 ? 'chunk-AGJKWYZN.js' : 'chunk-JHPLQAQR.js'
      fs.writeFileSync('dist/'+chunk,text)
      const path=${stale}?'chunk-AGJKWYZN.js':chunk
      fs.writeFileSync('dist/entry.mjs','import "./'+path+'"')
    `)
    const result = await verify(await discover(root), [cut], opts)
    expect(result.accepted).toEqual(stale ? [] : ['source'])
    if (stale) expect(result.trials[0].check.reason).toMatch(/Stale build reference/)
  }
})

test('an editor cannot bias a measured trial by changing an ignored source', async () => {
  for (const stage of ['Trial 1/', 'Accepted ']) {
    const root = app("fs.writeFileSync('dist/app.js',fs.readFileSync('local.ts'))")
    writeFileSync(join(root, '.gitignore'), 'local.ts\n')
    writeFileSync(join(root, 'local.ts'), 'x'.repeat(100))
    const project = await discover(root)
    expect(project.files.some((f) => f.path === 'local.ts')).toBe(false)
    await expect(
      verify(project, [cut], {
        ...opts,
        onProgress(line) {
          if (line.startsWith(stage)) writeFileSync(join(root, 'local.ts'), 'x')
        },
      }),
    ).rejects.toThrow(/inputs changed/)
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toHaveLength(100)
  }
})
