import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  checkBudget,
  createBudget,
  formatBudget,
  parseBudget,
  readBudget,
  requiresGzip,
  saveBudget,
} from '../src/budget.js'
import { buildKinds, weigh } from '../src/weight.js'

function fixture() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'shrink budget '))
  onTestFinished(() => temp.remove())
  const root = join(temp.path, 'dist')
  mkdirSync(root)
  return { root, file: join(temp.path, 'limits.json') }
}

describe('budget format', () => {
  it('accepts a UTF-8 BOM, exact integers and editable binary units', () => {
    const raw = {
      version: 1,
      bytes: '1.2 MiB',
      gzipBytes: '1.25KiB',
      duplicateBytes: '0 B',
      files: 2,
      largestFileBytes: '0.99999999999999999999 KiB',
      groups: { JavaScript: { bytes: ' 1 gib ', gzipBytes: '98' }, CSS: { bytes: 42, files: 0 } },
    }
    expect(parseBudget('\uFEFF' + JSON.stringify(raw) + '\r\n')).toEqual({
      version: 1,
      bytes: 1258291,
      gzipBytes: 1280,
      duplicateBytes: 0,
      files: 2,
      largestFileBytes: 1023,
      groups: { CSS: { bytes: 42, files: 0 }, JavaScript: { bytes: 1073741824, gzipBytes: 98 } },
    })
    expect(parseBudget('{"version":1,"bytes":"9007199254740991 B"}').bytes).toBe(Number.MAX_SAFE_INTEGER)
    for (const kind of buildKinds) {
      const limits = { version: 1, groups: { [kind]: { bytes: 0 } } }
      expect(parseBudget(JSON.stringify(limits))).toEqual(limits)
    }
  })

  it.each([
    ['', /JSON/],
    ['{"version":1,"bytes":0,}', /JSON/],
    ['{"version":1,"files":1// limit\n}', /JSON/],
    ['null', /object/],
    ['[]', /array/i],
    ['{"bytes":1}', /version/],
    ['{"version":"1","bytes":42}', /version/],
    ['{"version":2,"bytes":42}', /version/],
    ['{"version":1}', /at least one/],
    ['{"version":1,"files":1,"byte":2}', /byte/],
    ['{"version":1,"groups":{}}', /budget.groups/],
    ['{"version":1,"groups":{"Javascript":{"bytes":0}}}', /JavaScript/],
    ['{"version":1,"groups":{"CSS":{}}}', /budget.groups.CSS/],
    ['{"version":1,"groups":{"CSS":{"files":"1"}}}', /budget.groups.CSS.files/],
    ['{"version":1,"groups":{"CSS":{"duplicateBytes":1}}}', /duplicateBytes/],
    ['{"version":1,"groups":{"__proto__":{"bytes":42}}}', /__proto__/],
    ['{"version":1,"bytes":20,"b\\u0079tes":30}', /duplicate budget key "bytes"/i],
    ['{"version":1,"groups":{"HTML":{"bytes":1,\n"bytes":2}}}', /duplicate.*line 2/i],
    ['{"version":1,"groups":{"CSS":{"bytes":1},"CSS":{"files":1}}}', /duplicate.*CSS/i],
    ['{"version":1,"bytes":1.0000000000000000001}', /whole/],
    ['{"version":1,"bytes":1e-500}', /whole/],
    ['{"version":1,"files":-1}', /whole/],
    ['{"version":1,"files":9007199254740992}', /integer/],
    ['{"version":1,"bytes":' + '{"bytes":'.repeat(5000) + '1' + '}'.repeat(5001), /nest/],
  ])('rejects invalid budgets in case %#', (raw, message) => {
    expect(() => parseBudget(raw)).toThrow(message)
  })

  it('rejects invalid units, type coercion and sizes outside the safe integer range', () => {
    for (const bytes of [
      true,
      null,
      '',
      '2 MB',
      '1e3',
      '1.9 B',
      '1.5',
      '-1',
      '+1',
      'Infinity',
      '8388608 GiB',
      '2 KiB more',
      '9007199254740992',
    ]) {
      expect(() => parseBudget(JSON.stringify({ version: 1, bytes }))).toThrow(/budget.bytes/)
    }
  })

  it('keeps malformed JSON excerpts out of parse diagnostics', () => {
    expect(() => parseBudget('private file contents')).toThrow(/^Invalid budget JSON(?!.*private)/)
  })

  it('bounds UTF-8 input by bytes and refuses directories, invalid encoding and missing files', async () => {
    const { file, root } = fixture()
    await expect(readBudget(root)).rejects.toThrow(/regular/)
    await expect(readBudget(file)).rejects.toMatchObject({ code: 'ENOENT' })
    const valid = '{"version":1,"files":0}'.padEnd(64 * 1024)
    writeFileSync(file, valid)
    await expect(readBudget(file)).resolves.toEqual({ version: 1, files: 0 })
    writeFileSync(file, valid + ' ')
    await expect(readBudget(file)).rejects.toThrow(/64 KiB/)
    expect(() => parseBudget('🌲'.repeat(16385))).toThrow(/64 KiB/)
    writeFileSync(file, Buffer.from([0xff, 0x7b, 0x7d]))
    await expect(readBudget(file)).rejects.toThrow(/UTF-8/)
  })
})

describe('build ceilings', () => {
  it('records stable limits with per-file gzip and no paths, never overwriting an existing file', async () => {
    const { file, root } = fixture()
    const js = 'x'.repeat(1025)
    const css = 'a {}'
    const compressed = (data: string) => gzipSync(data, { level: 6 }).length
    writeFileSync(join(root, 'private.js'), js)
    writeFileSync(join(root, 'copy.js'), js)
    writeFileSync(join(root, 'base.css'), css)
    const weight = await weigh(root, { gzip: true })
    const relativeFile = relative(process.cwd(), file)
    const expected = {
      version: 1,
      bytes: 2054,
      gzipBytes: 2 * compressed(js) + compressed(css),
      files: 3,
      duplicateBytes: 1025,
      largestFileBytes: 1025,
      groups: {
        CSS: { bytes: 4, gzipBytes: compressed(css), files: 1 },
        JavaScript: { bytes: 2050, gzipBytes: 2 * compressed(js), files: 2 },
      },
    }
    expect(await saveBudget(relativeFile, weight, root)).toEqual(expected)
    const saved = await readBudget(relativeFile)
    expect(saved).toEqual(expected)
    expect(checkBudget(weight, saved)).toEqual({ ok: true, checks: 11, violations: [] })
    expect(requiresGzip(saved)).toBe(true)
    await expect(saveBudget(file, await weigh(root), root)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(expected, null, 2) + '\n')
  })

  it('keeps new limits outside the measured tree', async () => {
    const { root } = fixture()
    const path = join(root, 'budget.json')
    await expect(saveBudget(path, await weigh(root), root)).rejects.toThrow(/outside/)
    expect(existsSync(path)).toBe(false)
  })

  it('resolves directory aliases before saving and rejects links when reading', async ({ skip }) => {
    const { root, file } = fixture()
    const alias = file + '-alias'
    try {
      symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')
        return skip('Windows policy denies creating a test junction.')
      throw error
    }
    await expect(saveBudget(join(alias, 'budget.json'), await weigh(root), root)).rejects.toThrow(/outside/)
    expect(existsSync(join(root, 'budget.json'))).toBe(false)
    await expect(readBudget(alias)).rejects.toThrow(/regular/)
  })

  it('reports all failures in metric and kind order, with exact differences and a relative largest path', async () => {
    const { root } = fixture()
    writeFileSync(join(root, 'a.js'), 'x'.repeat(1025))
    writeFileSync(join(root, 'b.js'), 'x'.repeat(1025))
    writeFileSync(join(root, 'c.css'), 'x')
    const weight = await weigh(root, { gzip: true })
    const packed = weight.gzipBytes!
    const packedJs = weight.groups[0].gzipBytes!
    const limits = parseBudget(
      JSON.stringify({
        version: 1,
        files: 1,
        largestFileBytes: '1 KiB',
        bytes: 2000,
        duplicateBytes: 0,
        gzipBytes: 0,
        groups: {
          JavaScript: { files: 1, gzipBytes: 0, bytes: 2048 },
          CSS: { files: 0 },
          Fonts: { files: 0 },
        },
      }),
    )
    const result = checkBudget(weight, limits)
    expect(result).toEqual({
      ok: false,
      checks: 10,
      violations: [
        { metric: 'bytes', actual: 2051, limit: 2000, over: 51 },
        { metric: 'gzipBytes', actual: packed, limit: 0, over: packed },
        { metric: 'files', actual: 3, limit: 1, over: 2 },
        { metric: 'duplicateBytes', actual: 1025, limit: 0, over: 1025 },
        { metric: 'largestFileBytes', actual: 1025, limit: 1024, over: 1, path: 'a.js' },
        { metric: 'files', kind: 'CSS', actual: 1, limit: 0, over: 1 },
        { metric: 'bytes', kind: 'JavaScript', actual: 2050, limit: 2048, over: 2 },
        { metric: 'gzipBytes', kind: 'JavaScript', actual: packedJs, limit: 0, over: packedJs },
        { metric: 'files', kind: 'JavaScript', actual: 2, limit: 1, over: 1 },
      ],
    })
    const text = formatBudget(result)
    expect(text).toContain('Budget exceeded · 9 of 10 limits')
    expect(text).toContain('Largest file a.js · 1025 B > 1024 B (+1 B)')
    expect(text).toContain('CSS · File count · 1 > 0 (+1)')
    result.violations[4].path = 'file\u001b[31mred\nname'
    expect(formatBudget(result)).toContain('Largest file filered name')
  })

  it('uses zero when a kind is absent and distinguishes a missing gzip measurement from zero', async () => {
    const { root } = fixture()
    const raw = await weigh(root)
    expect(createBudget(raw)).toEqual({
      version: 1,
      bytes: 0,
      files: 0,
      duplicateBytes: 0,
      largestFileBytes: 0,
    })
    expect(requiresGzip()).toBe(false)
    expect(requiresGzip(createBudget(raw))).toBe(false)
    const limits = parseBudget('{"version":1,"groups":{"Images":{"gzipBytes":0}}}')
    expect(requiresGzip(limits)).toBe(true)
    expect(() => checkBudget(raw, limits)).toThrow(/gzip/)
    const empty = await weigh(root, { gzip: true })
    expect(createBudget(empty).gzipBytes).toBe(0)
    expect(formatBudget(checkBudget(empty, limits))).toContain('Budget passed · 1 limit checked')
    writeFileSync(join(root, 'empty.png'), '')
    const current = await weigh(root, { gzip: true })
    const excess = checkBudget(current, limits)
    expect(excess.violations[0].actual).toBe(gzipSync('').length)
    expect(formatBudget(excess)).toContain('Budget exceeded · 1 limit')
    delete current.groups[0].gzipBytes
    expect(() => checkBudget(current, limits)).toThrow(/gzipBytes/)
  })

  it('checks a single file with an edited aggregate limit and no implicit per-kind restrictions', async () => {
    const { root } = fixture()
    const asset = join(root, 'asset.bin')
    writeFileSync(asset, Buffer.alloc(512))
    const weight = await weigh(asset)
    expect(checkBudget(weight, parseBudget('{"version":1,"bytes":"0.5 KiB"}'))).toEqual({
      ok: true,
      checks: 1,
      violations: [],
    })
    expect(createBudget(weight)).toEqual({
      version: 1,
      bytes: 512,
      files: 1,
      duplicateBytes: 0,
      largestFileBytes: 512,
      groups: { Other: { bytes: 512, files: 1 } },
    })
  })

  it('never treats an incomplete list of file measurements as an empty build', async () => {
    const { root } = fixture()
    writeFileSync(join(root, 'index.js'), 'export {}')
    const partial = { ...(await weigh(root)), largest: [] }
    expect(() => createBudget(partial)).toThrow(/largestFileBytes/)
    expect(() => checkBudget(partial, { version: 1, largestFileBytes: 0 })).toThrow(/largestFileBytes/)
  })
})
