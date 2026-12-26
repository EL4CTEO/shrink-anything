#!/usr/bin/env node
// Offline reproduction on the three already-installed release fixtures. No
// arbitrary package arguments. Only the consumer smoke test executes their JS.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { nodeNpm } from '../dist/pack/archive.js'
import { optimizePack, packReviewKinds } from '../dist/pack/index.js'

const { values } = parseArgs({ options: { out: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
if (values.help) {
  console.log(
    'Usage: node scripts/pack-bench.mjs [--out new-report.json]\nRequires npm ci, a built CLI and Git.',
  )
  process.exit(0)
}
const project = fileURLToPath(new URL('../', import.meta.url))
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const pinned = json(join(project, 'package-lock.json')).packages
const source = (name) => join(project, 'node_modules', name)
const original = (name) => pinned['node_modules/' + name]
const targets = ['zod', 'qs', 'fast-uri']
const npm = await nodeNpm()
const dir = mkdtempSync(join(tmpdir(), 'shrink-pack-bench-'))
const env = {
  HOME: dir,
  USERPROFILE: dir,
  APPDATA: dir,
  LOCALAPPDATA: dir,
  TMPDIR: dir,
  TEMP: dir,
  TMP: dir,
  PATH: dirname(process.execPath),
  SystemRoot: process.env.SystemRoot,
}

function run(file, args, cwd, environment = env) {
  return execFileSync(file, args, {
    cwd,
    env: environment,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 240_000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function offline(args, cwd = dir) {
  return run(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=' + npm.modules,
      '--allow-fs-read=' + dir,
      '--allow-fs-write=' + dir,
      npm.cli,
      ...args,
      '--ignore-scripts',
      '--offline',
      '--no-update-notifier',
      '--no-audit',
      '--no-fund',
      '--workspaces=false',
      '--userconfig=' + join(dir, 'user.npmrc'),
      '--globalconfig=' + join(dir, 'global.npmrc'),
      '--cache=' + join(dir, 'cache'),
    ],
    cwd,
  )
}

async function trial(name) {
  const result = await optimizePack(source(name), { review: packReviewKinds })
  assert.equal(result.status, 'proposed', name + ' needs a measured proposal')
  assert.equal(result.name, name)
  assert.equal(result.version, original(name).version)
  assert.equal(
    result.beforeIntegrity,
    original(name).integrity,
    name + ' baseline did not reproduce its registry tarball',
  )
  const patch = join(dir, name + '.patch')
  writeFileSync(patch, result.patch)
  for (const flags of [['--check'], []]) {
    run('git', ['-c', 'core.autocrlf=false', 'apply', ...flags, patch], join(dir, name), {
      ...env,
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CEILING_DIRECTORIES: dir,
      GIT_ALLOW_PROTOCOL: 'none',
    })
  }
  return result
}

function verifyInstalled(consumer, report) {
  const { name, version, target, before, after, saved, beforeIntegrity, afterIntegrity, patch, warnings } =
    report
  let identical = 0
  let absent = 0
  for (const file of report.files) {
    const installed = join(consumer, 'node_modules', name, file.path)
    const baseline = join(source(name), file.path)
    if (file.action === 'exclude') {
      assert.equal(existsSync(installed), false, file.path)
      absent++
    } else if (file.afterBytes !== undefined) {
      assert.equal(file.path, 'package.json')
      const old = json(baseline)
      assert.deepEqual({ ...json(installed), files: old.files }, old)
    } else {
      assert.equal(hash('sha256', readFileSync(installed)), hash('sha256', readFileSync(baseline)), file.path)
      identical++
    }
  }
  assert.equal(absent, saved.files)
  return {
    name,
    version,
    target,
    before,
    after,
    saved,
    beforeIntegrity,
    afterIntegrity,
    identical,
    absent,
    patch,
    warnings,
  }
}

const smoke = [
  "import assert from 'node:assert/strict'",
  "import { createRequire } from 'node:module'",
  'const require = createRequire(import.meta.url)',
  "for (const path of ['zod','zod/mini','zod/v3','zod/v4','zod/v4/core','zod/v4/mini','zod/locales','zod/v4/locales','zod/v4-mini','zod/compile','zod/v4/locales/en.js']) {",
  '  assert.ok(await import(path))',
  '  assert.ok(require(path))',
  '}',
  "for (const z of [await import('zod'), require('zod')]) {",
  '  assert.deepEqual(z.object({ n: z.number() }).parse({ n: 3 }), { n: 3 })',
  '  assert.equal(z.string().safeParse(42).success, false)',
  '}',
  "for (const qs of [(await import('qs')).default, require('qs')]) {",
  "  const data = { a: { b: ['x', 'y'] } }",
  '  assert.deepEqual(qs.parse(qs.stringify(data)), data)',
  '}',
  "for (const uri of [(await import('fast-uri')).default, require('fast-uri')]) {",
  "  assert.equal(uri.parse('https://example.com/a?b=c').host, 'example.com')",
  "  assert.equal(uri.resolve('https://example.com/a/', 'b'), 'https://example.com/a/b')",
  '}',
].join('\n')

try {
  // Stage all runtime dependencies from the lock. The fresh npm cache starts
  // empty. The consumer must install exclusively from these local tarballs.
  const names = new Set(targets)
  for (const name of names) {
    assert.match(name, /^[a-z0-9][a-z0-9-]*$/)
    assert.equal(json(join(source(name), 'package.json')).version, original(name).version)
    for (const child of Object.keys(original(name).dependencies ?? {})) names.add(child)
    cpSync(source(name), join(dir, name), {
      recursive: true,
      filter(path) {
        assert.ok(!lstatSync(path).isSymbolicLink(), 'Use a plain npm ci installation')
        return true
      },
    })
  }
  const reports = new Map()
  for (const name of targets) reports.set(name, await trial(name))
  const consumer = join(dir, 'consumer')
  mkdirSync(consumer)
  for (const root of [dir, consumer])
    writeFileSync(join(root, 'package.json'), '{"name":"pack-smoke","version":"1.0.0","private":true}')
  const packed = Object.values(
    JSON.parse(offline(['pack', '--json', ...Array.from(names, (name) => './' + name)])),
  )
  assert.deepEqual(new Set(packed.map((p) => p.name)), names)
  for (const tar of packed) {
    assert.equal(tar.filename, tar.name + '-' + original(tar.name).version + '.tgz')
    if (reports.has(tar.name)) assert.equal(tar.integrity, reports.get(tar.name).afterIntegrity)
  }
  offline(['install', '--package-lock=false', ...packed.map((tar) => '../' + tar.filename)], consumer)
  const packages = Array.from(reports.values(), (report) => verifyInstalled(consumer, report))
  writeFileSync(join(consumer, 'smoke.mjs'), smoke)
  run(process.execPath, ['--permission', '--allow-fs-read=' + consumer, 'smoke.mjs'], consumer)
  const evidence = {
    node: process.version,
    npm: npm.version,
    platform: process.platform,
    arch: process.arch,
    review: packReviewKinds,
    installed: names.size,
    smoke: 'ESM and CommonJS passed',
    packages,
  }
  const output = JSON.stringify(evidence, null, 2) + '\n'
  if (values.out) writeFileSync(resolve(values.out), output, { flag: 'wx' })
  process.stdout.write(output)
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 4 })
}
