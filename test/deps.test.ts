import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { analyzeDependencies } from '../src/deps/index.js'
import { readLock } from '../src/deps/lock.js'
import { sourceFile } from '../src/discover.js'
import { changesFor, normalize, select } from '../src/edits.js'
import type { Project } from '../src/model.js'

const row = { version: '1.0.0' }
const root = { dependencies: { used: '^1', stale: '^1.0.0' } }
const manifest = { private: true, scripts: { start: 'node index.js' }, ...root }
const lock = {
  lockfileVersion: 3,
  packages: { '': root, 'node_modules/used': row, 'node_modules/stale': row },
}

function fixture(files: Record<string, unknown> = {}, protectedPaths: string[] = []): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries({
      'package.json': manifest,
      'package-lock.json': lock,
      'index.js': "import 'used'",
      ...files,
    }).map(([path, value]) =>
      sourceFile(
        { path, protected: protectedPaths.includes(path) },
        Buffer.from(typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
      ),
    ),
  }
}

function safe(project: Project) {
  return select(normalize(project, analyzeDependencies(project)))
}

function apply(project: Project, findings = safe(project)) {
  const changes = changesFor(project, findings)
  expect(
    changes.reduce((n, c) => n + project.files.find((f) => f.path === c.path)!.bytes - c.after!.length, 0),
  ).toBe(findings.reduce((n, f) => n + f.bytes, 0))
  const files = project.files.map((file) => {
    const change = changes.find((c) => c.path === file.path)
    return change ? sourceFile(file, change.after!) : file
  })
  const after = { ...project, files }
  return readLock(after)
}

describe('opt-in npm dependency pruning', () => {
  it('updates manifest and lock, preserving unrelated metadata and pre-existing orphans', () => {
    const tree = {
      ...lock,
      packages: {
        ...lock.packages,
        'node_modules/stale': { ...row, dependencies: { nested: '1', shared: '1' } },
        'node_modules/stale/node_modules/nested': { ...row, dependencies: { cycle: '1' } },
        'node_modules/cycle': { ...row, dependencies: { stale: '1' } },
        'node_modules/used': { ...row, dependencies: { shared: '1' } },
        'node_modules/shared': { ...row, integrity: 'unchanged' },
        'node_modules/stray': row,
      },
    }
    const project = fixture({ 'package-lock.json': tree })
    const found = safe(project)
    expect(found).toMatchObject([
      { kind: 'dep', rule: 'deps.npm-prune', name: 'stale', path: 'package.json' },
    ])
    expect(found[0].evidence.join(' ')).toContain('2 transitive')
    const after = apply(project)
    expect(after.owners.get('')!.data).toEqual({ ...manifest, dependencies: { used: '^1' } })
    expect([...after.packages.keys()]).toEqual([
      '',
      'node_modules/used',
      'node_modules/shared',
      'node_modules/stray',
    ])
    expect(after.packages.get('node_modules/shared')!.data).toEqual(tree.packages['node_modules/shared'])
  })

  it('preserves exactly the reachable graph plus existing orphans under arbitrary subset selection', () => {
    const names = ['held', 'first', 'second', 'third', 'shared', 'extra']
    const deps = (keys: string[]) => Object.fromEntries(keys.map((name) => [name, '*']))
    const owner = { dependencies: deps(names.slice(0, 4)) }
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 63 }), { minLength: 6, maxLength: 6 }), (masks) => {
        const links = names.map((_, i) => names.filter((_, j) => i !== j && masks[i] & (1 << j)))
        const rows = Object.fromEntries(
          names.map((name, i) => ['node_modules/' + name, { ...row, dependencies: deps(links[i]) }]),
        )
        const project = fixture({
          'package.json': { private: true, ...owner },
          'package-lock.json': { lockfileVersion: 3, packages: { '': owner, ...rows } },
          'index.js': 'import "held"',
        })
        const reachable = (roots: string[]) => {
          const keep = new Set(roots)
          for (const name of keep) for (const child of links[names.indexOf(name)]) keep.add(child)
          return keep
        }
        const original = reachable(Object.keys(owner.dependencies))
        const orphans = names.filter((name) => !original.has(name))
        const found = safe(project)
        for (let mask = 1; mask < 2 ** found.length; mask++) {
          const after = apply(
            project,
            found.filter((_, i) => mask & (1 << i)),
          )
          const roots = Object.keys(after.owners.get('')!.data.dependencies as object)
          const keep = reachable([...roots, ...orphans])
          expect(roots).toContain('held')
          expect(new Set(after.packages.keys())).toEqual(
            new Set(['', ...[...keep].map((name) => 'node_modules/' + name)]),
          )
        }
      }),
      { seed: 150, numRuns: 100 },
    )
  })

  it('keeps every subset independent, including properties on either side of a retained key', () => {
    const names = ['left-one', 'left-two', 'held', 'right-one', 'right-two']
    const deps = { dependencies: Object.fromEntries(names.map((name) => [name, '~1.0.0'])) }
    const rows = Object.fromEntries(names.map((name) => ['node_modules/' + name, row]))
    const format = (data: unknown) =>
      '\uFEFF' + JSON.stringify(data, null, '\t').replaceAll('\n', '\r\n') + '\r\n'
    const project = fixture({
      'package.json': format({ private: true, description: '🚀', ...deps }),
      'package-lock.json': format({ lockfileVersion: 3, packages: { '': deps, ...rows } }),
      'index.js': 'import "held/path"',
    })
    const items = safe(project)
    expect(items).toHaveLength(4)
    for (let mask = 1; mask < 16; mask++) {
      const selected = items.filter((_, i) => mask & (1 << i))
      const after = apply(project, selected)
      const keep = names.filter((name) => !selected.some((f) => f.name === name))
      expect(after.owners.get('')!.file.text).toBe(
        format({
          private: true,
          description: '🚀',
          dependencies: Object.fromEntries(keep.map((name) => [name, '~1.0.0'])),
        }),
      )
      expect([...after.packages.keys()]).toEqual(['', ...keep.map((name) => 'node_modules/' + name)])
      expect(after.doc.file.text).toMatch(/^\uFEFF\{\r\n\t"lockfileVersion"/)
    }
  })

  it('groups declarations that share an orphaned dependency, even across sections', () => {
    const deps = { ...root, devDependencies: { '@test/old': '1' } }
    const project = fixture({
      'package.json': { ...manifest, ...deps },
      'package-lock.json': {
        ...lock,
        packages: {
          ...lock.packages,
          '': deps,
          'node_modules/stale': { ...row, dependencies: { child: '*' } },
          'node_modules/@test/old': { ...row, dev: true, dependencies: { child: '*' } },
          'node_modules/child': row,
        },
      },
    })
    expect(safe(project)).toMatchObject([{ name: 'stale, @test/old' }])
    const after = apply(project)
    expect(after.owners.get('')!.data.devDependencies).toEqual({})
    expect(after.packages.size).toBe(2)
  })

  it('preserves direct and transitive command providers, even when aliases are short or scoped', () => {
    const deps = { dependencies: { helper: '*', stale: '*', toolset: '*', unrelated: '*' } }
    const project = fixture({
      'package.json': { private: true, ...deps, scripts: { test: 'xo test && runit' } },
      'package-lock.json': {
        ...lock,
        packages: {
          '': deps,
          'node_modules/helper': { ...row, bin: { xo: 'tool.js' } },
          'node_modules/stale': { ...row, bin: 'script.js' },
          'node_modules/toolset': { ...row, dependencies: { '@scoped/cmd': '1' } },
          'node_modules/@scoped/cmd': { ...row, bin: { runit: 'go' } },
          'node_modules/unrelated': row,
        },
      },
    })
    expect(safe(project).map((f) => f.name)).toEqual(['unrelated'])
    expect([...apply(project).packages.keys()]).toContain('node_modules/@scoped/cmd')
  })

  it.each([
    { dependencies: { stale: '^1' } },
    { optionalDependencies: { stale: '^1' } },
    { peerDependencies: { stale: '^1' } },
    { peerDependencies: { stale: '*' }, peerDependenciesMeta: { stale: { optional: true } } },
  ])('does not drop an install needed by a retained transitive %j', (requirements) => {
    const project = fixture({
      'package-lock.json': {
        ...lock,
        packages: {
          ...lock.packages,
          'node_modules/used': { ...row, dependencies: { inner: '1' } },
          'node_modules/inner': { ...row, ...requirements },
        },
      },
    })
    expect(safe(project)).toEqual([])
  })

  it('defers a production-to-development transition on shared packages', () => {
    const deps = { dependencies: { stale: '1' }, devDependencies: { used: '1' } }
    const shared = { ...row, dependencies: { shared: '1' } }
    const project = fixture({
      'package.json': { private: true, ...deps },
      'package-lock.json': {
        ...lock,
        packages: {
          '': deps,
          'node_modules/used': { ...shared, dev: true },
          'node_modules/stale': shared,
          'node_modules/shared': row,
        },
      },
    })
    expect(safe(project)).toEqual([])
    expect(analyzeDependencies(project)[0].evidence.join(' ')).toContain('install flags')
  })

  it('retains the ancestors of a command provider without blocking an independent branch', () => {
    const deps = { dependencies: { used: '1', stale: '1', tools: '1' } }
    const project = fixture({
      'package.json': { private: true, ...deps },
      'package-lock.json': {
        ...lock,
        packages: {
          ...lock.packages,
          '': deps,
          'node_modules/stale': { ...row, dependencies: { shared: '1', '@types/orphan': '1' } },
          'node_modules/tools': { ...row, dependencies: { shared: '1', commands: '1' } },
          'node_modules/commands': { ...row, bin: { run: 'cli.js' } },
          'node_modules/shared': row,
          'node_modules/@types/orphan': row,
        },
      },
    })
    expect(safe(project)).toMatchObject([{ name: 'stale' }])
    expect([...apply(project).packages.keys()]).toEqual([
      '',
      'node_modules/used',
      'node_modules/tools',
      'node_modules/commands',
      'node_modules/shared',
    ])
    project.files.push(sourceFile({ path: 'tsconfig.json', protected: false }, Buffer.from('{}')))
    expect(safe(project)).toEqual([])
  })

  it('retains a transitive package imported by an otherwise unrelated protected consumer', () => {
    const tree = {
      ...lock,
      packages: {
        ...lock.packages,
        'node_modules/stale': { ...row, dependencies: { nested: '1' } },
        'node_modules/nested': row,
      },
    }
    const project = fixture(
      {
        'package-lock.json': tree,
        'examples/test.ts': "import 'n\\u0065sted/feature'",
      },
      ['examples/test.ts'],
    )
    expect(safe(project)).toEqual([])
    expect(analyzeDependencies(project)[0].evidence.at(-1)).toContain('examples/test.ts')
  })

  it('keeps JSX runtimes supplied transitively and possible consumers outside npm workspaces', () => {
    const tree = {
      ...lock,
      packages: {
        ...lock.packages,
        'node_modules/stale': { ...row, dependencies: { react: '1' } },
        'node_modules/react': row,
      },
    }
    expect(safe(fixture({ 'package-lock.json': tree, 'view.jsx': 'export default <article/>' }))).toEqual([])
    expect(safe(fixture({ 'embedded/package.json': { dependencies: { stale: '1' } } }))).toEqual([])
  })

  it.each([
    'require(name)',
    "require('something' + suffix)",
    'require.resolve(path)',
    'import(/* comment */ target)',
    'import(\x60module-\x24{variant}\x60)',
    'import.meta.resolve(path)',
    'createRequire(url)',
    'const load = require; load(plugin)',
    "module['require'](name)",
    'eval(text)',
    'require?.(name)',
    'const resolve = require.resolve; resolve(name)',
    'const load = import.meta.resolve; load(id)',
    'const get = (require); get(key)',
    'Module._load(name)',
  ])('leaves computed loaders for review: %s', (code) => {
    const project = fixture({ 'test/imports.js': code }, ['test/imports.js'])
    expect(safe(project)).toEqual([])
    expect(analyzeDependencies(project)[0].evidence.at(-1)).toContain('Computed module loading')
  })

  it.each([
    { private: false },
    { bundledDependencies: true },
    { bundleDependencies: true },
    { packageManager: 'pnpm@10.0.0' },
    { scripts: { load: 'node -e "require(process.env.PLUGIN)"' } },
    { scripts: { start: 'node --require="$PRELOAD" index.js' } },
  ])('defers unsupported or dynamic owner metadata %j', (metadata) => {
    expect(safe(fixture({ 'package.json': { ...manifest, ...metadata } }))).toEqual([])
  })

  it.each([
    { optional: true },
    { peer: true },
    { bundled: true },
    { hasInstallScript: true },
    { resolved: 'file:../path' },
    { name: 'alias' },
    { os: ['darwin'] },
    { version: '2.0.0' },
  ])('defers install metadata %j', (metadata) => {
    const tree = { ...lock, packages: { ...lock.packages, 'node_modules/stale': { ...row, ...metadata } } }
    expect(safe(fixture({ 'package-lock.json': tree }))).toEqual([])
  })

  it.each([
    { ...lock, lockfileVersion: 1 },
    { ...lock, packages: { ...lock.packages, 'node_modules/used': { version: '2.0.0' } } },
    { ...lock, lockfileVersion: 4 },
    { ...lock, lockfileVersion: 2, dependencies: {} },
    { ...lock, packages: { ...lock.packages, '': { dependencies: { stale: '1' } } } },
    {
      ...lock,
      packages: { ...lock.packages, 'node_modules/used': { ...row, dependencies: { missing: '1' } } },
    },
    { ...lock, packages: { ...lock.packages, 'node_modules/../../elsewhere': row } },
    { ...lock, packages: { ...lock.packages, 'node_modules/STALE': row } },
    {
      ...lock,
      packages: { ...lock.packages, 'node_modules/external': { link: true, resolved: '../outside' } },
    },
    JSON.stringify(lock).replace('"node_modules/stale":', '"node_modules/stale":{},"node_modules/stale":'),
    'not json',
  ])('rejects malformed, ambiguous or stale npm lock data %#', (bad) => {
    const proposals = analyzeDependencies(fixture({ 'package-lock.json': bad }))
    expect(proposals).toMatchObject([{ name: 'stale', risk: 'review' }])
    expect(proposals[0].edits).toBeUndefined()
  })

  it('requires complete inputs and respects both explicit protections and competing lockfiles', () => {
    for (const project of [
      fixture({}, ['package-lock.json']),
      fixture({}, ['package.json']),
      { ...fixture(), warnings: ['Skipped nested project'] },
      ...['npm-shrinkwrap.json', 'pnpm-lock.yaml', 'bun.lockb', 'yarn.lock', 'sub/package-lock.json'].map(
        (file) => fixture({ [file]: 'lock' }),
      ),
    ])
      expect(safe(project)).toEqual([])
  })
})

describe('npm v2 legacy tree and workspaces', () => {
  it('drops nested mirrors only under the correct parent and preserves a hoisted sibling of the same name', () => {
    const legacy = { ...row, requires: { shared: '^2' }, dependencies: { shared: { version: '2.0.0' } } }
    const used = { ...row, dependencies: { shared: '1' } }
    const tree = {
      lockfileVersion: 2,
      packages: {
        ...lock.packages,
        'node_modules/used': used,
        'node_modules/shared': row,
        'node_modules/stale': { ...row, dependencies: legacy.requires },
        'node_modules/stale/node_modules/shared': legacy.dependencies.shared,
      },
      dependencies: { used: { ...row, requires: used.dependencies }, shared: row, stale: legacy },
    }
    const project = fixture({ 'package-lock.json': tree })
    const after = apply(project)
    expect(after.doc.data.dependencies).toEqual({ used: tree.dependencies.used, shared: row })
    expect([...after.packages.keys()]).toEqual(['', 'node_modules/used', 'node_modules/shared'])
    expect(
      safe(fixture({ 'package-lock.json': { ...tree, dependencies: { ...tree.dependencies, stale: row } } })),
    ).toEqual([])
  })

  function workspace(version: number, extra: Record<string, unknown> = {}, protectedPaths: string[] = []) {
    const root = { name: 'root-app', workspaces: ['apps/*'], dependencies: { stale: '1', used: '1' } }
    const a = { name: '@team/a', dependencies: { stale: '1', shared: '1' } }
    const b = { name: '@team/b' }
    return fixture(
      {
        'package.json': { ...root, private: true },
        'apps/a/package.json': { ...a, private: true },
        'apps/a/index.js': 'export {}',
        'apps/b/package.json': { ...b, private: true },
        'apps/b/index.js': 'import "shared/helper"',
        'package-lock.json': {
          lockfileVersion: version,
          packages: {
            '': root,
            'apps/a': a,
            'apps/b': b,
            'node_modules/@team/a': { link: true, resolved: 'apps/a' },
            'node_modules/@team/b': { link: true, resolved: 'apps/b' },
            'node_modules/stale': row,
            'node_modules/used': row,
            'node_modules/shared': row,
          },
          ...(version === 2 && {
            dependencies: {
              '@team/a': { version: 'file:apps/a', requires: a.dependencies },
              '@team/b': { version: 'file:apps/b' },
              stale: row,
              used: row,
              shared: row,
            },
          }),
        },
        ...extra,
      },
      protectedPaths,
    )
  }

  it.each([2, 3])('keeps sibling consumers and edits jointly owned declarations together on v%d', (v) => {
    const project = workspace(v)
    const findings = safe(project)
    expect(findings).toHaveLength(1)
    expect(new Set(findings[0].edits!.map((e) => e.path))).toEqual(
      new Set(['package.json', 'apps/a/package.json', 'package-lock.json']),
    )
    const after = apply(project)
    expect(after.owners.get('apps/a')!.data.dependencies).toEqual({ shared: '1' })
    expect(after.owners.get('')!.data.dependencies).toEqual({ used: '1' })
    expect(after.packages.has('node_modules/stale')).toBe(false)
    if (v === 2)
      expect(after.doc.data.dependencies).toMatchObject({ '@team/a': { requires: { shared: '1' } } })
  })

  it('keeps dependencies retained by a protected or incompletely scanned workspace', () => {
    expect(safe(workspace(3, {}, ['apps/a/package.json']))).toEqual([])
    expect(safe(workspace(3, { 'apps/c/package.json': { name: 'unlocked' } }))).toEqual([])
    expect(safe(workspace(3, { 'apps/a/package.json': '{' }))).toEqual([])
  })
})
