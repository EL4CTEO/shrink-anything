import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { graphPage } from '../src/explorer/index.js'
import { select } from '../src/edits.js'
import { check, deliver, scan } from '../src/engine.js'
import { fromPlan, savePlan } from '../src/handoff.js'
import { profileKey } from '../src/scope.js'
import { pageContent } from '../src/ui/view.js'
import { palette } from '../src/display.js'
import stringWidth from 'string-width'

it('reflows large diffs linearly, preserving grapheme clusters and dropping terminal escapes', () => {
  const value = '+' + 'x'.repeat(1_000_000) + '\n-\x1b[34m🇮🇹caffè中👩‍💻\x1b[0m'
  const content = pageContent(value)
  const screen = { w: 88, h: 24, p: palette(false) }
  const first = content(screen)
  expect(content({ ...screen, h: 32 })).toBe(first)
  expect(first.join('')).toBe('+' + 'x'.repeat(1_000_000) + '-🇮🇹caffè中👩‍💻')
  const unicode = pageContent('a🇮🇹caffè中👩‍💻')({ ...screen, w: 4 })
  expect(unicode.every((x) => x.isWellFormed() && stringWidth(x) <= 4)).toBe(true)
  expect(unicode.join('')).toBe('a🇮🇹caffè中👩‍💻')
  expect(unicode.some((x) => x.includes('👩‍💻'))).toBe(true)
  expect(content({ ...screen, w: 110 })).not.toBe(first)
})

function workspace() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'shrink integrated ')))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(dir, 'target')
  mkdirSync(root)
  const opts = { cwd: root, windowsHide: true, timeout: 60000, encoding: 'utf8' as const }
  const run = (...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [resolve('dist/cli.js'), '--json', ...args], opts))
  return { dir, root, run, opts }
}

it('replays the asset benchmark with recognized pass counts through verification, cut and undo', () => {
  const { root, opts } = workspace()
  const script = resolve('scripts/asset-check.mjs')
  const evidence = JSON.parse(readFileSync(resolve('docs/evidence/asset-verify.json'), 'utf8'))
  expect(hash('sha256', readFileSync(script))).toBe(evidence.scriptSha256)
  const input = '{ "type" : "FeatureCollection", "features" : [] }\n'
  writeFileSync(join(root, 'world.geojson'), input)
  const result = JSON.parse(execFileSync(process.execPath, [script, root], opts))
  expect(result.accepted).toBe(1)
  expect(result.savedBytes).toBeGreaterThan(0)
  expect(result.beforeTree).toBe(result.restoredTree)
  expect(result.before.contentDigest).toBe(result.after.contentDigest)
  expect(readFileSync(join(root, 'world.geojson'), 'utf8')).toBe(input)
}, 60000)

it('keeps checked-in generated workers readable and respects their no-modification notice', async () => {
  const { root } = workspace()
  mkdirSync(join(root, 'public'))
  const body = 'export const copy = (name) => { return { name: name }; }\n'
  writeFileSync(
    join(root, 'public/mockServiceWorker.js'),
    '/** ' + 'License '.repeat(85) + 'Please do NOT modify this file. */\n' + body,
  )
  writeFileSync(join(root, 'public/other.js'), '// Do not edit generated file\n' + body)
  writeFileSync(join(root, 'regular.js'), body)
  const result = await scan(root, { deep: true, only: ['simplify'] })
  const files = result.project.files.filter((f) => f.protected).map((f) => f.path)
  expect(files).toEqual(['public/mockServiceWorker.js', 'public/other.js'])
  expect(result.findings.some((f) => f.path === 'regular.js' && f.edits?.length)).toBe(true)
  expect(result.findings.some((f) => f.path.startsWith('public/') && f.edits?.length)).toBe(false)
})

it('keeps quick help short and makes every command discoverable on demand', () => {
  const show = (...args: string[]) =>
    execFileSync(process.execPath, [resolve('dist/cli.js'), ...args], { encoding: 'utf8', timeout: 20000 })
  const quick = show('--help')
  expect(quick.trim().split('\n').length).toBeLessThanOrEqual(24)
  expect(quick).toContain('scan --full')
  expect(quick).toContain('--help-all')
  const full = show('--help-all')
  for (const name of [
    '--exclude',
    '--graph',
    '--entry',
    '--deps',
    '--assets',
    'mcp',
    'recover',
    'task',
    'pack',
    'bundle',
    'completion',
    '--timeout',
  ])
    expect(full).toContain(name)
  expect(show('scan', '--help')).toContain('--full')
  expect(show('bundle', '--help')).toContain('--min-gzip-saved')
})

it('rechecks ignored tests between an interactive verification and delivery', async () => {
  const { root } = workspace()
  writeFileSync(join(root, '.gitignore'), 'manual.test.js\n')
  const body = 'export const square = n => { return n * n; }\n'
  writeFileSync(join(root, 'entry.js'), body)
  writeFileSync(join(root, 'manual.test.js'), "console.log('Tests: 2 passed')")
  const first = await scan(root, { deep: true, only: ['simplify'] })
  const plan = await check(first, undefined, {
    argv: [process.execPath, 'manual.test.js'],
    maxRuns: 1,
    timeoutMs: 10000,
  })
  expect(plan.accepted.length).toBe(1)
  writeFileSync(join(root, 'manual.test.js'), "throw Error('now fails')")
  await expect(deliver(first, plan)).rejects.toThrow(/inputs changed/)
  expect(readFileSync(join(root, 'entry.js'), 'utf8')).toBe(body)
})

it('exports real binary image patches, round trips git apply and restores the original with undo', () => {
  const { root, dir, run, opts } = workspace()
  const original = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAAAAADhZOFXAAAAU0lEQVR4AQFIALf/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEgAAR71yboAAAAASUVORK5CYII=',
    'base64',
  )
  const name = 'caffè icon.png'
  const file = join(root, name)
  const bytes = () => readFileSync(file)
  writeFileSync(file, original)
  writeFileSync(join(root, 'index.html'), '<img src="' + name + '">')
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      ...opts,
      env: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    })
  git('init', '-q', '--template=')
  const filePatch = join(dir, 'binary.patch')
  const scope = ['--assets', '--only', 'asset']
  const result = run(...scope, 'plan', '--patch', filePatch)
  expect(result.diff).toContain('Binary replacement')
  expect(result.diff).not.toContain('iVBOR')
  expect(readFileSync(filePatch, 'utf8')).toContain('GIT binary patch')
  git('apply', '--check', filePatch)
  git('apply', filePatch)
  const optimized = bytes()
  expect(optimized.length).toBeLessThan(original.length)
  git('apply', '-R', filePatch)
  expect(bytes()).toEqual(original)
  const check =
    "const b=require('node:fs').readFileSync('caffè icon.png'); if(b.readUInt32BE(0)!==0x89504e47)throw Error(); console.log('Tests: 1 passed')"
  expect(run(...scope, 'cut', '--', process.execPath, '-e', check)).toMatchObject({ applied: true })
  expect(bytes()).toEqual(optimized)
  run('undo')
  expect(bytes()).toEqual(original)
})

it('shares the --full profile between reports, saved plans and explicit flags, preserving entry paths', async () => {
  const { root, dir } = workspace()
  writeFileSync(join(root, 'entry.js'), 'export const live = (x) => { return x * 2; }\n')
  writeFileSync(join(root, 'second.js'), 'export const flag = 1\n')
  const entries = ['entry.js', 'second.js']
  const first = await scan(root, { full: true, entries })
  const explicit = {
    deep: true,
    assets: true,
    graph: true,
    deps: true,
    entries: ['second.js', 'entry.js', 'entry.js'],
  }
  expect(profileKey(explicit)).toEqual(profileKey(first.options))
  const plan = join(dir, 'selection.json')
  const edits = select(first.findings)
  expect(edits.some((f) => f.rule === 'simplify.concise-arrow')).toBe(true)
  await savePlan(plan, first, edits)
  expect(await fromPlan(plan, await scan(root, explicit))).toEqual(edits.map((e) => e.id))
  await expect(fromPlan(plan, await scan(root, { full: true, entries: ['entry.js'] }))).rejects.toThrow()
})

it('embeds untrusted graph labels only as data and binds the offline script and styles to their hashes', () => {
  const payload = '</script><script>window.unwanted=true</script>&\u2028'
  const html = graphPage(
    payload,
    {
      modules: 1,
      reachable: 0,
      nodes: [{ path: payload, bytes: 4, protected: false, reachable: false, reasons: [] }],
      roots: [],
      edges: [],
      groups: [{ paths: [payload], bytes: 4 }],
      exports: [],
      warnings: [payload],
    },
    payload,
  )
  expect(html).not.toContain('<script>window.unwanted')
  expect(html).not.toMatch(/<script[^>]+src=|<link /)
  expect(html).toContain("default-src 'none'")
  for (const tag of ['style', 'script']) {
    const body = html.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'))![1]
    expect(html).toContain(tag + "-src 'sha256-" + hash('sha256', body, 'base64') + "'")
  }
  expect(JSON.parse(html.match(/id="payload">([\s\S]*?)<\/script>/)![1]).nodes[0].path).toContain('</script>')
})
