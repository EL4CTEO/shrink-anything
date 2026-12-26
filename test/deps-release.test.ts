import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { check, deliver, scan } from '../src/engine.js'
import { select } from '../src/edits.js'

async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shrink-release-')))
  onTestFinished(() => rm(root, { force: true, recursive: true, maxRetries: 3 }))
  const owner = { dependencies: { used: '1', stale: '1' } }
  const row = { version: '1.0.0' }
  const manifest = JSON.stringify({ private: true, ...owner })
  const lock = JSON.stringify({
    lockfileVersion: 3,
    packages: { '': owner, 'node_modules/used': row, 'node_modules/stale': row },
  })
  await writeFile(join(root, 'index.js'), 'import "used"')
  await writeFile(join(root, 'package.json'), manifest)
  await writeFile(join(root, 'package-lock.json'), lock)
  return { root, manifest, lock }
}

it('invalidates verification if a newly skipped repository might use the dependency', async () => {
  const { root, manifest, lock } = await project()
  const analysis = await scan(root, { full: true, only: ['dep'] })
  const verified = await check(analysis, undefined, {
    argv: [process.execPath, '-e', 'process.exit(0)'],
    timeoutMs: 10000,
    maxRuns: 1,
  })
  expect(verified.accepted).toMatchObject([{ rule: 'deps.npm-prune', name: 'stale' }])

  // The consumer does not appear in the file list. Only discovery warnings change.
  await mkdir(join(root, 'late/.git'), { recursive: true })
  await writeFile(join(root, 'late/consumer.js'), 'import "stale"')
  const current = await scan(root, analysis.options)
  expect(current.project.warnings.join(' ')).toContain('Skipped nested repository')
  expect(select(current.findings)).toEqual([])
  await expect(deliver(analysis, verified)).rejects.toThrow(/changed|rescan|verify again/i)
  expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(manifest)
  expect(await readFile(join(root, 'package-lock.json'), 'utf8')).toBe(lock)
})

it('preserves asset integrity protections when --full is restricted to duplicates', async () => {
  const { root } = await project()
  const pixel = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  )
  await writeFile(join(root, 'index.js'), 'import "used"; import "./keep.png"')
  await writeFile(join(root, 'keep.png'), pixel)
  await writeFile(join(root, 'signed.png'), pixel)
  await writeFile(join(root, 'signed.png.sig'), Buffer.from([255, 0, 0]))
  const all = await scan(root, { full: true, only: ['dep', 'duplicate', 'asset'] })
  expect(select(all.findings)).toMatchObject([{ rule: 'deps.npm-prune' }])
  const narrowed = await scan(root, { full: true, only: ['duplicate'] })
  expect(select(narrowed.findings)).toEqual([])
})

it('does not fall back to manifest-only changes without a root lock under --deps or --full', async () => {
  const { root } = await project()
  await rm(join(root, 'package-lock.json'))
  const ordinary = await scan(root, { only: ['dep'] })
  expect(select(ordinary.findings)).toMatchObject([{ rule: 'inventory.unused-npm', name: 'stale' }])
  for (const flags of [{ deps: true }, { full: true }]) {
    const locked = await scan(root, { ...flags, only: ['dep'] })
    expect(locked.findings).toMatchObject([{ risk: 'review', name: 'stale' }])
    expect(select(locked.findings)).toEqual([])
  }
})

it('keeps ordinary inventory from editing the manifest alone when Git hides a lock', async () => {
  const { root } = await project()
  await writeFile(join(root, '.gitignore'), '/package-lock.json\n')
  const ordinary = await scan(root, { only: ['dep'] })
  expect(select(ordinary.findings)).toEqual([])
  expect(ordinary.project.files.map((file) => file.path)).not.toContain('package-lock.json')
})

it.each([
  "import 'STALE/local.js'",
  "require('sTaLe')",
  "import 'st\\ale'",
  "export * from 'st\\ale'",
  "const find = import.meta['resolve']; find(process.argv[2])",
  'const { resolve: find } = import.meta; find(process.argv[2])',
  'const { require: load } = module; load.call(module, process.argv[2])',
])('respects protected consumer %s across narrow and mixed scans', async (consumer) => {
  const { root } = await project()
  await writeFile(join(root, 'test.js'), consumer)
  for (const flags of [{ deps: true }, { full: true }]) {
    const analysis = await scan(root, { ...flags, only: ['dep', 'asset'] })
    expect(select(analysis.findings)).toEqual([])
  }
})

it.each(['NODE_OPTIONS="--import=$MOD"', 'NODE_OPTIONS=--import=$MOD'])(
  'guards shell preload expansion in %s',
  async (preload) => {
    const { root, manifest } = await project()
    const scripts = { start: preload + ' node index.js' }
    await writeFile(join(root, 'package.json'), JSON.stringify({ ...JSON.parse(manifest), scripts }))
    const analysis = await scan(root, { full: true, only: ['dep'] })
    expect(select(analysis.findings)).toEqual([])
  },
)

it('distinguishes mixed-case imports from uppercase prose in Markdown', async () => {
  const { root } = await project()
  await writeFile(join(root, 'README.md'), 'Check for STALE caches.')
  const first = await scan(root, { deps: true, only: ['dep'] })
  expect(select(first.findings)).toMatchObject([{ name: 'stale' }])
  await writeFile(join(root, 'README.md'), "Example: import 'STALE/local.js'")
  const second = await scan(root, { deps: true, only: ['dep'] })
  expect(select(second.findings)).toEqual([])
})

it('retains the lock when devEngines declares another package manager', async () => {
  const { root, manifest } = await project()
  const devEngines = { packageManager: { name: 'pnpm' } }
  await writeFile(join(root, 'package.json'), JSON.stringify({ ...JSON.parse(manifest), devEngines }))
  const analysis = await scan(root, { full: true, only: ['dep'] })
  expect(select(analysis.findings)).toEqual([])
})

it('keeps a protected workspace as evidence despite a nested file negation', async () => {
  const { root, manifest, lock } = await project()
  const workspaces = ['packages/*']
  const child = { private: true, name: 'demo', dependencies: { hidden: '1' } }
  const data = JSON.parse(lock)
  data.packages[''].workspaces = workspaces
  data.packages['packages/app'] = child
  data.packages['node_modules/demo'] = { link: true, resolved: 'packages/app' }
  data.packages['node_modules/hidden'] = { version: '1.0.0' }
  await writeFile(join(root, 'package.json'), JSON.stringify({ ...JSON.parse(manifest), workspaces }))
  await writeFile(join(root, 'package-lock.json'), JSON.stringify(data))
  await mkdir(join(root, 'packages/app'), { recursive: true })
  await writeFile(join(root, 'packages/app/package.json'), JSON.stringify(child))
  await writeFile(join(root, 'packages/app/index.js'), 'import "stale"')
  await writeFile(join(root, 'packages/app/.shrinkignore'), '!package.json\n')
  await writeFile(join(root, '.shrinkignore'), 'packages/\n')
  const analysis = await scan(root, { full: true, only: ['dep'] })
  expect(select(analysis.findings)).toEqual([])
  const file = analysis.project.files.find((f) => f.path === 'packages/app/package.json')
  expect(file?.protected).toBe(true)
})

it('retains a hoisted peer when a conflicting nested version obscures the install', async () => {
  const { root, lock } = await project()
  const data = JSON.parse(lock)
  data.packages['node_modules/used'].peerDependencies = { shared: '^1.0.0' }
  data.packages['node_modules/used/node_modules/shared'] = { version: '2.0.0' }
  data.packages['node_modules/stale'].dependencies = { shared: '^1.0.0' }
  data.packages['node_modules/shared'] = { version: '1.0.0' }
  await writeFile(join(root, 'package-lock.json'), JSON.stringify(data))
  const analysis = await scan(root, { full: true, only: ['dep'] })
  expect(select(analysis.findings)).toEqual([])
})

it.each(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'child/package.json'])(
  'defers npm removals when .gitignore hides %s',
  async (path) => {
    const { root } = await project()
    await mkdir(join(root, 'child'))
    await writeFile(join(root, '.gitignore'), '/' + path + '\n')
    if (path !== 'package-lock.json') await writeFile(join(root, path), '{}')
    const analysis = await scan(root, { deps: true, only: ['dep'] })
    expect(analysis.project.files.map((file) => file.path)).not.toContain(path)
    expect(select(analysis.findings)).toEqual([])
  },
)
