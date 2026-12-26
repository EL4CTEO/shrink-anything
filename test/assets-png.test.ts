import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createScanner } from 'jsonc-parser'
import { describe, expect, it } from 'vitest'
import { analyzeAssetOptimizations, optimizePng } from '../src/assets/index.js'
import { discover } from '../src/discover.js'
import { changesFor, digest, normalize } from '../src/edits.js'

const signature = Buffer.from('89504e470d0a1a0a', 'hex')
const word = (value: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(value)
  return b
}
function chunk(type: string, data: Buffer = Buffer.alloc(0)) {
  const body = Buffer.concat([Buffer.from(type), data])
  return Buffer.concat([word(data.length), body, word(crc32(body))])
}

function header(width: number, height: number, color = 6, depth = 8, interlace = 0) {
  return chunk(
    'IHDR',
    Buffer.concat([word(width), word(height), Buffer.from([depth, color, 0, 0, interlace])]),
  )
}
const end = chunk('IEND')
const text = chunk('tEXt', Buffer.from('Author\0Example'))
const privateChunk = chunk('vpAg', Buffer.from([100, 200, 150]))

// Separate reference predictor. Select the least distant neighbour explicitly
// instead of sharing the optimizer's arithmetic or calling its decoder.
function prediction(filter: number, left: number, upper: number, corner: number) {
  if (filter === 0) return 0
  if (filter === 1) return left
  if (filter === 2) return upper
  if (filter === 3) return Math.floor((left + upper) / 2)
  if (filter !== 4) throw new Error('Bad output filter')
  const distance = (n: number) => Math.abs(n - (left + upper - corner))
  return [left, upper, corner].reduce((best, n) => (distance(n) < distance(best) ? n : best))
}

function fixture(color: number, depth: number, width = 43, height = 21) {
  const bits = [1, 0, 3, 1, 2, 0, 4][color] * depth
  const rowLength = Math.ceil((width * bits) / 8)
  const step = Math.ceil(bits / 8)
  const samples = Buffer.alloc(rowLength * height)
  const packed = Buffer.alloc((rowLength + 1) * height)
  for (let y = 0; y < height; y++) {
    const filter = y % 5
    const base = y * (rowLength + 1)
    packed[base] = filter
    for (let x = 0; x < rowLength; x++) {
      const i = y * rowLength + x
      const l = x < step ? 0 : samples[i - step]
      const u = y ? samples[i - rowLength] : 0
      const c = y && x >= step ? samples[i - rowLength - step] : 0
      samples[i] = color === 6 && (x + 1) % step === 0 ? 0 : ((x * 79) ^ (y * 51)) & 127
      packed[base + 1 + x] = samples[i] - prediction(filter, l, u, c)
    }
  }
  const metadata = [chunk('gAMA', word(45455)), privateChunk]
  if (color === 3) {
    const entries = 2 ** depth
    const palette = Buffer.from(Array.from({ length: 3 * entries }, (_, n) => n % 256))
    metadata.push(chunk('PLTE', palette), chunk('tRNS', Buffer.from([80, 0])))
  }
  const data = deflateSync(packed, { level: 0 })
  const prefix = Buffer.concat([signature, header(width, height, color, depth), ...metadata])
  const suffix = Buffer.concat([text, end])
  const png = Buffer.concat([
    prefix,
    chunk('IDAT', data.subarray(0, 1)),
    chunk('IDAT'),
    chunk('IDAT', data.subarray(1)),
    suffix,
  ])
  return { png, prefix, suffix, samples, rowLength, step, height }
}

function checkFixture(result: Buffer, original: ReturnType<typeof fixture>) {
  const { prefix, suffix, rowLength, step, height, samples } = original
  expect(result.subarray(0, prefix.length).equals(prefix)).toBe(true)
  expect(result.subarray(-suffix.length).equals(suffix)).toBe(true)
  const idat = result.subarray(prefix.length, -suffix.length)
  expect(idat.readUInt32BE()).toBe(idat.length - 12)
  expect(idat.toString('latin1', 4, 8)).toBe('IDAT')
  expect(idat.readUInt32BE(idat.length - 4)).toBe(crc32(idat.subarray(4, -4)))
  const data = inflateSync(idat.subarray(8, -4))
  expect(data.length).toBe(height * (rowLength + 1))
  let prev = Buffer.alloc(rowLength)
  for (let y = 0; y < height; y++) {
    const current = Buffer.alloc(rowLength)
    const index = y * (rowLength + 1)
    for (let x = 0; x < rowLength; x++) {
      const p = prediction(data[index], current[x - step] ?? 0, prev[x], prev[x - step] ?? 0)
      current[x] = (data[index + x + 1] + p) % 256
    }
    expect(current.equals(samples.subarray(y * rowLength, (y + 1) * rowLength))).toBe(true)
    prev = current
  }
}

describe('PNG recompression', () => {
  it.each([
    [0, 1],
    [0, 2],
    [0, 4],
    [0, 8],
    [0, 16],
    [2, 8],
    [2, 16],
    [3, 1],
    [3, 2],
    [3, 4],
    [3, 8],
    [4, 8],
    [4, 16],
    [6, 8],
    [6, 16],
  ])('reconstructs every byte of color type %i at depth %i', (color, depth) => {
    const source = fixture(color, depth)
    const snapshot = Buffer.from(source.png)
    const optimized = optimizePng(source.png)!
    expect(optimized.length).toBeLessThan(source.png.length)
    checkFixture(optimized, source)
    expect(source.png.equals(snapshot)).toBe(true)
    expect(optimizePng(source.png)?.equals(optimized)).toBe(true)
    expect(optimizePng(optimized)).toBeUndefined()
  })

  it('verifies complete images after sampling large rows', () => {
    const source = fixture(2, 8, 1024, 200)
    const optimized = optimizePng(source.png)!
    checkFixture(optimized, source)
    expect(optimizePng(optimized)).toBeUndefined()
  })

  it('rejects bad CRCs, incomplete files, junk and forged framing', () => {
    const source = fixture(6, 8)
    const extra = Buffer.concat([source.png, Buffer.from([1])])
    expect(optimizePng(extra)).toBeUndefined()
    for (const index of [
      0,
      8,
      32,
      source.prefix.length - 1,
      source.prefix.length + 10,
      source.png.length - 1,
    ]) {
      const corrupt = Buffer.from(source.png)
      corrupt[index] ^= 0xff
      expect(optimizePng(corrupt)).toBeUndefined()
    }
    for (const n of [0, 1, 8, 12, 31, 33, source.prefix.length + 10, source.png.length - 1]) {
      expect(optimizePng(source.png.subarray(0, n))).toBeUndefined()
    }
  })

  const ihdr = header(8, 8)
  const raw = Buffer.alloc(8 * 33)
  const stream = deflateSync(raw, { level: 0 })
  const idat = chunk('IDAT', stream)
  const plte = chunk('PLTE', Buffer.alloc(3))
  const indexed = header(8, 8, 3)
  const indices = chunk('IDAT', deflateSync(Buffer.alloc(8 * 9), { level: 0 }))
  const outsidePalette = Buffer.alloc(8 * 9)
  outsidePalette[1] = 1
  const badFilter = Buffer.from(raw)
  badFilter[33] = 5
  const cases: [string, Buffer[]][] = [
    ['missing IHDR', [idat]],
    ['repeated IHDR', [ihdr, ihdr, idat]],
    ['interlaced image', [header(8, 8, 6, 8, 1), idat]],
    ['unsupported depth', [header(8, 8, 6, 4), idat]],
    ['invalid color type', [header(8, 8, 1), idat]],
    ['zero width', [header(0, 8), idat]],
    ['huge dimensions', [header(32768, 32768), idat]],
    ['inflated data beyond declared size', [header(1, 1), idat]],
    ['inflated data too short', [header(8, 9), idat]],
    ['deflate bomb', [ihdr, chunk('IDAT', deflateSync(Buffer.alloc(1024 * 1024)))]],
    ['truncated stream', [ihdr, chunk('IDAT', stream.subarray(0, -2))]],
    ['second stream', [ihdr, idat, idat]],
    ['trailing IDAT junk', [ihdr, idat, chunk('IDAT', Buffer.from('x'))]],
    ['noncontiguous IDAT', [ihdr, idat, text, chunk('IDAT')]],
    ['invalid scanline filter', [ihdr, chunk('IDAT', deflateSync(badFilter, { level: 0 }))]],
    ['indexed pixels without palette', [indexed, indices]],
    ['invalid palette index', [indexed, plte, chunk('IDAT', deflateSync(outsidePalette, { level: 0 }))]],
    ['duplicate palette', [indexed, plte, plte, indices]],
    ['malformed palette', [indexed, chunk('PLTE', Buffer.alloc(7)), indices]],
    ['malformed gamma', [ihdr, chunk('gAMA', Buffer.alloc(3)), idat]],
    ['unknown rendering intent', [ihdr, chunk('sRGB', Buffer.of(4)), idat]],
    ['invalid alpha precision', [ihdr, chunk('sBIT', Buffer.of(8, 8, 8, 9)), idat]],
    ['invalid color profile header', [ihdr, chunk('iCCP', Buffer.of(0)), idat]],
    ['bad physical units', [ihdr, chunk('pHYs', Buffer.alloc(9, 3)), idat]],
    ['invalid background index', [indexed, plte, chunk('bKGD', Buffer.of(1)), indices]],
    ['invalid transparency length', [indexed, plte, chunk('tRNS', Buffer.alloc(2)), indices]],
    ['transparency with alpha', [ihdr, chunk('tRNS', Buffer.alloc(6)), idat]],
    ['palette after image data', [ihdr, idat, plte]],
    ['unknown critical chunk', [ihdr, chunk('BADa'), idat]],
    ['unknown unsafe-to-copy extension', [ihdr, chunk('vpAG'), idat]],
    ['reserved chunk bit', [ihdr, chunk('vpaa'), idat]],
    ['APNG', [ihdr, chunk('acTL', Buffer.alloc(8)), idat]],
    ['signed image', [ihdr, chunk('dSIG'), idat]],
    ['provenance metadata', [ihdr, chunk('caBX'), idat]],
    ['excessive chunk count', [ihdr, ...Array<Buffer>(4096).fill(text), idat]],
  ]
  it.each(cases)('skips %s', (_, chunks) => {
    expect(optimizePng(Buffer.concat([signature, ...chunks, end]))).toBeUndefined()
  })
})

// Optional read-only check on complete public checkouts. Independent
// decoders, no project code or network access. See docs/assets-optimizer.md.
const field = process.env.SHRINK_ASSETS_FIELD
if (field) {
  function jsonTokens(data: Buffer) {
    const text = data.toString('utf8')
    const scanner = createScanner(text, true)
    const tokens = []
    while (scanner.getPosition() < text.length) {
      scanner.scan()
      const start = scanner.getTokenOffset()
      tokens.push(text.slice(start, start + scanner.getTokenLength()))
    }
    return tokens.join('')
  }
  function inspect(bytes: Buffer) {
    let payload = 0
    const metadata = [bytes.subarray(0, 8)]
    for (let i = 8; i < bytes.length;) {
      const length = bytes.readUInt32BE(i)
      const next = i + length + 12
      if (crc32(bytes.subarray(i + 4, next - 4)) !== bytes.readUInt32BE(next - 4)) throw new Error('Bad CRC')
      if (bytes.toString('ascii', i + 4, i + 8) === 'IDAT') payload += length
      else metadata.push(bytes.subarray(i, next))
      i = next
    }
    return { payload, metadata: Buffer.concat(metadata) }
  }
  it('verifies optimized PNG renders and original JSON tokens across the field corpus', async () => {
    const { Resvg } = await import('@resvg/resvg-js')
    function render(data: Buffer) {
      const width = data.readUInt32BE(16)
      const height = data.readUInt32BE(20)
      const box = 'width="' + width + '" height="' + height + '"'
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ' +
        box +
        '><image ' +
        box +
        ' xlink:href="data:image/png;base64,' +
        data.toString('base64') +
        '"/></svg>'
      return new Resvg(svg, { font: { loadSystemFonts: false } }).render().pixels
    }
    let verified = 0
    for (const dir of await readdir(field, { withFileTypes: true })) {
      if (!dir.isDirectory() || dir.name.startsWith('.')) continue
      const project = await discover(join(field, dir.name))
      const plans = await analyzeAssetOptimizations(project)
      const pngs = project.files.filter((f) => !f.protected && f.ext === '.png' && !/(?:^|\/)\./.test(f.path))
      const png = {
        files: pngs.length,
        beforeBytes: pngs.reduce((sum, f) => sum + f.bytes, 0),
        changed: 0,
        savedBytes: 0,
        idatSavedBytes: 0,
      }
      const json = { changed: 0, changedInputBytes: 0, savedBytes: 0 }
      const verifiedChanges: string[][] = []
      for (const { path, after, hash } of changesFor(project, normalize(project, plans))) {
        if (!after) throw new Error('Unexpected deletion')
        const before = await readFile(join(project.root, path))
        expect(digest(before)).toBe(hash)
        verifiedChanges.push([path, hash, digest(after)])
        const saved = before.length - after.length
        expect(saved).toBeGreaterThan(0)
        verified++
        if (!/\.png$/i.test(path)) {
          expect(jsonTokens(before) === jsonTokens(after), path).toBe(true)
          json.changed++
          json.changedInputBytes += before.length
          json.savedBytes += saved
          continue
        }
        const original = inspect(before)
        const optimized = inspect(after)
        expect(original.metadata.equals(optimized.metadata), path).toBe(true)
        const pixels = render(before)
        expect(pixels.equals(render(after)), path).toBe(true)
        expect(
          pixels.some((value) => value !== 0),
          'Unexpected empty render for ' + path,
        ).toBe(true)
        png.changed++
        png.savedBytes += saved
        png.idatSavedBytes += original.payload - optimized.payload
      }
      console.log(
        'asset-check',
        JSON.stringify({
          checkout: dir.name,
          png,
          json,
          savedBytes: png.savedBytes + json.savedBytes,
          changeDigest: verifiedChanges.length ? digest(JSON.stringify(verifiedChanges)) : null,
        }),
      )
    }
    expect(verified).toBeGreaterThan(0)
  }, 300_000)
}
