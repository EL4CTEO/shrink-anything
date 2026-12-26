import { posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyzeInventory } from '../src/inventory/index.js'
import type { Project, SourceFile } from '../src/model.js'

function project(files: Record<string, string | Buffer>, protect: string[] = []): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries(files).map(([path, value]): SourceFile => ({
      path,
      ext: posix.extname(path).toLowerCase(),
      text: typeof value === 'string' ? value : null,
      hash: digest(value),
      bytes: Buffer.byteLength(value),
      protected: protect.includes(path),
    })),
  }
}

describe('npm inventory', () => {
  it('keeps script aliases, coverage providers, CLI configuration and scoped plugin shorthand', () => {
    const input = project({
      'package.json': JSON.stringify({
        scripts: { build: 'run-p checks formats', test: 'vitest --coverage', size: 'size-limit' },
        devDependencies: {
          'npm-run-all2': '1',
          '@vitest/coverage-v8': '1',
          '@stryker-mutator/core': '1',
          '@graphql-codegen/typescript-operations': '1',
          '@graphql-codegen/other': '1',
          '@microsoft/api-extractor': '1',
          'size-limit': '1',
          '@size-limit/file': '1',
        },
      }),
      'api-extractor.json': '{"$schema":"https://example.net/api-extractor/v7/schema.json"}',
      'codegen.yml': 'plugins:\n  - typescript-operations',
      'stryker.config.mjs': 'export default {}',
    })
    expect(analyzeInventory(input)).toMatchObject([{ name: '@graphql-codegen/other', risk: 'review' }])
  })

  it('keeps a local workspace host’s peers in the consuming package only', () => {
    const input = project({
      'packages/host/package.json': JSON.stringify({
        name: '@vendor/host',
        peerDependencies: { companion: '1' },
      }),
      'apps/web/package.json': JSON.stringify({
        dependencies: { '@vendor/host': 'workspace:*', companion: '1' },
      }),
      'apps/other/package.json': JSON.stringify({ dependencies: { companion: '1' } }),
      'apps/web/index.ts': "import '@vendor/host'",
      'apps/other/index.ts': 'export {}',
    })
    expect(analyzeInventory(input)).toMatchObject([{ path: 'apps/other/package.json', name: 'companion' }])
  })

  it.each([
    [
      'pnpm-lock.yaml',
      "packages:\n  '@vendor/host@1.2.3':\n    peerDependencies:\n      companion: ^1.0\n    dependencies:\n      stale: 1",
    ],
    [
      'pnpm-lock.yaml',
      '\t\t"@vendor/host@1.2.3": {\n\t\t\t"peerDependencies": {\n\t\t\t\t"companion": {\n\t\t\t\t\t"specifier": "1",\n\t\t\t\t},\n\t\t\t},\n\t\t},',
    ],
    ['yarn.lock', '"@vendor/host@npm:^1":\n  peerDependencies:\n    companion: "*"'],
    [
      'package-lock.json',
      JSON.stringify({
        packages: {
          'node_modules/@vendor/host': {
            peerDependencies: { companion: '^1' },
            dependencies: { stale: '1' },
          },
        },
      }),
    ],
  ])('uses %s peer declarations without treating an installation as usage', (path, metadata) => {
    const input = project(
      {
        'package.json': JSON.stringify({ dependencies: { '@vendor/host': '1', companion: '1', stale: '1' } }),
        'main.ts': "import '@vendor/host'",
        [path]: metadata,
      },
      [path],
    )
    expect(analyzeInventory(input)).toMatchObject([{ name: 'stale', risk: 'review' }])
  })

  it('accounts for framework companions without hiding unrelated packages', () => {
    const input = project({
      'package.json': JSON.stringify({
        dependencies: {
          '@chakra-ui/react': '2',
          '@emotion/react': '11',
          '@emotion/styled': '11',
          'framer-motion': '11',
          stale: '1',
        },
      }),
      'main.tsx': "import '@chakra-ui/react'",
    })
    expect(analyzeInventory(input)).toMatchObject([{ name: 'stale', risk: 'review' }])
  })

  it('recognizes escaped JavaScript package specifiers without evaluating source', () => {
    const input = project({
      'package.json': '{"private":true,"dependencies":{"@vendor/lib":"1","example":"1"}}',
      'index.ts': 'import "@vendor\\/lib"; import "\\u{65}\\x78ample"',
    })
    expect(analyzeInventory(input)).toEqual([])
  })

  it('retains packages loaded by template literal or concatenated family prefix', () => {
    const input = project({
      'package.json': JSON.stringify({
        private: true,
        dependencies: {
          '@vendor/wasm-parser': '1',
          '@vendor/wasm-sdk': '1',
          'engine-arm64': '1',
          'old-lib': '1',
        },
      }),
      'index.ts':
        'require.resolve(\x60@vendor/wasm-\x24{lang}/file.js\x60); import("engine-" + arch); const label = "o" + id',
    })
    expect(analyzeInventory(input)).toMatchObject([{ name: 'old-lib', risk: 'review' }])
  })

  it('uses command aliases, lockfile bin mappings, companion plugins and implicit config paths', () => {
    const input = project(
      {
        'package.json': JSON.stringify({
          scripts: { test: 'bnt && oxlint && analyze-trace && command-x' },
          devDependencies: {
            'better-node-test': '1',
            oxlint: '1',
            'oxlint-tsgolint': '1',
            '@typescript/analyze-trace': '1',
            'some-library': '1',
            'some-compiler': '1',
            'stale-tool': '1',
          },
        }),
        'package-lock.json': JSON.stringify({
          packages: {
            'node_modules/some-library': { bin: { 'command-x': 'dist/command.js' } },
            'node_modules/stale-tool': { bin: { unused: 'main.js' } },
          },
        }),
        'some-compiler.config.mjs': 'export default {}',
      },
      ['package-lock.json'],
    )
    expect(analyzeInventory(input)).toMatchObject([{ name: 'stale-tool', risk: 'review' }])
    expect(analyzeInventory(input)[0].evidence[0]).toContain('under the project root.')
  })

  it('keeps script tools, plugins, aliases, metadata, scoped subpaths and protected usages', () => {
    const deps = [
      'unused-dep',
      'css-package',
      'optional',
      'bundled',
      'peer',
      '@my/tool',
      '@org/pkg',
      'required',
      'dynamic',
      'typings',
      'framework-plugin-x',
      'eslint-config-y',
      'react',
      'react-dom',
      'tslib',
      'typescript',
      '@types/node',
      'vite',
      'test-only',
      'configured',
      'escaped',
    ]
    const pkg = JSON.stringify({
      private: true,
      scripts: { test: '@my/tool test && tsc' },
      dependencies: {
        ...Object.fromEntries(deps.map((name) => [name, '1'])),
        alias: 'npm:real@1',
        local: 'file:../local',
      },
      optionalDependencies: { optional: '1' },
      peerDependencies: { peer: '1' },
      bundledDependencies: ['bundled'],
      devDependencies: { linting: '1' },
    })
    const input = project(
      {
        'package.json': pkg,
        'main.ts': [
          "import '@org/pkg/feature'",
          "export type { T } from 'typings'",
          "require.resolve('required')",
          "await import('dynamic')",
          "import 'esc\\u0061ped'",
        ].join('\n'),
        'style.css': '@import "css-package/colors.css";',
        'config.json': '{"enable": ["configured"]}',
        'test/test.ts': "require('test-only')",
      },
      ['test/test.ts'],
    )
    const findings = analyzeInventory(input)
    expect(findings.map((f) => f.name)).toEqual(['unused-dep', 'linting'])
    expect(findings.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
  })

  it('limits sibling usage to its own package and counts nested usage for hoisted declarations', () => {
    const child = JSON.stringify({ private: true, dependencies: { shared: '1' } })
    const input = project({
      'package.json': JSON.stringify({
        workspaces: ['apps/*'],
        dependencies: { hoisted: '1', 'app-b': '1' },
      }),
      'apps/a/package.json': child,
      'apps/a/index.js': "import 'hoisted'",
      'apps/b/package.json': JSON.stringify({ name: 'app-b', dependencies: { shared: '1' } }),
      'apps/b/index.js': "import 'shared'",
    })
    expect(analyzeInventory(input)).toMatchObject([
      { path: 'apps/a/package.json', name: 'shared', risk: 'review' },
    ])
  })

  it('retains valid JSON, BOM, CRLF and unrelated formatting under every subset of safe edits', () => {
    const names = ['a-first', 'a-second', 'a-third', 'a-fourth', 'a-fifth']
    const dependencies = Object.fromEntries(names.map((name) => [name, '^1.2.3']))
    const manifest =
      '\uFEFF' +
      JSON.stringify({ description: '☎ 🌟', private: true, dependencies }, null, 2).replaceAll('\n', '\r\n') +
      '\r\n'
    for (let mask = 0; mask < 32; mask++) {
      const keep = names.filter((_, i) => mask & (1 << i))
      const input = project({
        'package.json': manifest,
        'index.ts': 'export {}\n' + keep.map((name) => "import '" + name + "'").join('\n'),
      })
      const findings = normalize(input, analyzeInventory(input))
      expect(select(findings)).toHaveLength(findings.length)
      expect(findings.flatMap((item) => item.name!.split(', ')).sort()).toEqual(
        names.filter((n) => !keep.includes(n)).sort(),
      )
      for (let subset = 1; subset < 2 ** findings.length; subset++) {
        const selected = findings.filter((_, i) => subset & (1 << i))
        const after = changesFor(input, selected)[0].after!
        const deleted = selected.flatMap((item) => item.name!.split(', '))
        const result = after.toString()
        expect(result).toMatch(/^\uFEFF\{\r\n  "description": "☎ 🌟",\r\n/)
        if (mask === 0) expect(result).toContain('"dependencies": {}')
        expect(Object.keys(JSON.parse(result.slice(1)).dependencies)).toEqual(
          names.filter((name) => !deleted.includes(name)),
        )
        expect(Buffer.byteLength(manifest) - after.length).toBe(
          selected.reduce((n, item) => n + item.bytes, 0),
        )
      }
    }
  })

  it.each(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'npm-shrinkwrap.json'])(
    'does not use %s as usage evidence or leave lockfile drift',
    (lock) => {
      const input = project(
        {
          'package.json': '{\n  "private":true,\n  "dependencies":{\n    "dead":"1"\n  }\n}',
          'index.js': 'export {}',
          [lock]: 'dead',
        },
        [lock],
      )
      const [item] = analyzeInventory(input)
      expect(item).toMatchObject({ name: 'dead', line: 4, risk: 'review' })
      expect(item.evidence.join(' ')).toContain(lock)
      expect(item.edits).toBeUndefined()
    },
  )

  it.each(['require(name)', 'import(prefix + suffix)', "import('pkg-' + variant)", 'require.resolve(x)'])(
    'defers computed module loading in %s',
    (source) => {
      const input = project({
        'package.json': '{"private":true,"dependencies":{"x-pkg":"1"}}',
        'index.js': source,
      })
      expect(analyzeInventory(input)).toMatchObject([{ name: 'x-pkg', risk: 'review' }])
    },
  )

  it('does not edit public, malformed, protected, duplicate or uninspectable manifests', () => {
    const privatePkg = '{"private":true,"dependencies":{"declared":"1"}}'
    for (const bad of [
      privatePkg.slice(0, -1),
      '{"dependencies":{"declared":"1","declared":"2"}}',
      '{"dependencies":{"declared":"1"},"dependencies":{}}',
      '{"dependencies":{"declared":null}}',
    ]) {
      expect(analyzeInventory(project({ 'package.json': bad, 'index.js': 'export {}' }))).toEqual([])
    }
    expect(analyzeInventory(project({ 'package.json': privatePkg }, ['package.json']))).toEqual([])
    for (const input of [
      project({ 'package.json': privatePkg.replace('true', 'false'), 'index.js': 'export {}' }),
      project({ 'package.json': privatePkg, 'index.ts': Buffer.from([0]) }),
      project({ 'package.json': privatePkg }),
      { ...project({ 'package.json': privatePkg, 'index.ts': 'export {}' }), warnings: ['Skipped file'] },
    ])
      expect(analyzeInventory(input)).toMatchObject([{ name: 'declared', risk: 'review' }])
  })
})

describe('media and byte-identical copies', () => {
  it('resolves Android resources by identifier across densities and nine-patch variants', () => {
    const input = project({
      'AndroidManifest.xml': '<app android:icon="@mipmap/ic_launcher"/>',
      'Main.kt': 'val shape = R.drawable.bubble',
      'res/mipmap-xhdpi/ic_launcher.png': 'high',
      'res/mipmap-mdpi/ic_launcher.png': 'medium',
      'res/drawable/bubble.9.png': 'patch',
    })
    expect(analyzeInventory(input)).toEqual([])
  })

  it('keeps component logo keys, extensionless paths and separately licensed art', () => {
    const input = project({
      'landing.vue': "<BrandList :logos=\"['company', 'merchant']\" />",
      'site.ts': 'import "./illustrations/river"',
      'public/company.svg': 'first',
      'public/merchant.svg': 'second',
      'illustrations/river.png': 'third',
      'ext/LICENSE': 'All rights reserved.',
      'ext/wordmark.png': 'fourth',
      LICENSE: 'Example license',
      'unused.png': 'last',
    })
    expect(analyzeInventory(input)).toMatchObject([{ path: 'unused.png', risk: 'safe' }])
  })

  it('does not confuse package names in manifests or lockfiles with bare asset names', () => {
    const input = project({
      'package.json': '{"dependencies":{"picture":"1"}}',
      'package-lock.json': '{"packages":{"node_modules/backup":{"name":"backup"}}}',
      'index.js': "import 'other'",
      'picture.png': 'image',
      'backup.png': 'copy',
    })
    expect(
      analyzeInventory(input)
        .filter((item) => item.kind === 'asset')
        .map((item) => item.path),
    ).toEqual(['picture.png', 'backup.png'])
  })

  it('recognizes escaped CSS, Markdown, HTML and JavaScript asset paths', () => {
    const input = project({
      'app.css': 'body { background: url(../header\\ image.jpg) }',
      'README.md': '![sample](plot\\(1\\).svg) <img src="red&amp;blue.webp">',
      'app.js': 'import "./\\x62adge.png"',
      'header image.jpg': 'one',
      'plot(1).svg': 'two',
      'red&blue.webp': 'three',
      'badge.png': 'four',
    })
    expect(analyzeInventory(input)).toEqual([])
  })

  it('respects directories published through npm files and export maps in nested packages', () => {
    const input = project({
      'pkg/package.json': JSON.stringify({
        files: ['dist', 'docs'],
        exports: { './flags/*': { default: './icons/*.png' } },
      }),
      'pkg/docs/art.png': 'published',
      'pkg/icons/one.png': 'one',
      'pkg/icons/nested/two.png': 'two',
      'src/main.ts': 'export {}',
      'src/unused.png': 'stale',
    })
    expect(analyzeInventory(input)).toMatchObject([{ path: 'src/unused.png', risk: 'safe' }])
  })

  it('keeps implied high-density variants and normalized Unicode references', () => {
    const input = project({
      'src/main.js': "import './banner.png'; import './caf%C3%A9.jpg'",
      'src/banner.png': 'one',
      'src/banner@2x.png': 'two',
      'src/banner@3x.png': 'three',
      'src/cafe\u0301.jpg': 'four',
    })
    expect(analyzeInventory(input)).toEqual([])
  })

  it('retains one canonical copy even when the entire group has no source references', () => {
    const input = project({ 'index.ts': 'export {}', 'a.png': 'same', 'b.png': 'same', 'c.png': 'same' })
    const findings = normalize(input, analyzeInventory(input))
    expect(select(findings).map((f) => f.path)).toEqual(['b.png', 'c.png'])
    expect(findings.at(-1)).toMatchObject({ path: 'a.png', risk: 'review' })
  })

  it('keeps protected references, CSS, URL encoding, case differences, query strings, anchors and shared basenames', () => {
    const input = project(
      {
        'src/main.ts': "import banner from '@/img/banner.png?url'",
        '.gitignore': '*.log',
        'tsconfig.json': '{"include":["src/**/*.ts"]}',
        'test/example.md': '![test](test.png) <img src="dots.svg#icon"/>',
        'src/main.css':
          "body{background:url('../pictures/see%20me.jpg?x=3')} @font-face{src:url(FONT.WOFF2)}",
        'img/banner.png': 'one',
        'other/banner.png': 'two',
        'pictures/see me.jpg': 'three',
        'img/dots.svg': '<svg/>',
        'img/test.png': 'four',
        'font.woff2': 'five',
        'public/favicon.ico': 'six',
        'src/unused.PNG': Buffer.from([0, 1, 2, 3]),
        'src/protected.png': 'ignored',
        'src/data.json': '{}',
      },
      ['test/example.md', 'src/protected.png'],
    )
    const findings = analyzeInventory(input)
    expect(findings).toMatchObject([{ path: 'src/unused.PNG', kind: 'asset', bytes: 4, risk: 'safe' }])
    expect(changesFor(input, normalize(input, findings))).toMatchObject([
      { path: 'src/unused.PNG', after: null },
    ])
  })

  it.each([
    'import.meta.glob("./icons/*")',
    'require.context("./icons")',
    'fs.readdirSync("icons")',
    'new URL(path, import.meta.url)',
    'const file = \x60assets/\x24{variant}.png\x60',
    '<img src={path}/>',
    'express.static("icons")',
    'const url = "/assets/" + key',
  ])('does not remove assets on dynamic path evidence in %s', (code) => {
    const [item] = analyzeInventory(project({ 'src/main.tsx': code, 'icons/a.png': 'a' }))
    expect(item.risk).toBe('review')
    expect(item.edits).toBeUndefined()
  })

  it('uses the referenced copy as keeper, with one finding per extra copy regardless of order', () => {
    const blob = Buffer.from([1, 2, 3])
    const input = project({
      'src/assets/a.png': blob,
      'src/assets/y.png': blob,
      'src/assets/z.png': blob,
      'src/main.js': "import './assets/z.png'; import './assets/y.png'",
      'src/assets/b.png': Buffer.from([1, 2, 4]),
    })
    const result = normalize(input, analyzeInventory(input))
    expect(result).toMatchObject([
      { kind: 'duplicate', path: 'src/assets/a.png', risk: 'safe', related: [{ path: 'src/assets/y.png' }] },
      { kind: 'asset', path: 'src/assets/b.png', risk: 'safe' },
      {
        kind: 'duplicate',
        path: 'src/assets/z.png',
        risk: 'review',
        related: [{ path: 'src/assets/y.png' }],
      },
    ])
    input.files.reverse()
    expect(normalize(input, analyzeInventory(input))).toEqual(result)
  })

  it('keeps a protected canonical copy and reports identical non-media files for review', () => {
    const data = 'something substantial '.repeat(24)
    const input = project(
      {
        'docs/data.txt': data,
        'old/data.txt': data,
        'z.txt': data,
        empty: '',
        marker: '',
      },
      ['z.txt'],
    )
    expect(analyzeInventory(input)).toMatchObject([
      { path: 'docs/data.txt', kind: 'duplicate', risk: 'review', related: [{ path: 'z.txt' }] },
      { path: 'old/data.txt', kind: 'duplicate', risk: 'review', related: [{ path: 'z.txt' }] },
    ])
  })

  it('defers external directories, standalone media collections and incomplete scans', () => {
    for (const input of [
      project({ 'public/a.png': 'x', 'src/main.js': 'export {}' }),
      project({ 'resources/a.png': 'x', 'src/main.js': 'export {}' }),
      project({ 'assets/a.png': 'x' }),
      project({ 'src/a.png': 'x', 'src/app.ts': Buffer.from([1]) }),
      { ...project({ 'src/a.png': 'x', 'src/app.ts': 'export {}' }), warnings: ['missing file'] },
    ])
      expect(analyzeInventory(input)).toMatchObject([{ risk: 'review' }])
  })
})

describe('review-only ecosystem manifests', () => {
  it.each([
    '# This file is autogenerated by pip-compile with Python 3.11',
    '#    uv pip compile pyproject.toml -o requirements.txt',
    '# via another-package',
  ])('skips generated or solver-annotated requirement pins (%s)', (header) => {
    const input = project({
      'app.py': 'print(1)',
      'requirements.txt': header + '\ntransitive==1.0.2\n',
      'requirements.in': 'direct==2.0',
    })
    expect(analyzeInventory(input)).toMatchObject([{ path: 'requirements.in', name: 'direct' }])
  })

  it('only considers locked, plain Composer libraries with verifiable PSR-4 namespaces', () => {
    const packages = [
      { name: 'live/library', type: 'library', autoload: { 'psr-4': { 'Vendor\\Live\\': 'src/' } } },
      { name: 'wired/library', type: 'library', autoload: { 'psr-4': { 'Wired\\': 'src/' } } },
      { name: 'aliased/library', type: 'library', autoload: { 'psr-4': { 'Aliased\\': 'src/' } } },
      {
        name: 'side/effect',
        type: 'library',
        autoload: { files: ['setup.php'], 'psr-4': { 'Side\\': 'src/' } },
      },
      { name: 'composer/plugin', type: 'composer-plugin', autoload: { 'psr-4': { 'Plugin\\': 'src/' } } },
      { name: 'dead/package', type: 'library', autoload: { 'psr-4': { 'Unrelated\\Pkg\\': 'src/' } } },
    ]
    const require = Object.fromEntries(packages.map((pkg) => [pkg.name, '^1']))
    const input = project(
      {
        'php/composer.json': JSON.stringify(
          { require: { ...require, 'not/locked': '1', 'ext-json': '*' } },
          null,
          2,
        ),
        'php/composer.lock': JSON.stringify({ packages }),
        'php/app.php': '<?php use Vendor\\Live\\App; use Aliased as Other;',
        'php/services.yml': 'service: Wired\\Service',
      },
      ['php/composer.lock', 'php/services.yml'],
    )
    expect(analyzeInventory(input)).toMatchObject([
      { name: 'dead/package', risk: 'review', line: 8, rule: 'inventory.unused-composer' },
    ])
    input.files = input.files.filter((file) => file.ext !== '.lock')
    expect(analyzeInventory(input)).toEqual([])
  })

  it('keeps build backends and entry points declared in protected Python metadata', () => {
    const input = project(
      {
        'requirements/packaging.txt': 'flit-core\nanother-dep\ncallme\nunreferenced',
        'pyproject.toml': [
          '[build-system]',
          'requires=["flit_core>=4", "another_dep"]',
          'build-backend="flit_core.buildapi"',
          '[project.scripts]',
          'entry = "callme.main:start"',
        ].join('\n'),
        'app.py': 'print(1)',
      },
      ['pyproject.toml'],
    )
    expect(analyzeInventory(input)).toMatchObject([{ name: 'unreferenced', line: 4 }])
  })

  it('recognizes normalized Python distributions, aliases, tools, extras and protected imports', () => {
    const input = project(
      {
        'requirements.txt': [
          '# imports',
          'Pillow',
          'PyYAML>=1.2',
          'requests[socks]>=2.0',
          'local-lib',
          'pytest-cov',
          'orphan>=1,<2',
          '-r other.txt',
          '-e .',
          'git+https://example.org/repo',
          'conditional; python_version < "3.11"',
        ].join('\n'),
        'src/a.py': 'from PIL import Image\nimport yaml, requests',
        'test/test_a.py': 'import local_lib',
      },
      ['test/test_a.py'],
    )
    expect(analyzeInventory(input)).toMatchObject([
      { name: 'orphan', line: 7, rule: 'inventory.unused-python', risk: 'review' },
    ])
  })

  it('distinguishes PEP 621 and Poetry dependencies from optional, build and metadata tables', () => {
    const input = project({
      'pyproject.toml': [
        '[project]',
        'name = "hello"',
        'dependencies = [',
        ' "requests[socks]", # "other"',
        " 'orphan>=3',",
        ']',
        '[project.optional-dependencies]',
        'docs = ["sphinx"]',
        '[tool.poetry.dependencies]',
        'python = "^3.13"',
        'local = {path="../local"}',
        '"python-dotenv" = "1"',
        'stale = "1"',
      ].join('\n'),
      'src/main.py': 'import requests, dotenv',
    })
    expect(analyzeInventory(input)).toMatchObject([
      { name: 'orphan', line: 5 },
      { name: 'stale', line: 13 },
    ])
  })

  it('checks crate aliases and Go subpackage imports without targeting dev or indirect requirements', () => {
    const input = project({
      'Cargo.toml': [
        '[dependencies]',
        'my-lib = "1"',
        'renamed = { package="lib", version="1" }',
        'extra = { version="1", optional=true }',
        'old-crate = "1"',
        '[dev-dependencies]',
        'dev = "1"',
      ].join('\n'),
      'src/main.rs': 'use my_lib::Foo; fn main(){renamed::init()}',
      'go.mod': [
        'module example.net/app',
        'require (',
        ' example.net/pkg v1.2.3',
        ' example.net/second v1.0.0 // indirect',
        ' example.net/orphan v2.1.0+incompatible',
        ')',
        'require example.net/new v1.0.0',
      ].join('\n'),
      'main.go': 'package main\nimport ("example.net/pkg/sub"; _ "example.net/new")',
    })
    const result = analyzeInventory(input)
    expect(result).toMatchObject([
      { name: 'old-crate', rule: 'inventory.unused-cargo', line: 5 },
      { name: 'example.net/orphan', rule: 'inventory.unused-go', line: 5 },
    ])
    expect(result.every((item) => item.risk === 'review' && !item.edits)).toBe(true)
  })

  it('skips malformed TOML, protected declarations and manifests without source coverage', () => {
    const input = project(
      {
        'Cargo.toml': '[dependencies]\nnot_used = "1"',
        'requirements.txt': 'nobody',
        'pyproject.toml': '[project]\ndependencies = ["broken",',
        'app.py': 'print(1)',
      },
      ['requirements.txt'],
    )
    expect(analyzeInventory(input)).toEqual([])
  })
})
