import { crc32, inflateSync } from 'node:zlib'

const signature = Buffer.from('89504e470d0a1a0a', 'hex')
export const MAX_PNG_BYTES = 8 * 1024 * 1024
const MAX_INFLATED = 24 * 1024 * 1024
const MAX_DIMENSION = 32_768
const MAX_PIXELS = 16 * 1024 * 1024
const MAX_CHUNKS = 4096

// Only static, noninterlaced images. bpp is the filter stride, rounded up
// to one byte for packed 1/2/4-bit pixels. Preserve the final padding bits.
export interface Png {
  width: number
  height: number
  depth: number
  color: number
  bpp: number
  stride: number
  size: number
  palette: number
  prefix: Buffer
  data: Buffer
  parts: number
  suffix: Buffer
}

function header(bytes: Buffer) {
  if (bytes.length !== 13 || bytes[10] || bytes[11] || bytes[12]) return
  const width = bytes.readUInt32BE()
  const height = bytes.readUInt32BE(4)
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS)
    return
  const depth = bytes[8]
  const color = bytes[9]
  const channels = [1, 0, 3, 1, 2, 0, 4][color]
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) return
  if (color === 3 ? depth > 8 : color !== 0 && depth < 8) return
  const bits = depth * channels
  const bpp = Math.ceil(bits / 8)
  const stride = 1 + Math.ceil((width * bits) / 8)
  const size = stride * height
  if (size > MAX_INFLATED) return
  return { width, height, depth, color, bpp, stride, size }
}

// Known descriptors of the unchanged samples. Unknown chunks must be both
// ancillary and safe-to-copy per https://www.w3.org/TR/png-3/#unknownchunks
const beforePalette = new Set(['cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI'])
const beforeData = new Set(['tRNS', 'bKGD', 'hIST', 'pHYs', 'sPLT'])
const repeated = new Set(['sPLT', 'tEXt', 'iTXt', 'zTXt'])
const fixedLengths = new Map([
  ['cHRM', 32],
  ['gAMA', 4],
  ['sRGB', 1],
  ['pHYs', 9],
  ['tIME', 7],
  ['cICP', 4],
  ['mDCV', 24],
  ['cLLI', 8],
])

function validDescriptor(type: string, data: Buffer, color: number, depth: number, palette: number) {
  const length = fixedLengths.get(type)
  if (length !== undefined && length !== data.length) return false
  if (type === 'gAMA') return data.readUInt32BE() > 0
  if (type === 'sRGB') return data[0] <= 3
  if (type === 'pHYs') return data[8] <= 1
  if (type === 'sBIT') {
    const max = color === 3 ? 8 : depth
    return data.length === [1, 0, 3, 3, 2, 0, 4][color] && data.every((n) => n > 0 && n <= max)
  }
  if (type === 'hIST') return !!palette && data.length === 2 * palette
  if (type === 'tRNS' || type === 'bKGD') {
    if (color === 3)
      return type === 'bKGD'
        ? data.length === 1 && data[0] < palette
        : data.length > 0 && data.length <= palette
    if (type === 'tRNS' && color >= 4) return false
    if (data.length !== (color === 0 || color === 4 ? 2 : 6)) return false
    for (let i = 0; i < data.length; i += 2) if (data.readUInt16BE(i) >= 2 ** depth) return false
  }
  if (type === 'iCCP' || type === 'zTXt') {
    const nameEnd = data.indexOf(0)
    if (nameEnd < 1 || nameEnd > 79 || data[nameEnd + 1] !== 0 || data.length <= nameEnd + 2) return false
  }
  return true
}

/** Validate framing and CRCs before inflation. Never inflate embedded profiles or text. */
export function parsePng(bytes: Buffer): Png | undefined {
  if (bytes.length > MAX_PNG_BYTES || !bytes.subarray(0, 8).equals(signature)) return
  let info: ReturnType<typeof header>
  let start = 0
  let end = 0
  let palette = 0
  let count = 0
  const parts: Buffer[] = []
  const seen = new Set<string>()
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const next = offset + length + 12
    if (++count > MAX_CHUNKS || next > bytes.length) return
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    if (!/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(type)) return
    if (crc32(bytes.subarray(offset + 4, next - 4)) !== bytes.readUInt32BE(next - 4)) return
    const data = bytes.subarray(offset + 8, next - 4)
    if (!info) {
      if (type !== 'IHDR' || !(info = header(data))) return
    } else if (type === 'PLTE') {
      if (palette || start || seen.has('tRNS') || seen.has('bKGD')) return
      if (info.color === 0 || info.color === 4 || !length || length > 768 || length % 3) return
      palette = length / 3
      if (info.color === 3 && palette > 2 ** info.depth) return
    } else if (type === 'IDAT') {
      if ((end && offset !== end) || (info.color === 3 && !palette)) return
      start ||= offset
      end = next
      parts.push(data)
    } else if (type === 'IEND') {
      if (length || !end || next !== bytes.length) return
      return {
        ...info,
        palette,
        prefix: bytes.subarray(0, start),
        data: Buffer.concat(parts),
        parts: parts.length,
        suffix: bytes.subarray(end),
      }
    } else {
      if (beforePalette.has(type)) {
        if (palette || start || seen.has(type)) return
      } else if (beforeData.has(type)) {
        if (start || (seen.has(type) && !repeated.has(type))) return
      } else if (type === 'tIME' || type === 'eXIf') {
        if (seen.has(type)) return
      } else if (!repeated.has(type) && !/^[a-z]..[a-z]$/.test(type)) return
      if (!validDescriptor(type, data, info.color, info.depth, palette)) return
      seen.add(type)
    }
    offset = next
  }
}

export function encodePng(image: Png, data: Buffer) {
  const chunk = Buffer.allocUnsafe(data.length + 12)
  chunk.writeUInt32BE(data.length)
  chunk.write('IDAT', 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return Buffer.concat([image.prefix, chunk, image.suffix])
}

/** Paeth ties prefer the left neighbour, then the upper one. */
export function paeth(left: number, up: number, diagonal: number) {
  const a = Math.abs(up - diagonal)
  const b = Math.abs(left - diagonal)
  const c = Math.abs(left + up - 2 * diagonal)
  return a <= b && a <= c ? left : b <= c ? up : diagonal
}

/** Keep an explicit zero byte in place of each filter for byte-exact comparisons. */
export function decodePng(image: Png) {
  const { data, size, stride, bpp, color, palette, depth, width } = image
  let filtered: Buffer
  try {
    // info exposes the actual consumed length, including on Node <26.5 where
    // rejectGarbageAfterEnd is unavailable. Refuse extra streams or junk.
    const result = inflateSync(data, { maxOutputLength: size, info: true }) as unknown as {
      buffer: Buffer
      engine: { bytesWritten: number }
    }
    if (result.engine.bytesWritten !== data.length || result.buffer.length !== size) return
    filtered = result.buffer
  } catch {
    return
  }
  const rows = Buffer.from(filtered)
  for (let y = 0; y < size; y += stride) {
    const filter = rows[y]
    if (filter > 4) return
    rows[y] = 0
    if (filter) {
      for (let i = y + 1; i < y + stride; i++) {
        const left = i > y + bpp ? rows[i - bpp] : 0
        const up = y ? rows[i - stride] : 0
        const diagonal = y && i > y + bpp ? rows[i - stride - bpp] : 0
        if (filter === 1) rows[i] += left
        else if (filter === 2) rows[i] += up
        else if (filter === 3) rows[i] += (left + up) >>> 1
        else rows[i] += paeth(left, up, diagonal)
      }
    }
    if (color === 3 && palette < 2 ** depth) {
      const mask = (1 << depth) - 1
      for (let x = 0; x < width * depth; x += depth) {
        const index = (rows[y + 1 + (x >>> 3)] >>> (8 - depth - (x & 7))) & mask
        if (index >= palette) return
      }
    }
  }
  return { filtered, rows }
}
