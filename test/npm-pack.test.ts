import { execFile } from 'node:child_process'
import { hash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

const script = new URL('../scripts/npm-pack.mjs', import.meta.url).href
const { rewriteLinks } = await import(/* @vite-ignore */ script)
const run = promisify(execFile)
const tag = 'v1.5.0'
const repo = 'https://github.com/EL4CTEO/shrink-anything/'
const raw = 'https://raw.githubusercontent.com/EL4CTEO/shrink-anything/' + tag + '/'
const shipped = new Set(['README.md', 'LICENSE', 'docs/cli.md', 'docs/examples/budget.json'])
const rewrite = (text: string) => rewriteLinks(text, 'docs/cli.md', shipped, tag)

test('pins omitted assets, evidence and source links with their query strings and fragments', () => {
  const blob = repo + 'blob/' + tag + '/'
  expect(rewrite('[demo](assets/demo.gif "Demo")')).toBe('[demo](' + raw + 'docs/assets/demo.gif "Demo")')
  expect(rewrite('![Capture](./assets/review.png)')).toBe('![Capture](' + raw + 'docs/assets/review.png)')
  expect(rewrite('[test](../scripts/npm-pack.mjs#L10)')).toBe('[test](' + blob + 'scripts/npm-pack.mjs#L10)')
  expect(rewrite('[samples]: <evidence/pack.json?plain=1#data>')).toBe(
    '[samples]: <' + blob + 'docs/evidence/pack.json?plain=1#data>',
  )
  expect(rewrite('[scripts](../scripts/)')).toBe('[scripts](' + repo + 'tree/' + tag + '/scripts)')
  expect(rewrite('[html](examples/Redux-Exports.html)')).toBe(
    '[html](' + blob + 'docs/examples/Redux-Exports.html)',
  )
})

test('handles HTML picture sources, alternative images and hrefs without touching unrelated markup', () => {
  const picture =
    '<source srcset="assets/wordmark-light.svg 1x, assets/wordmark.svg 2x"><img src=\'assets/demo.gif\' alt="Test">'
  const result = rewrite(picture)
  expect(result).toBe(picture.replaceAll('assets/', raw + 'docs/assets/'))
  expect(rewrite(result)).toBe(result)
  expect(rewrite('<img\n src="assets/demo.gif">')).toBe('<img\n src="' + raw + 'docs/assets/demo.gif">')
  expect(rewrite('<a href="../scripts/npm-pack.mjs">Pack</a>')).toBe(
    '<a href="' + repo + 'blob/' + tag + '/scripts/npm-pack.mjs">Pack</a>',
  )
})

test('keeps bundled portable media local while pinning omitted evidence and source files', () => {
  const demo = '![demo](docs/assets/demo.gif) <img src="docs/assets/review.png">'
  const files = new Set([...shipped, 'docs/assets/demo.gif', 'docs/assets/review.png'])
  const text = demo + ' [data](docs/evidence/pack.json) [script](scripts/portable.mjs)'
  const links: { from: string; path: string }[] = []
  const output = rewriteLinks(text, 'README.md', files, tag, links)
  expect(output.startsWith(demo)).toBe(true)
  expect(output).toContain(repo + 'blob/' + tag + '/docs/evidence/pack.json')
  expect(output).toContain(repo + 'blob/' + tag + '/scripts/portable.mjs')
  expect(links.map((link) => link.path)).toEqual(['docs/evidence/pack.json', 'scripts/portable.mjs'])
  expect(rewriteLinks(text, 'README.md', shipped, tag)).toContain(raw + 'docs/assets/demo.gif')
})

test('keeps in-package, anchor, external and example links byte-identical', () => {
  const input = [
    '[budget](examples/budget.json) [start](../README.md#quick-start) [license](../LICENSE)',
    '[top](#top) [guide](./cli.md?plain=1) <a href="../LICENSE">License</a>',
    '![external](https://img.example/demo.png?a=1&b=2) [contact](mailto:hello@example.org)',
    '`[bad](missing/file)`',
    '```md',
    '[example](assets/demo.gif)',
    '```',
    '<!-- [draft](../missing.md) -->',
    '~~~~',
    '<img src="assets/demo.gif">',
    '~~~~',
    '',
  ].join('\r\n')
  expect(rewrite(input)).toBe(input)
})

test('refuses missing, private, mis-cased or escaping targets', () => {
  for (const target of [
    'assets/DOES-NOT-EXIST.svg',
    'assets/Demo.gif',
    '../.npmrc',
    '../node_modules/typescript/package.json',
    '../../outside.txt',
    '%2e%2e/%2e%2e/file.txt',
    'file:///local',
    '/etc/hosts',
  ])
    expect(() => rewrite('[test](' + target + ')')).toThrow()
})

test('reproduces a real offline npm tarball without inheriting npm config or running hooks', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'shrink-npm-')))
  const cwd = join(dir, 'test project')
  try {
    const add = async (path: string, data: string | Buffer) => {
      await mkdir(dirname(join(cwd, path)), { recursive: true })
      await writeFile(join(cwd, path), data)
    }
    const checkout = (file: string) => readFile(new URL('../' + file, import.meta.url))
    for (const name of ['portable', 'npm-pack'])
      await add('scripts/' + name + '.mjs', await checkout('scripts/' + name + '.mjs'))
    const pkg = JSON.parse((await checkout('package.json')).toString())
    pkg.scripts = { prepack: 'node -e "process.exit(94)"', prepare: 'node -e "process.exit(95)"' }
    await add('package.json', JSON.stringify(pkg))
    await add('.npmrc', 'dry-run=true\n')
    await add('.env', 'NEVER_PACKAGE_ME=1')
    await add('LICENSE', 'license')
    const readme = '![demo](docs/assets/demo.gif) [guide](docs/cli.md)'
    await add('README.md', readme)
    await add('docs/assets/demo.gif', 'asset')
    await add('docs/examples/budget.json', '{}')
    await add('docs/cli.md', '[script](../scripts/npm-pack.mjs)')
    await add('skills/shrink-anything/SKILL.md', '[image](../../docs/assets/demo.gif)')
    for (const path of ['agents/openai.yaml', 'assets/logo.svg', 'assets/logo.png'])
      await add('skills/shrink-anything/' + path, 'included')
    for (const path of ['cli', 'index', 'engine', 'pack/archive', 'edits', 'inventory/literals']) {
      const js = 'dist/' + path + '.js'
      await add('src/' + path + '.ts', '')
      await add('dist/' + path + '.d.ts', '')
      if (path === 'engine') await add(js, 'export const VERSION = ' + JSON.stringify(pkg.version))
      else if (path === 'cli' || path === 'index') await add(js, 'export {}')
      else await add(js, await checkout(js))
    }
    const pack = async (out: string) => {
      const { stdout } = await run(process.execPath, ['scripts/npm-pack.mjs', '--out', out], {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          npm_config_dry_run: 'true',
          npm_config_userconfig: join(cwd, '.npmrc'),
          npm_execpath: join(cwd, 'forbidden.js'),
        },
      })
      return JSON.parse(stdout)
    }
    const first = join(dir, 'out one')
    const second = join(dir, 'out two')
    const report = await pack(first)
    expect(await pack(second)).toEqual(report)
    const bytes = await readFile(join(first, report.archive))
    expect(hash('sha256', bytes)).toBe(report.sha256)
    expect(report.size.gzipBytes).toBe(bytes.length)
    expect(report.rewritten).toBe(3)
    expect(report.targets).toEqual(['docs/assets/demo.gif', 'scripts/npm-pack.mjs'])
    expect((await readdir(join(first, 'package'))).sort()).toEqual(
      ['LICENSE', 'README.md', 'dist', 'docs', 'package.json', 'skills'].sort(),
    )
    expect(await readFile(join(first, 'package/README.md'), 'utf8')).toContain(
      'https://raw.githubusercontent.com/EL4CTEO/shrink-anything/v' + pkg.version + '/docs/assets/demo.gif',
    )
    expect(await readFile(join(cwd, 'README.md'), 'utf8')).toBe(readme)
    await expect(pack(first)).rejects.toThrow(/exists/)
    await expect(pack(join(cwd, 'out'))).rejects.toThrow(/outside/)
    await add('dist/index.js', "export const lazy = () => import('./missing.js')")
    await expect(pack(join(dir, 'missing'))).rejects.toThrow(/Missing build dependency/)
    expect(await readdir(dir)).not.toContain('missing')
    await add('dist/index.js', 'export {}')
    await add('docs/guide.md', 'npm_' + '0'.repeat(36))
    await expect(pack(join(dir, 'unsafe'))).rejects.toThrow(/Potential credential/)
    expect(await readdir(dir)).not.toContain('unsafe')
    await add('dist/stale.js', 'stale')
    await expect(pack(join(dir, 'stale'))).rejects.toThrow(/Review dist/)
    expect(await readdir(dir)).not.toContain('stale')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}, 120_000)
