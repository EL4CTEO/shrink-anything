import { constants, deflateSync } from 'node:zlib'
import { decodePng, encodePng, paeth, parsePng, type Png } from './png-codec.js'

// Compute both row selectors in one pass. Small signed residuals work well
// for gradients, while long runs are common in diagrams and indexed images.
function refilter(image: Png, rows: Buffer) {
  const { stride, bpp } = image
  const size = rows.length
  const residuals = Buffer.allocUnsafe(size)
  const runs = Buffer.allocUnsafe(size)
  const scratch = Array.from({ length: 5 }, (_, id) => {
    const row = Buffer.allocUnsafe(stride)
    row[0] = id
    return row
  })
  for (let y = 0; y < size; y += stride) {
    let minCost = Infinity
    let minRuns = Infinity
    let smooth = 0
    let flat = 0
    for (let id = 0; id <= 4; id++) {
      const row = scratch[id]
      let cost = 0
      let count = 0
      for (let x = 1; x < stride; x++) {
        const i = x + y
        const left = x > bpp ? rows[i - bpp] : 0
        const up = y ? rows[i - stride] : 0
        const diagonal = y && x > bpp ? rows[i - stride - bpp] : 0
        let value = rows[i]
        if (id === 1) value -= left
        else if (id === 2) value -= up
        else if (id === 3) value -= (left + up) >>> 1
        else if (id === 4) value -= paeth(left, up, diagonal)
        row[x] = value
        cost += Math.abs((value << 24) >> 24)
        if (row[x] !== row[x - 1]) count++
      }
      if (cost < minCost) {
        minCost = cost
        smooth = id
      }
      if (count < minRuns) {
        minRuns = count
        flat = id
      }
    }
    scratch[smooth].copy(residuals, y)
    scratch[flat].copy(runs, y)
  }
  return [residuals, runs]
}

// Probe strips across the entire image before choosing a full-size trial.
// The probe never becomes part of the output. Rank canonical strategies
// independently of the original filter so a second pass is a no-op.
function sample(image: Png, rows: Buffer) {
  const { height, stride } = image
  const lines = Math.max(1, Math.floor((64 * 1024) / stride))
  const count = Math.max(1, Math.floor((256 * 1024) / (lines * stride)))
  const strips: Buffer[] = []
  for (let i = 0; i < count; i++) {
    const start = Math.floor(((i + 0.5) * height) / count - lines / 2)
    strips.push(rows.subarray(start * stride, (start + lines) * stride))
  }
  return Buffer.concat(strips)
}

function candidatesFor(image: Png, filtered: Buffer, rows: Buffer) {
  if (image.size < 512 * 1024) return { candidates: [filtered, rows, ...refilter(image, rows)], level: 9 }
  const probe = sample(image, rows)
  const size = (data: Buffer) => deflateSync(data, { level: 6 }).length
  const scores = [probe, ...refilter(image, probe)].map(size)
  const best = Math.min(...scores)
  // Short strips understate long repeated patterns in unfiltered images.
  // Only pay for a full adaptive pass when it clearly beats filter None.
  const mode = scores[0] <= best * 1.2 ? 0 : scores.indexOf(best)
  const candidates = [mode === 0 ? rows : refilter(image, rows)[mode - 1]]
  if (size(sample(image, filtered)) < scores[mode] * 0.9) candidates.push(filtered)
  // Reserve the slowest zlib search for small or highly repetitive images.
  const sparse = image.size <= 8 * 1024 * 1024 && best * 32 < probe.length
  return { candidates, level: image.size < 1024 * 1024 || sparse ? 9 : 8 }
}

function compress(image: Png, filtered: Buffer, rows: Buffer) {
  let best = image.data
  const { candidates, level } = candidatesFor(image, filtered, rows)
  for (const [i, candidate] of candidates.entries()) {
    if (candidates.some((previous, j) => j < i && candidate.equals(previous))) continue
    const compressed = deflateSync(candidate, { level })
    if (compressed.length < best.length) best = compressed
    if (image.size < 256 * 1024) {
      const alternative = deflateSync(candidate, { level, strategy: constants.Z_FILTERED })
      if (alternative.length < best.length) best = alternative
    }
  }
  return best
}

export function optimizeImage(image: Png) {
  const decoded = decodePng(image)
  if (!decoded) return
  const compressed = compress(image, decoded.filtered, decoded.rows)
  if (compressed.length + 12 >= image.data.length + image.parts * 12) return
  const result = encodePng(image, compressed)
  const check = parsePng(result)
  // Verify the exact encoded result, including new CRC, original metadata,
  // all sample bytes (even under zero alpha), palette and row padding.
  if (!check || !check.prefix.equals(image.prefix) || !check.suffix.equals(image.suffix)) return
  if (decodePng(check)?.rows.equals(decoded.rows)) return result
}

/** Lossless static PNG recompression. No candidate for unsupported or non-shrinking inputs. */
export function optimizePng(input: Buffer): Buffer | undefined {
  const image = parsePng(input)
  if (image) return optimizeImage(image)
}
