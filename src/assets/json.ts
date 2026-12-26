import { isUtf8 } from 'node:buffer'
import { isRecord } from '../inventory/literals.js'

// Keep this independent of discovery for callers supplying arbitrary buffers.
const MAX_JSON_BYTES = 2 * 1024 * 1024

// Require the expected top-level data envelope for specialist formats.
// Full schema validation remains the responsibility of the project check.
function dataEnvelope(value: unknown, ext: string) {
  if (ext === '.json') return true
  if (!isRecord(value)) return false
  if (ext === '.gltf')
    return isRecord(value.asset) && (value.asset.version === '1.0' || value.asset.version === '2.0')
  if (ext === '.topojson')
    return value.type === 'Topology' && isRecord(value.objects) && Array.isArray(value.arcs)
  if (ext !== '.geojson') return false
  if (value.type === 'FeatureCollection') return Array.isArray(value.features)
  if (value.type === 'Feature') return value.geometry === null || isRecord(value.geometry)
  if (value.type === 'GeometryCollection') return Array.isArray(value.geometries)
  return (
    typeof value.type === 'string' &&
    /^(Multi)?(Point|LineString|Polygon)$/.test(value.type) &&
    Array.isArray(value.coordinates)
  )
}

/** Strip exactly the four JSON whitespace bytes outside strings. Do not
 * round-trip through JS values: key order, duplicate keys, escapes, -0 and
 * numbers outside JS precision must all survive, including their spelling. */
export function compactJson(input: Buffer, ext = '.json'): Buffer | undefined {
  if (!input.length || input.length > MAX_JSON_BYTES || !isUtf8(input)) return
  const bom = input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf ? 3 : 0
  try {
    if (!dataEnvelope(JSON.parse(input.toString('utf8', bom)), ext)) return
  } catch {
    return
  }
  const output = Buffer.alloc(input.length)
  let length = 0
  let quoted = false
  for (let i = 0; i < input.length; i++) {
    const byte = input[i]
    if (!quoted && (byte === 0x20 || byte === 9 || byte === 10 || byte === 13)) continue
    output[length++] = byte
    if (quoted && byte === 92) output[length++] = input[++i]
    else if (byte === 34) quoted = !quoted
  }
  if (length >= input.length || quoted) return
  const compact = output.subarray(0, length)
  try {
    JSON.parse(compact.toString('utf8', bom))
    return compact
  } catch {
    return
  }
}
