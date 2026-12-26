import { afterEach, expect, it } from 'vitest'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { analyzeDependencies, dependencyImpact, pruneInstalledCopy } from '../src/deps/index.js'
import { discover, MAX_TEXT } from '../src/discover.js'
import { changesFor, normalize, select } from '../src/edits.js'
import { check, deliver, scan } from '../src/engine.js'
import { applyEphemeral, undo } from '../src/transaction/index.js'
import { verify } from '../src/verify/index.js'
import { inCopy } from '../src/verify/workspace.js'

const roots: string[] = []
async function temporary() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shrink-deps-test-')))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true, maxRetries: 3 })
})

async function put(root: string, name: string, contents: string) {
  const path = join(root, name)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
  return Buffer.byteLength(contents)
}

const row = { version: '1.0.0' }
const header = { dependencies: { '@vendor/stale': '1', used: '1' } }
const lock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': header,
    'node_modules/@vendor/stale': { ...row, dependencies: { lib: '^1' } },
    'node_modules/@vendor/stale/node_modules/lib': row,
    'node_modules/used': row,
  },
})

async function fixture(padding = '') {
  const root = await temporary()
  await put(root, 'index.js', 'import "used"')
  await put(
    root,
    'package.json',
    JSON.stringify({
      private: true,
      ...header,
      scripts: { postinstall: 'exit 1' },
    }),
  )
  await put(root, 'package-lock.json', lock + padding)
  const project = await discover(root, { deps: true })
  const items = select(normalize(project, analyzeDependencies(project)))
  expect(items).toHaveLength(1)
  return { root, project, items }
}

const pkg = 'node_modules/@vendor/stale'
const child = pkg + '/node_modules/lib'
async function install(root: string, path: string, name: string, version = row.version) {
  const meta = await put(root, path + '/package.json', JSON.stringify({ name, version }))
  const data = await put(root, path + '/lib/data.bin', 'hello 🌏')
  return meta + data
}

it('reports observed install bytes only for the selected lock rows, without nested double counting', async () => {
  const { root, project, items } = await fixture()
  expect(await dependencyImpact(project, [])).toEqual({
    declarations: 0,
    packages: [],
    measuredBytes: 0,
    unmeasured: 0,
    installedBytes: 0,
  })
  expect(await dependencyImpact(project, items)).toMatchObject({
    declarations: 1,
    measuredBytes: 0,
    unmeasured: 2,
    installedBytes: null,
  })
  const parentBytes = await install(root, pkg, '@vendor/stale')
  await install(root, child, 'lib', '2.0.0')
  expect(await dependencyImpact(project, items)).toMatchObject({
    measuredBytes: parentBytes,
    unmeasured: 1,
    installedBytes: null,
  })
  const childBytes = await install(root, child, 'lib')
  await install(root, 'node_modules/used', 'used')
  const complete = await dependencyImpact(project, items)
  expect(complete).toEqual({
    declarations: 1,
    packages: [
      { name: '@vendor/stale', path: pkg, ...row, installedBytes: parentBytes },
      { name: 'lib', path: child, ...row, installedBytes: childBytes },
    ],
    measuredBytes: parentBytes + childBytes,
    installedBytes: parentBytes + childBytes,
    unmeasured: 0,
  })
  const historical = { ...project, readBinary: async () => Buffer.from('snapshot') }
  expect(await dependencyImpact(historical, items)).toMatchObject({ installedBytes: null, unmeasured: 2 })
})

it('does not follow a linked scope or package for measurement or private-copy pruning', async ({ skip }) => {
  const { root, project, items } = await fixture()
  const external = await temporary()
  const junction = process.platform === 'win32' ? 'junction' : 'dir'
  await install(external, 'stale', '@vendor/stale')
  await inCopy(project, undefined, async (copy) => {
    await applyEphemeral(copy, changesFor(project, items))
    await mkdir(join(copy, 'node_modules'))
    try {
      await symlink(external, join(copy, 'node_modules/@vendor'), junction)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires junction support')
      throw error
    }
    await expect(pruneInstalledCopy(copy, project, items)).rejects.toThrow(/verification copy/)
  })
  await mkdir(join(root, 'node_modules'))
  await symlink(external, join(root, 'node_modules/@vendor'), junction)
  expect(await dependencyImpact(project, items)).toMatchObject({ measuredBytes: 0, unmeasured: 2 })
  expect(await readFile(join(external, 'stale/lib/data.bin'), 'utf8')).toBe('hello 🌏')
})

it('refuses the checkout, a pristine copy, or an unexpected installed executable', async () => {
  const { root, project, items } = await fixture()
  await install(root, pkg, '@vendor/stale')
  await expect(pruneInstalledCopy(root, project, items)).rejects.toThrow(/separate disposable/)
  await inCopy(project, undefined, async (copy) => {
    await expect(pruneInstalledCopy(copy, project, items)).rejects.toThrow()
    await applyEphemeral(copy, changesFor(project, items))
    await put(copy, pkg + '/package.json', JSON.stringify({ name: '@vendor/stale', ...row, bin: 'go' }))
    await expect(pruneInstalledCopy(copy, project, items)).rejects.toThrow(/verification copy/)
    expect(await readFile(join(copy, pkg, 'lib/data.bin'), 'utf8')).toBe('hello 🌏')
  })
})

it('allows a missing installation but rejects stale selections', async () => {
  const { project, items } = await fixture()
  await expect(
    dependencyImpact(project, [{ ...items[0], id: 'stale' } as (typeof items)[0]]),
  ).rejects.toThrow(/Rescan/)
  await inCopy(project, undefined, async (copy) => {
    await applyEphemeral(copy, changesFor(project, items))
    await pruneInstalledCopy(copy, project, items)
  })
})

it('hides the removed package only during candidate checks and leaves the original installation intact', async () => {
  const { root, project, items } = await fixture()
  await install(root, pkg, '@vendor/stale')
  await install(root, child, 'lib')
  await install(root, 'node_modules/used', 'used')
  const check = [
    "const fs = require('node:fs')",
    "const needed = Object.hasOwn(JSON.parse(fs.readFileSync('package.json')), 'dependencies')",
    "const present = Object.hasOwn(JSON.parse(fs.readFileSync('package-lock.json')).packages, 'node_modules/@vendor/stale')",
    "if (!needed || !fs.existsSync('node_modules/used') || present !== fs.existsSync('node_modules/@vendor/stale')) process.exit(1)",
    "console.log(present ? 'before' : 'after')",
  ].join(';')
  const result = await verify(project, items, {
    argv: [process.execPath, '-e', check],
    maxRuns: 1,
    timeoutMs: 20000,
  })
  expect(result.baseline.output).toContain('before')
  expect(result.trials[0].check.output).toContain('after')
  expect(result.accepted).toEqual([items[0].id])
  expect(await readFile(join(root, pkg, 'lib/data.bin'), 'utf8')).toBe('hello 🌏')
  expect(await readFile(join(root, 'package-lock.json'), 'utf8')).toBe(lock)
}, 60000)

it('applies the larger text limit only to the opted-in root lock and keeps protection overrides', async () => {
  const { root } = await fixture(' '.repeat(MAX_TEXT + 1))
  const original = await discover(root)
  expect(original.files.find((f) => f.path === 'package-lock.json')).toMatchObject({
    text: null,
    protected: true,
  })
  const excluded = await discover(root, { deps: true, exclude: ['package-lock.json'] })
  expect(analyzeDependencies(excluded)).toMatchObject([{ risk: 'review' }])
  await put(root, '.shrinkignore', '/package-lock.json\n')
  const ignored = await discover(root, { deps: true })
  expect(analyzeDependencies(ignored)).toMatchObject([{ risk: 'review' }])
})

it('protects hardlinked locks and reports hardlinked package contents as unknown', async ({ skip }) => {
  const { root, project, items } = await fixture()
  await install(root, pkg, '@vendor/stale')
  await install(root, child, 'lib')
  try {
    await link(join(root, 'package-lock.json'), join(root, 'node_modules/copy.lock'))
    await link(join(root, child, 'package.json'), join(root, 'node_modules/hardlink'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') skip('Fixture requires hardlink support')
    throw error
  }
  expect(await dependencyImpact(project, items)).toMatchObject({ installedBytes: null, unmeasured: 1 })
  const hardlinked = await discover(root, { deps: true })
  expect(analyzeDependencies(hardlinked)).toMatchObject([{ risk: 'review' }])
})

it('does not override a parent ignore rule on workspace manifests', async () => {
  const root = await temporary()
  const owner = { workspaces: ['apps/*'] }
  const child = { name: 'demo', dependencies: { stale: '1' } }
  await put(root, 'package.json', JSON.stringify({ ...owner, private: true }))
  await put(root, 'apps/demo/package.json', JSON.stringify({ ...child, private: true }))
  await put(root, 'apps/demo/index.js', 'export {}')
  await put(
    root,
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': owner,
        'apps/demo': child,
        'node_modules/demo': { link: true, resolved: 'apps/demo' },
        'node_modules/stale': row,
      },
    }),
  )
  expect(analyzeDependencies(await discover(root, { deps: true }))).toMatchObject([{ risk: 'safe' }])
  await put(root, 'apps/.shrinkignore', 'demo/\n')
  expect(analyzeDependencies(await discover(root, { deps: true }))).toEqual([])
})

it('requires explicit opt-in and restores both edited files together after verified delivery', async () => {
  const { root } = await fixture()
  await install(root, pkg, '@vendor/stale')
  await install(root, child, 'lib')
  const original = await scan(root, { only: ['dep'] })
  expect(original.findings).toMatchObject([{ risk: 'review', rule: 'inventory.unused-npm' }])
  const current = await scan(root, { only: ['dep'], deps: true })
  expect(current.findings).toMatchObject([{ risk: 'safe', rule: 'deps.npm-prune' }])
  const checkFiles = [
    "const fs = require('node:fs')",
    "const manifest = JSON.parse(fs.readFileSync('package.json'))",
    "const lock = JSON.parse(fs.readFileSync('package-lock.json'))",
    "const declared = Object.hasOwn(manifest.dependencies, '@vendor/stale')",
    "if (declared !== Object.hasOwn(lock.packages, 'node_modules/@vendor/stale')) process.exit(1)",
    "if (declared !== fs.existsSync('node_modules/@vendor/stale')) process.exit(2)",
  ].join(';')
  const plan = await check(current, undefined, {
    argv: [process.execPath, '-e', checkFiles],
    maxRuns: 1,
    timeoutMs: 20000,
  })
  const session = await deliver(current, plan)
  expect(session.paths).toEqual(['package-lock.json', 'package.json'])
  for (const name of session.paths)
    expect(await readFile(join(root, name), 'utf8')).not.toContain('@vendor/stale')
  expect(await readFile(join(root, pkg, 'lib/data.bin'), 'utf8')).toBe('hello 🌏')
  await undo(root, session.id)
  for (const name of session.paths)
    expect(await readFile(join(root, name), 'utf8')).toBe(
      current.project.files.find((f) => f.path === name)!.text,
    )
}, 60000)

it('measures a selected subset and bisects a missed dependency without leaving stale installs in trials', async () => {
  const { root } = await fixture()
  const deps = { dependencies: { ...header.dependencies, needed: '1' } }
  const tree = JSON.parse(lock)
  tree.packages[''] = deps
  tree.packages['node_modules/needed'] = row
  await put(root, 'package.json', JSON.stringify({ ...deps, private: true }))
  await put(root, 'package-lock.json', JSON.stringify(tree))
  const cache = 'node_modules/.package-lock.json'
  await put(root, cache, lock)
  const size = (await install(root, pkg, '@vendor/stale')) + (await install(root, child, 'lib'))
  await install(root, 'node_modules/needed', 'needed')
  const project = await discover(root, { deps: true })
  const selected = select(normalize(project, analyzeDependencies(project)))
  const [first, second] = selected
  expect(first.name).toBe('@vendor/stale')
  expect(second.name).toBe('needed')
  expect(await dependencyImpact(project, [first])).toMatchObject({ declarations: 1, installedBytes: size })
  const check = [
    "const fs = require('node:fs')",
    "const present = fs.existsSync('node_modules/@vendor/stale')",
    "if (!fs.existsSync('node_modules/needed')) process.exit(1)",
    "if (present !== fs.existsSync('node_modules/.package-lock.json')) process.exit(2)",
  ].join(';')
  const result = await verify(project, selected, {
    argv: [process.execPath, '-e', check],
    maxRuns: 4,
    timeoutMs: 20000,
  })
  expect(result.accepted).toEqual([first.id])
  expect(result.rejected).toEqual([second.id])
  expect(await readFile(join(root, cache), 'utf8')).toBe(lock)
}, 60000)
