import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { expect, onTestFinished, test } from 'vitest'

const cli = join(import.meta.dirname, '..', 'dist', 'cli.js')
const execute = promisify(execFile)
const assets = {
  'index.html': '<img src="assets/current.svg"><!-- private page content -->',
  'assets/current.svg': '<svg id="current"/>',
  'assets/unused.svg': '<svg id="private asset content"/>',
  'public/spare badge.svg': '<svg id="external"/>',
}

// Keep exports outside the scan root so saving a report cannot change a later scan.
function fixture(files: Record<string, string> = assets) {
  const base = mkdtempSync(join(tmpdir(), 'shrink exports '))
  onTestFinished(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }))
  const root = join(base, 'tiny & orchard')
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const paths = () => readdirSync(root, { recursive: true }).sort()
  const original = paths()
  function unchanged() {
    expect(paths()).toEqual(original)
    for (const [path, text] of Object.entries(files))
      expect(readFileSync(join(root, path))).toEqual(Buffer.from(text))
  }
  async function run(...args: string[]) {
    const { stdout } = await execute(process.execPath, [cli, '--dir', root, '--only', 'asset', ...args], {
      cwd: base,
      windowsHide: true,
      timeout: 30_000,
      encoding: 'utf8',
    })
    return stdout
  }
  return { run, base, root, unchanged }
}

test('all six report formats describe the same scoped findings without exposing source text', async () => {
  const { run, unchanged } = fixture()
  const report = (format: string) => run('report', '--format', format)
  const json = await report('json')
  const { summary, findings } = JSON.parse(json)
  const bytes = Buffer.byteLength(assets['assets/unused.svg'])
  expect(summary).toMatchObject({ files: 4, eligible: 1, review: 1, estimatedBytes: bytes })
  expect(findings).toMatchObject([
    { path: 'assets/unused.svg', risk: 'safe', line: 1 },
    { path: 'public/spare badge.svg', risk: 'review', line: 1 },
  ])
  const [svg, agent] = await Promise.all([report('svg'), report('agent')])
  const [html, sarif] = await Promise.all([report('html'), report('sarif')])
  const markdown = await report('markdown')
  expect(svg).toMatch(/^<svg\b/)
  expect(svg).toContain('tiny &amp; orchard')
  expect(svg).toContain('1 ready to test, up to ' + bytes + ' bytes')
  expect(svg).toContain('1 for manual review')
  expect(agent).toContain('shrink-anything explain ' + findings[0].id)
  expect(markdown).toContain('## Evidence')
  const embedded = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)
  expect(JSON.parse(embedded![1]).findings).toMatchObject(findings)
  const data = JSON.parse(sarif)
  expect(data.version).toBe('2.1.0')
  expect(data.runs[0].results).toHaveLength(2)
  for (const [i, f] of findings.entries()) {
    expect(f).not.toHaveProperty('edits')
    expect(f.id).toMatch(/^[a-f0-9]{12}$/)
    expect(markdown).toContain(f.id)
    expect(agent).toContain(f.id)
    expect(data.runs[0].results[i]).toMatchObject({
      ruleId: f.rule,
      level: i === 0 ? 'warning' : 'note',
      partialFingerprints: { 'shrinkId/v1': f.id },
      locations: [
        { physicalLocation: { artifactLocation: { uri: encodeURI(f.path) }, region: { startLine: f.line } } },
      ],
    })
  }
  for (const text of [svg, agent, html, sarif, markdown, json])
    expect(text).not.toMatch(/private (page|asset) content/)
  unchanged()
}, 90_000)

test('task matches the agent export, respects --limit and --out, and neither command overwrites files', async () => {
  const { run, base, root, unchanged } = fixture()
  const full = join(base, 'agent report.md')
  const short = join(base, 'one finding.md')
  await run('report', '--format', 'agent', '--out', full)
  const expected = await run('task')
  expect(readFileSync(full, 'utf8')).toBe(expected)
  expect(expected).toContain('Showing 2 of 2')
  const args = ['task', '--limit', '1']
  const one = await run(...args)
  expect(one).toContain('Showing 1 of 2')
  expect(one).toContain('assets/unused.svg:1')
  expect(one).not.toContain('public/spare')
  await run(...args, '--out', short)
  expect(readFileSync(short, 'utf8')).toBe(one)

  const collision = { code: 1, stderr: expect.stringMatching(/EEXIST|already exists/i) }
  await expect(run('task', '--out', join(root, 'index.html'))).rejects.toMatchObject(collision)
  await expect(run('report', '--format', 'svg', '--out', full)).rejects.toMatchObject(collision)
  expect(readFileSync(full, 'utf8')).toBe(expected)
  unchanged()
}, 90_000)

test('weigh --gzip --against compares real build directories with independent compression per file', async () => {
  const before = '<main>' + 'x'.repeat(500) + '</main>'
  const icon = '<svg><title>東京</title></svg>'
  const { run, unchanged } = fixture({
    'old build/index.html': before,
    'new build/icons/a.svg': icon,
    'new build/icons/b.svg': icon,
  })
  const raw = Buffer.byteLength(icon)
  const packed = gzipSync(icon, { level: 6 }).length
  const oldPacked = gzipSync(before, { level: 6 }).length
  const args = ['weigh', 'new build', '--gzip', '--against', 'old build']
  const result = JSON.parse(await run(...args, '--json'))
  expect(result).toMatchObject({
    bytes: 2 * raw,
    gzipBytes: 2 * packed,
    files: 2,
    duplicateBytes: raw,
    duplicates: [{ original: 'icons/a.svg', path: 'icons/b.svg', bytes: raw }],
    groups: [{ kind: 'Images', files: 2, bytes: 2 * raw, gzipBytes: 2 * packed }],
    change: {
      bytes: 2 * raw - before.length,
      gzipBytes: 2 * packed - oldPacked,
      files: 1,
      duplicateBytes: raw,
      groups: expect.arrayContaining([
        { kind: 'HTML', bytes: -before.length, gzipBytes: -oldPacked },
        { kind: 'Images', bytes: 2 * raw, gzipBytes: 2 * packed },
      ]),
    },
  })
  // Less raw data can still mean more transfer bytes after splitting a build.
  const text = await run(...args)
  expect(text).toContain(
    '−' + (before.length - 2 * raw) + ' B · +' + (2 * packed - oldPacked) + ' B gzip vs old build',
  )
  expect(text).toContain('icons/b.svg = icons/a.svg')
  unchanged()
}, 60_000)
